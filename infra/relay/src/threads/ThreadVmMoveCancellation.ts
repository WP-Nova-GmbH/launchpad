import type { PgClient } from "@effect/sql-pg/PgClient";
import * as Effect from "effect/Effect";
import { makeThreadVmAllocationStore } from "./ThreadVmAllocationStore.ts";

export const threadVmMoveBeforeTransfer = (sql: PgClient) => sql`
  m.cancellation_protocol='source-reopen-v1'
  AND m.destination_environment_id='pending-vm:' || m.operation_id
  AND m.source_cursor IS NULL AND m.manifest_sha256 IS NULL`;

export const threadVmMoveCreateCanBeFenced = (sql: PgClient) => sql`
  ${threadVmMoveBeforeTransfer(sql)}
  AND a.state IN ('creating','deleting') AND a.compute_ref IS NULL
  AND p.ingress_recovery_claim_id IS NULL AND c.kind='create' AND c.compute_ref IS NULL
  AND ((p.phase='pending' AND c.state IN ('waiting','reserved','released'))
    OR (p.phase='creating' AND c.state='started'))
  AND NOT EXISTS (SELECT 1 FROM relay_thread_vm_bindings b WHERE b.allocation_id=a.allocation_id)
  AND NOT EXISTS (SELECT 1 FROM relay_thread_vm_enrollments e WHERE e.allocation_id=a.allocation_id)`;

/** Call under the source placement lock. The allocation lock serializes this
 * fence against create admission and the arrival of a compute identity. */
export const fenceThreadVmMoveBeforeTransfer = Effect.fnUntraced(function* (
  sql: PgClient,
  input: { threadId: string; operationId: string },
) {
  const [destination] = yield* sql<{ allocationId: string }>`
    SELECT a.allocation_id AS "allocationId"
    FROM relay_thread_vm_move_destinations d JOIN relay_thread_moves m USING(operation_id)
    JOIN relay_thread_placements t ON t.thread_id=m.thread_id
    JOIN relay_thread_vm_allocations a ON a.allocation_id=d.allocation_id AND a.thread_id=m.thread_id
    WHERE m.operation_id=${input.operationId} AND m.thread_id=${input.threadId}
      AND m.phase='aborting' AND (${threadVmMoveBeforeTransfer(sql)})
      AND t.operation_id=m.operation_id AND t.generation=m.expected_generation
      AND t.environment_id=m.source_environment_id
      AND a.resource_kind='personal' AND a.runtime_protocol='native-v1' FOR UPDATE OF a`;
  if (!destination) return false;
  const [create] = yield* sql<{ phase: "pending" | "creating" }>`
    SELECT p.phase FROM relay_thread_vm_allocations a
    JOIN relay_thread_vm_provisions p USING(allocation_id)
    JOIN relay_thread_vm_capacity c ON c.allocation_id=a.allocation_id AND c.operation_id=p.operation_id
    JOIN relay_thread_moves m ON m.operation_id=p.operation_id AND m.expected_generation+1=p.generation
    WHERE a.allocation_id=${destination.allocationId} AND m.operation_id=${input.operationId}
      AND (${threadVmMoveCreateCanBeFenced(sql)})`;
  if (!create) return false;
  const deleting = yield* makeThreadVmAllocationStore(sql)
    .requestDeletion(destination.allocationId)
    .pipe(Effect.catchTag("ThreadVmAllocationConflict", () => Effect.succeed(null)));
  if (!deleting) return false;

  // A pre-dispatch claim can be discarded. An in-flight create needs its
  // original claim to record a late reply, and its capacity stays charged.
  if (create.phase === "pending")
    yield* sql`UPDATE relay_thread_vm_provisions
      SET claim_id=NULL,claim_until=NULL,retry_at=clock_timestamp()
      WHERE allocation_id=${destination.allocationId}`;
  yield* sql`UPDATE relay_thread_moves SET phase='aborted' WHERE operation_id=${input.operationId}`;
  return true;
});

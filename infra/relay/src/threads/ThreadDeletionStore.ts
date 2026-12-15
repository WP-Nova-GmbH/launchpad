import type { PgClient } from "@effect/sql-pg/PgClient";
import * as Effect from "effect/Effect";
import * as Crypto from "effect/Crypto";
import * as Schema from "effect/Schema";
import { isCardThread, retiredCardThread } from "../boards/CardVmSql.ts";
import { ThreadVmCaptureSourceReceipt } from "../machines/E2BNativeSnapshotReceipt.ts";
import { makeThreadVmAllocationStore } from "./ThreadVmAllocationStore.ts";

export class ThreadDeletionConflict extends Schema.TaggedError<ThreadDeletionConflict>()(
  "ThreadDeletionConflict",
  { message: Schema.String },
) {}
const decodeSource = Schema.decodeUnknownEffect(ThreadVmCaptureSourceReceipt);
const fail = () =>
  new ThreadDeletionConflict({
    message: "Thread deletion identity or resource cleanup is unconfirmed.",
  });
export interface ThreadDeletion {
  readonly threadId: string;
  readonly operationId: string;
  readonly ownerUserId: string | null;
  readonly requesterUserId: string;
  readonly audience: "private" | "repository";
  readonly organizationId: string | null;
  readonly repositoryId: string | null;
  readonly workflowJobId: string | null;
  readonly generation: number;
  readonly hostId: string;
  readonly phase: "stopping" | "cleaning" | "completed";
  readonly errorCode: string | null;
}
export interface ThreadDeletionClaim {
  readonly threadId: string;
  readonly claimId: string;
}
/** Caller authorizes admission; cleanup continues after repository access is revoked.
 * A tombstone stops new work immediately, but never proves physical VM absence. */
export function makeThreadDeletionStore(sql: PgClient) {
  const columns = sql`thread_id AS "threadId",operation_id AS "operationId",owner_user_id AS "ownerUserId",requester_user_id AS "requesterUserId",audience,organization_id AS "organizationId",repository_id AS "repositoryId",workflow_job_id AS "workflowJobId",generation,host_id AS "hostId",phase,error_code AS "errorCode"`;
  const get = Effect.fn("relay.thread.delete.get")(function* (threadId: string) {
    const [row] =
      yield* sql<ThreadDeletion>`SELECT ${columns} FROM relay_thread_deletions WHERE thread_id=${threadId}`;
    return row ?? null;
  });
  const listVisible = Effect.fn("relay.thread.delete.list_visible")(function* (
    threadIds: ReadonlyArray<string>,
    userId: string,
  ) {
    return yield* sql<ThreadDeletion>`SELECT ${columns} FROM relay_thread_deletions
      WHERE thread_id IN ${sql.in(threadIds)} AND (requester_user_id=${userId} OR owner_user_id=${userId})
      ORDER BY thread_id`;
  });
  const begin = Effect.fn("relay.thread.delete.begin")(function* (
    input: Pick<
      ThreadDeletion,
      "threadId" | "operationId" | "ownerUserId" | "generation" | "hostId"
    > & {
      readonly requesterUserId?: string;
      readonly workflow?: { jobId: string; organizationId: string; repositoryId: string };
      readonly retiredCard?: boolean;
      readonly sourceDeleted?: boolean;
    },
  ) {
    return yield* sql.withTransaction(
      Effect.gen(function* () {
        if (input.workflow)
          yield* sql`SELECT job_id FROM relay_workflow_jobs WHERE job_id=${input.workflow.jobId} FOR UPDATE`;
        yield* sql`SELECT thread_id FROM relay_thread_placements WHERE thread_id=${input.threadId} FOR UPDATE`;
        const legacy = yield* sql`SELECT 1 FROM relay_thread_vm_allocations
          WHERE thread_id=${input.threadId} AND runtime_protocol!='native-v1'`;
        if (legacy.length) return yield* fail();
        const prior = yield* get(input.threadId);
        if (prior) {
          if (
            prior.operationId !== input.operationId ||
            prior.ownerUserId !== input.ownerUserId ||
            prior.generation !== input.generation ||
            prior.hostId !== input.hostId
          )
            return yield* fail();
          return prior;
        }
        const captures = yield* sql<{
          operationId: string;
          allocationId: string;
          computeRef: string;
          generation: number;
          provisionOperationId: string;
          sourceReceipt: unknown;
          snapshotName: string;
        }>`
          SELECT x.operation_id AS "operationId",x.allocation_id AS "allocationId",x.compute_ref AS "computeRef",x.generation,
            p.operation_id AS "provisionOperationId",x.source_receipt AS "sourceReceipt",x.snapshot_name AS "snapshotName"
          FROM relay_thread_vm_backups x JOIN relay_thread_vm_allocations a USING(allocation_id) JOIN relay_thread_vm_provisions p USING(allocation_id)
          WHERE a.thread_id=${input.threadId} AND (x.phase='creating' OR (x.phase='failed' AND (x.capture_started_at IS NOT NULL OR x.snapshot_id IS NOT NULL OR x.source_template_id IS NOT NULL OR x.source_build_id IS NOT NULL))) AND x.source_receipt IS NOT NULL AND x.native_capture_receipt IS NULL FOR UPDATE OF x`;
        for (const capture of captures) {
          const source = yield* decodeSource(capture.sourceReceipt).pipe(
            Effect.mapError(() => fail()),
          );
          if (
            source.threadId !== input.threadId ||
            source.allocationId !== capture.allocationId ||
            source.computeRef !== capture.computeRef ||
            source.generation !== capture.generation ||
            source.provisionOperationId !== capture.provisionOperationId ||
            !["launchpad-backup-", "launchpad-pause-", "launchpad-final-"].some(
              (prefix) => capture.snapshotName === prefix + capture.operationId,
            )
          )
            return yield* fail();
        }
        const identity =
          input.workflow && input.retiredCard
            ? sql`t.audience='repository' AND t.owner_user_id IS NULL AND t.workflow_job_id=${input.workflow.jobId} AND t.organization_id=${input.workflow.organizationId} AND t.repository_id=${input.workflow.repositoryId}
            AND ${retiredCardThread(sql)}`
            : input.workflow
              ? sql`t.audience='repository' AND t.owner_user_id IS NULL AND t.workflow_job_id=${input.workflow.jobId} AND t.organization_id=${input.workflow.organizationId} AND t.repository_id=${input.workflow.repositoryId}
            AND NOT EXISTS(SELECT 1 FROM relay_board_card_vms cv WHERE cv.thread_id=t.thread_id)
            AND EXISTS(SELECT 1 FROM relay_workflow_jobs j WHERE j.job_id=t.workflow_job_id AND j.status IN ('done','failed','cancelled') AND j.record#>>'{progress,executionReleased}'='true'
              AND j.pending_control IS NULL AND COALESCE(j.record#>'{progress,resultSaving}','null'::jsonb)='null'::jsonb)
            AND NOT EXISTS(SELECT 1 FROM relay_workflow_vm_follow_ups f WHERE f.job_id=t.workflow_job_id
              AND (f.reclaim_operation_id IS NOT NULL OR f.operation_id IS NOT NULL OR f.open_until>clock_timestamp()))
            AND NOT EXISTS(SELECT 1 FROM relay_workflow_vm_follow_up_pushes push
              WHERE push.job_id=t.workflow_job_id AND push.status IN ('preparing','armed','pending'))
            AND NOT EXISTS(SELECT 1 FROM relay_thread_commands q WHERE q.thread_id=t.thread_id AND q.receipt_json IS NULL)
            AND NOT EXISTS(SELECT 1 FROM relay_thread_execution_admissions e
              WHERE e.thread_id=t.thread_id AND e.generation=t.generation AND NOT e.completed AND
              NOT EXISTS (SELECT 1 FROM relay_thread_vm_allocations a JOIN relay_thread_vm_activity v USING(allocation_id)
                WHERE a.thread_id=t.thread_id AND a.state='running' AND a.deleted_at IS NULL
                  AND v.activity='idle' AND v.observed_at>=clock_timestamp()-interval '2 minutes'
                  AND jsonb_exists(v.inactive_work_ids,e.work_id)))`
              : sql`t.audience='private' AND t.owner_user_id=${input.ownerUserId}`;
        const requester = input.requesterUserId ?? input.ownerUserId;
        if (!requester) return yield* fail();
        const valid =
          yield* sql`SELECT 1 FROM relay_thread_placements t WHERE thread_id=${input.threadId} AND ${identity} AND generation=${input.generation} AND operation_id IS NULL
    AND NOT EXISTS(SELECT 1 FROM relay_thread_local_enrollments e WHERE e.thread_id=t.thread_id AND e.phase='aborted')
    AND EXISTS(SELECT 1 FROM relay_thread_vm_allocations a WHERE a.thread_id=t.thread_id)
    AND (${input.sourceDeleted === true} OR EXISTS(SELECT 1 FROM relay_thread_vm_bindings b WHERE b.thread_id=t.thread_id AND b.environment_id=t.environment_id AND b.generation=t.generation AND b.revoked_at IS NULL)
      OR EXISTS(SELECT 1 FROM relay_thread_vm_saved_disks s WHERE s.thread_id=t.thread_id AND s.generation<=t.generation AND s.phase IN ('available','expired')))
    AND NOT EXISTS(SELECT 1 FROM relay_thread_vm_allocations a JOIN relay_thread_vm_resumes x USING(allocation_id) WHERE a.thread_id=t.thread_id AND x.phase IN ('waiting','resuming'))
    AND NOT EXISTS(SELECT 1 FROM relay_thread_vm_allocations a JOIN relay_thread_vm_pauses x USING(allocation_id) WHERE a.thread_id=t.thread_id AND x.phase IN ('pending','sealed'))
    AND NOT EXISTS(SELECT 1 FROM relay_thread_vm_backups x JOIN relay_thread_vm_allocations a USING(allocation_id)
      WHERE a.thread_id=t.thread_id AND (
        x.phase IN ('captured','verifying','cleanup') OR
        (x.phase='failed' AND x.native_capture_receipt IS NULL AND x.source_receipt IS NULL AND (x.capture_started_at IS NOT NULL OR x.snapshot_id IS NOT NULL OR x.source_template_id IS NOT NULL OR x.source_build_id IS NOT NULL)) OR
        (x.phase='pending' AND (x.snapshot_id IS NOT NULL OR x.source_template_id IS NOT NULL OR x.source_build_id IS NOT NULL OR x.probe_receipt IS NOT NULL)) OR
        ((x.phase='creating' OR (x.phase='failed' AND (x.capture_started_at IS NOT NULL OR x.snapshot_id IS NOT NULL OR x.source_template_id IS NOT NULL OR x.source_build_id IS NOT NULL))) AND x.native_capture_receipt IS NULL AND (x.source_receipt IS NULL OR x.native_capture_receipt IS NOT NULL OR x.probe_receipt IS NOT NULL
          OR x.compute_ref IS DISTINCT FROM a.compute_ref
          OR NOT(x.snapshot_name IN ('launchpad-backup-'||x.operation_id,'launchpad-pause-'||x.operation_id,'launchpad-final-'||x.operation_id))
          OR NOT EXISTS(SELECT 1 FROM relay_thread_vm_provisions p WHERE p.allocation_id=a.allocation_id AND p.phase='created' AND p.generation=x.generation)))))
    AND NOT EXISTS(SELECT 1 FROM relay_thread_vm_allocations a JOIN relay_thread_vm_capacity c USING(allocation_id) WHERE a.thread_id=t.thread_id AND c.host_id!=${input.hostId})`;
        if (!valid.length) return yield* fail();
        yield* sql`UPDATE relay_thread_vm_backups x SET phase='retired',claim_id=NULL,claim_until=NULL
          FROM relay_thread_vm_allocations a WHERE a.allocation_id=x.allocation_id AND a.thread_id=${input.threadId}
            AND x.phase='pending' AND x.snapshot_id IS NULL AND x.source_template_id IS NULL AND x.source_build_id IS NULL AND x.probe_receipt IS NULL`;
        yield* sql`INSERT INTO relay_thread_deletions(thread_id,operation_id,owner_user_id,requester_user_id,audience,organization_id,repository_id,workflow_job_id,generation,host_id,phase,allow_uncertain_capture_cleanup) VALUES(${input.threadId},${input.operationId},${input.ownerUserId},${requester},${input.workflow ? "repository" : "private"},${input.workflow?.organizationId ?? null},${input.workflow?.repositoryId ?? null},${input.workflow?.jobId ?? null},${input.generation},${input.hostId},'stopping',false)`;
        yield* sql`UPDATE relay_thread_placements SET operation_id=${input.operationId} WHERE thread_id=${input.threadId}`;
        yield* sql`UPDATE relay_thread_vm_allocations SET state='deleting' WHERE thread_id=${input.threadId} AND deleted_at IS NULL`;
        yield* sql`UPDATE relay_environment_credentials SET revoked_at=COALESCE(revoked_at,to_char(clock_timestamp() AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')) WHERE credential_id IN(SELECT credential_id FROM relay_thread_vm_bindings WHERE thread_id=${input.threadId})`;
        yield* sql`UPDATE relay_thread_vm_bindings SET revoked_at=COALESCE(revoked_at,clock_timestamp()) WHERE thread_id=${input.threadId}`;
        if (input.workflow && !input.retiredCard)
          yield* sql`UPDATE relay_workflow_jobs
          SET record=jsonb_set(jsonb_set(record #- '{progress,resultSaving}','{progress,hasThread}','false'),'{progress,threadDeletionRequested}','true'),
            pending_control=NULL,revision=revision+1,lease_until=NULL
          WHERE job_id=${input.workflow.jobId}`;
        return (yield* get(input.threadId))!;
      }),
    );
  });
  /** The environment remains the event writer. Reconcile an existing accepted
   * Delete command only after both its persisted receipt and deleted event arrived. */
  const admitMirrored = Effect.fn("relay.thread.delete.admit_mirrored")(function* (hostId: string) {
    const candidates = yield* sql<{
      threadId: string;
      ownerUserId: string;
      generation: number;
    }>`SELECT DISTINCT t.thread_id AS "threadId",t.owner_user_id AS "ownerUserId",t.generation
    FROM relay_thread_history h JOIN relay_thread_placements t USING(thread_id)
    JOIN relay_thread_commands q ON q.thread_id=t.thread_id AND q.command_id=h.event_json->>'commandId'
    WHERE h.event_json->>'type'='thread.deleted' AND h.environment_id=t.environment_id AND q.accepted_generation=t.generation
      AND q.payload_json->>'type'='thread.delete' AND q.actor_json->>'userId'=t.owner_user_id AND q.receipt_json->>'status'='accepted'
      AND (q.receipt_json->>'sequence')::int>=h.source_sequence AND t.operation_id IS NULL
      AND NOT EXISTS(SELECT 1 FROM relay_thread_deletions d WHERE d.thread_id=t.thread_id)
      AND NOT EXISTS(SELECT 1 FROM relay_thread_vm_allocations a WHERE a.thread_id=t.thread_id AND a.runtime_protocol!='native-v1')
      AND EXISTS(SELECT 1 FROM relay_thread_vm_allocations a JOIN relay_thread_vm_capacity c USING(allocation_id) WHERE a.thread_id=t.thread_id AND c.host_id=${hostId})
    ORDER BY t.thread_id LIMIT 20`;
    for (const candidate of candidates) {
      const operationId = yield* (yield* Crypto.Crypto).randomUUIDv4;
      const admitted = yield* begin({
        ...candidate,
        hostId,
        operationId,
        sourceDeleted: true,
      }).pipe(
        Effect.as(true),
        Effect.catchTag("ThreadDeletionConflict", () => Effect.succeed(false)),
      );
      if (admitted) return true;
    }
    return false;
  });
  const claim = Effect.fn("relay.thread.delete.claim")(function* (hostId: string) {
    return yield* sql.withTransaction(
      Effect.gen(function* () {
        const [row] = yield* sql<{
          threadId: string;
        }>`SELECT d.thread_id AS "threadId" FROM relay_thread_deletions d
        JOIN relay_thread_placements t ON t.thread_id=d.thread_id
        WHERE ((t.audience='private' AND d.audience='private' AND t.owner_user_id=d.owner_user_id)
          OR (t.audience='repository' AND d.audience='repository' AND t.owner_user_id IS NULL
            AND t.workflow_job_id=d.workflow_job_id AND t.organization_id=d.organization_id AND t.repository_id=d.repository_id))
          AND d.host_id=${hostId} AND d.phase!='completed' AND d.retry_at<=clock_timestamp() AND (d.claim_until IS NULL OR d.claim_until<=clock_timestamp())
          AND NOT EXISTS(SELECT 1 FROM relay_thread_vm_allocations a WHERE a.thread_id=d.thread_id AND a.runtime_protocol!='native-v1')
          ORDER BY d.retry_at,d.created_at,d.thread_id LIMIT 1 FOR UPDATE OF d SKIP LOCKED`;
        if (!row) return null;
        const claimId = yield* (yield* Crypto.Crypto).randomUUIDv4;
        yield* sql`UPDATE relay_thread_deletions SET claim_id=${claimId},claim_until=clock_timestamp()+interval '3 minutes' WHERE thread_id=${row.threadId}`;
        return { ...row, claimId };
      }),
    );
  });
  const authorize = Effect.fn("relay.thread.delete.authorize")(function* (
    input: ThreadDeletionClaim,
  ) {
    const hint = yield* get(input.threadId);
    if (hint?.workflowJobId)
      yield* sql`SELECT job_id FROM relay_workflow_jobs WHERE job_id=${hint.workflowJobId} FOR UPDATE`;
    yield* sql`SELECT thread_id FROM relay_thread_placements WHERE thread_id=${input.threadId} FOR UPDATE`;
    const rows =
      yield* sql`SELECT 1 FROM relay_thread_deletions d JOIN relay_thread_placements t USING(thread_id) WHERE d.thread_id=${input.threadId} AND d.claim_id=${input.claimId} AND d.claim_until>clock_timestamp() AND d.phase!='completed' AND t.operation_id=d.operation_id AND t.generation=d.generation
        AND ((d.audience='private' AND t.audience='private' AND t.owner_user_id=d.owner_user_id)
          OR (d.audience='repository' AND t.audience='repository' AND t.owner_user_id IS NULL
            AND t.workflow_job_id=d.workflow_job_id AND t.organization_id=d.organization_id AND t.repository_id=d.repository_id))
        AND NOT EXISTS(SELECT 1 FROM relay_thread_vm_allocations a WHERE a.thread_id=d.thread_id AND a.runtime_protocol!='native-v1')`;
    if (!rows.length) return yield* fail();
    return (yield* get(input.threadId))!;
  });
  const nextAllocation = Effect.fn("relay.thread.delete.next_allocation")(function* (
    input: ThreadDeletionClaim,
  ) {
    return yield* sql.withTransaction(
      Effect.gen(function* () {
        yield* authorize(input);
        const [row] = yield* sql<{
          allocationId: string;
          resourceKind: "personal" | "organization_workflow";
          computeRef: string | null;
          operationId: string | null;
          generation: number | null;
          provisionPhase: string | null;
          needsCaptureCleanup: boolean;
        }>`SELECT a.allocation_id AS "allocationId",a.resource_kind AS "resourceKind",a.compute_ref AS "computeRef",p.operation_id AS "operationId",p.generation,p.phase AS "provisionPhase",
          EXISTS(SELECT 1 FROM relay_thread_vm_backups x WHERE x.allocation_id=a.allocation_id AND (x.phase IN ('creating','captured','verifying','cleanup') OR (x.phase='failed' AND x.native_capture_receipt IS NULL AND (x.capture_started_at IS NOT NULL OR x.snapshot_id IS NOT NULL OR x.source_template_id IS NOT NULL OR x.source_build_id IS NOT NULL)))) AS "needsCaptureCleanup"
          FROM relay_thread_vm_allocations a LEFT JOIN relay_thread_vm_provisions p USING(allocation_id)
          JOIN relay_thread_deletions d ON d.thread_id=a.thread_id
          WHERE a.thread_id=${input.threadId} AND a.deleted_at IS NULL AND a.runtime_protocol='native-v1'
          ORDER BY a.allocation_id LIMIT 1 FOR UPDATE OF a`;
        return row ?? null;
      }),
    );
  });
  const stopped = Effect.fn("relay.thread.delete.stopped")(function* (
    claim: ThreadDeletionClaim,
    allocationId: string,
    computeRef: string,
  ) {
    yield* sql.withTransaction(
      Effect.gen(function* () {
        yield* authorize(claim);
        const deletion = yield* get(claim.threadId);
        const [valid] = yield* sql<{
          sourceOperationId: string;
          generation: number;
          resourceKind: "personal" | "organization_workflow";
        }>`SELECT p.operation_id AS "sourceOperationId",p.generation,a.resource_kind AS "resourceKind"
          FROM relay_thread_vm_allocations a JOIN relay_thread_vm_provisions p USING(allocation_id)
          WHERE a.thread_id=${claim.threadId} AND a.allocation_id=${allocationId} AND a.compute_ref=${computeRef} AND a.state IN ('deleting','deleted') AND a.runtime_protocol='native-v1'
            AND p.ingress_recovery_claim_id IS NULL
            AND p.phase NOT IN ('pending','creating')
            AND NOT EXISTS(SELECT 1 FROM relay_thread_vm_pauses pause WHERE pause.allocation_id=a.allocation_id AND pause.pause_dispatch_claim_id IS NOT NULL)
            AND NOT EXISTS(SELECT 1 FROM relay_thread_vm_resumes r WHERE r.allocation_id=a.allocation_id AND r.connect_claim_id IS NOT NULL)
            AND NOT EXISTS(SELECT 1 FROM relay_thread_vm_restores r WHERE r.allocation_id=a.allocation_id AND
              (r.boot_ingress_recovery_claim_id IS NOT NULL OR (r.boot_create_started_at IS NOT NULL AND
                (r.boot_receipt IS NULL OR r.boot_receipt->>'kind' IS DISTINCT FROM 'native-restore-boot-v1'))))
            AND NOT EXISTS(SELECT 1 FROM relay_thread_vm_backups x WHERE x.allocation_id=a.allocation_id
              AND (x.phase IN ('creating','captured','verifying','cleanup') OR (x.phase='failed' AND x.native_capture_receipt IS NULL AND (x.capture_started_at IS NOT NULL OR x.snapshot_id IS NOT NULL OR x.source_template_id IS NOT NULL OR x.source_build_id IS NOT NULL)) OR
                (x.phase='pending' AND (x.snapshot_id IS NOT NULL OR x.source_template_id IS NOT NULL OR x.source_build_id IS NOT NULL OR x.probe_receipt IS NOT NULL))))
          FOR UPDATE OF a`;
        if (!valid || !deletion) return yield* fail();
        yield* makeThreadVmAllocationStore(sql).confirmDeleted({
          allocationId,
          computeRef,
          resourceKind: valid.resourceKind,
        });
        // Keep historical certificates as recorded for the later data migration.
        yield* sql`UPDATE relay_thread_vm_allocations SET deletion_stop_receipt=COALESCE(deletion_stop_receipt,${sql.json({ kind: "native-delete-acknowledgement", operationId: deletion.operationId, allocationId, computeRef, ...valid, acknowledged: true })}) WHERE allocation_id=${allocationId}`;
      }),
    );
  });
  const clean = Effect.fn("relay.thread.delete.clean")(function* (claim: ThreadDeletionClaim) {
    yield* sql.withTransaction(
      Effect.gen(function* () {
        const deletion = yield* authorize(claim);
        if (
          (yield* sql`SELECT 1 FROM relay_thread_vm_allocations WHERE thread_id=${claim.threadId} AND deleted_at IS NULL`)
            .length
        )
          return yield* fail();
        yield* sql`UPDATE relay_thread_deletions SET phase='cleaning' WHERE thread_id=${claim.threadId}`;
        if ((yield* isCardThread(sql, claim.threadId)).length) return;
        if (deletion.workflowJobId) {
          yield* sql`DELETE FROM relay_thread_vm_backup_pins p USING relay_workflow_vm_publications w
            WHERE w.job_id=${deletion.workflowJobId}
              AND p.backup_operation_id=w.record#>>'{recoverySource,backupOperationId}'
              AND p.operation_id=w.record#>>'{recoverySource,retentionOperationId}'`;
          yield* sql`DELETE FROM relay_workflow_vm_publications WHERE job_id=${deletion.workflowJobId}`;
        }
        yield* sql`DELETE FROM relay_workflow_recovery_heads WHERE job_id IN(SELECT job_id FROM relay_workflow_recovery_records WHERE thread_id=${claim.threadId})`;
        yield* sql`DELETE FROM relay_workflow_saved_results WHERE thread_id=${claim.threadId}`;
        yield* sql`DELETE FROM relay_workflow_recovery_records WHERE thread_id=${claim.threadId}`;
        yield* sql`UPDATE relay_thread_native_checkpoints SET retained=false WHERE thread_id=${claim.threadId}`;
        yield* sql`UPDATE relay_thread_move_checkpoints SET repository_retained=false,repository_upload=NULL WHERE thread_id=${claim.threadId}`;
        yield* sql`UPDATE relay_thread_native_checkpoint_operations SET phase='released',released_at=COALESCE(released_at,clock_timestamp()) WHERE checkpoint_operation_id IN(SELECT operation_id FROM relay_thread_native_checkpoints WHERE thread_id=${claim.threadId})`;
        // Keep finite active read leases. Durable pins belong to this deleted thread's operations.
        yield* sql`DELETE FROM relay_thread_artifact_pins WHERE expires_at IS NULL AND artifact_id IN(SELECT artifact_id FROM relay_thread_artifacts WHERE thread_id=${claim.threadId})`;
        yield* sql`UPDATE relay_thread_artifacts SET state='deleting',retention_until=clock_timestamp() WHERE thread_id=${claim.threadId} AND state IN ('pending','complete')`;
      }),
    );
  });
  const finish = Effect.fn("relay.thread.delete.finish")(function* (claim: ThreadDeletionClaim) {
    return yield* sql.withTransaction(
      Effect.gen(function* () {
        yield* authorize(claim);
        const card = (yield* isCardThread(sql, claim.threadId)).length > 0;
        const remaining =
          yield* sql`SELECT 1 FROM relay_thread_vm_allocations WHERE thread_id=${claim.threadId} AND deleted_at IS NULL
    UNION ALL SELECT 1 FROM relay_thread_vm_bindings WHERE thread_id=${claim.threadId} AND deletion_endpoint_removed_at IS NULL
    UNION ALL SELECT 1 FROM relay_thread_vm_restores WHERE thread_id=${claim.threadId} AND (prepare_started_at IS NOT NULL OR boot_prepare_started_at IS NOT NULL OR boot_create_started_at IS NOT NULL OR boot_ingress_recovery_claim_id IS NOT NULL) AND deletion_cleaned_at IS NULL
    UNION ALL SELECT 1 FROM relay_thread_vm_backup_recoveries WHERE thread_id=${claim.threadId} AND retention_receipt IS NOT NULL AND retention_retired_at IS NULL
    UNION ALL SELECT 1 FROM relay_thread_vm_backups x JOIN relay_thread_vm_allocations a USING(allocation_id) WHERE a.thread_id=${claim.threadId} AND x.phase IN ('creating','captured','verifying','cleanup')
    UNION ALL SELECT 1 FROM relay_thread_artifacts WHERE thread_id=${claim.threadId} AND state!='deleted' AND NOT ${card}
    UNION ALL SELECT 1 FROM relay_thread_vm_backups x JOIN relay_thread_vm_allocations a USING(allocation_id) WHERE a.thread_id=${claim.threadId} AND x.snapshot_id IS NOT NULL AND x.phase!='retired'`;
        if (remaining.length) return false;
        yield* sql`DELETE FROM relay_thread_vm_replacements WHERE thread_id=${claim.threadId}`;
        yield* sql`DELETE FROM relay_thread_vm_codex_preferences WHERE thread_id=${claim.threadId}`;
        yield* sql`UPDATE relay_thread_vm_setups SET initial_state=NULL WHERE allocation_id IN (SELECT allocation_id FROM relay_thread_vm_allocations WHERE thread_id=${claim.threadId})`;
        yield* sql`DELETE FROM relay_thread_vm_enrollments WHERE allocation_id IN (SELECT allocation_id FROM relay_thread_vm_allocations WHERE thread_id=${claim.threadId})`;
        if (card) {
          yield* sql`UPDATE relay_thread_deletions SET phase='completed',completed_at=clock_timestamp(),claim_id=NULL,claim_until=NULL,error_code=NULL WHERE thread_id=${claim.threadId}`;
          return true;
        }
        yield* sql`DELETE FROM relay_thread_current_queues WHERE thread_id=${claim.threadId}`;
        yield* sql`DELETE FROM relay_thread_history WHERE thread_id=${claim.threadId}`;
        yield* sql`DELETE FROM relay_thread_commands WHERE thread_id=${claim.threadId}`;
        yield* sql`DELETE FROM relay_thread_local_receipts WHERE thread_id=${claim.threadId}`;
        yield* sql`UPDATE relay_thread_deletions SET phase='completed',completed_at=clock_timestamp(),claim_id=NULL,claim_until=NULL,error_code=NULL WHERE thread_id=${claim.threadId}`;
        return true;
      }),
    );
  });
  const defer = Effect.fn("relay.thread.delete.defer")(function* (
    claim: ThreadDeletionClaim,
    errorCode: string | null,
  ) {
    yield* sql`UPDATE relay_thread_deletions SET claim_id=NULL,claim_until=NULL,retry_at=clock_timestamp()+interval '30 seconds',error_code=${errorCode} WHERE thread_id=${claim.threadId} AND claim_id=${claim.claimId} AND phase!='completed'`;
  });
  return {
    get,
    listVisible,
    begin,
    admitMirrored,
    claim,
    authorize,
    nextAllocation,
    stopped,
    clean,
    finish,
    defer,
  };
}

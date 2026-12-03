import type { RelayThreadVmWorkflowCheckpoint } from "@t3tools/contracts/relay";
import type { PgClient } from "@effect/sql-pg/PgClient";
import * as Crypto from "effect/Crypto";
import * as Effect from "effect/Effect";
import {
  authorizeWorkflowVmCheckpoint,
  lockWorkflowVmCheckpoint,
} from "../jobs/WorkflowVmCheckpoint.ts";
import { makeThreadVmCapacityStore } from "./ThreadVmCapacityStore.ts";
import type { LinearWorkflowConfiguration } from "../Config.ts";
import { wakeWorkflows } from "../jobs/WorkflowWake.ts";
import { workflowVmExecutionReleased } from "./WorkflowVmFollowUpState.ts";
import { wakeQueuedThreadVm } from "./ThreadVmWakeAdmission.ts";

export interface PauseClaim {
  readonly allocationId: string;
  readonly operationId: string;
  readonly claimId: string;
  readonly computeRef: string;
  readonly templateId: string;
  readonly provisionOperationId: string;
  readonly threadId: string;
  readonly repositoryId: string;
  readonly generation: number;
  readonly phase: "pending" | "sealed" | "completed";
  readonly bootId: string;
  readonly pauseDispatchedAt: string | null;
  readonly pauseDispatchClaimId: string | null;
  readonly canSettleDispatch: boolean;
}

/** Preserve the actual guest acknowledgement before the allocation's pause row is reused. */
export const acknowledgeThreadVmPauseBackup = Effect.fnUntraced(function* (
  sql: PgClient,
  allocationId: string,
) {
  yield* sql`UPDATE relay_thread_vm_backups x SET source_reopened_at=COALESCE(x.source_reopened_at,p.source_reopened_at)
    FROM relay_thread_vm_pauses p WHERE p.allocation_id=${allocationId}
      AND p.phase IN ('cancelled','completed') AND p.source_reopened_at IS NOT NULL
      AND x.operation_id=p.backup_operation_id AND x.allocation_id=p.allocation_id
      AND x.generation=p.generation AND x.source_receipt=p.source_receipt`;
});

/** A placement lock is shared with command admission and moves. The claim survives worker loss. */
export function makeThreadVmPauseStore(sql: PgClient) {
  // Allow the worker's 10s dispatch window and 60s client deadline, then
  // stock E2B's 10s read, 70s handler, and 80s detached pause budgets.
  const dispatchExpired = sql`x.pause_dispatched_at <= clock_timestamp()-interval '4 minutes'`;
  const cancelledReclaim = sql`x.workflow_checkpoint ? 'finishedWorkspaceRevision'
    AND EXISTS(SELECT 1 FROM relay_workflow_jobs j JOIN relay_workflow_vm_follow_ups f USING(job_id)
      WHERE j.job_id=t.workflow_job_id AND j.job_id=x.workflow_checkpoint->>'jobId'
        AND j.status='cancelled' AND f.reclaim_operation_id=x.operation_id
        AND f.workspace_revision::text=x.workflow_checkpoint->>'finishedWorkspaceRevision'
        AND ${workflowVmExecutionReleased(sql)})`;

  const reserveIdle = Effect.fn("relay.thread_vm.pause.reserve_idle")(function* (hostId: string) {
    return yield* sql.withTransaction(
      Effect.gen(function* () {
        const [candidate] = yield* sql<{
          allocationId: string;
          generation: number;
          workflowJobId: string | null;
        }>`
          SELECT a.allocation_id AS "allocationId", t.generation,t.workflow_job_id AS "workflowJobId"
          FROM relay_thread_vm_allocations a
          JOIN relay_thread_vm_provisions p ON p.allocation_id = a.allocation_id
          JOIN relay_thread_vm_capacity c ON c.allocation_id = a.allocation_id AND c.state = 'started'
          JOIN relay_thread_vm_activity v ON v.allocation_id = a.allocation_id
          JOIN relay_thread_vm_policies policy ON policy.organization_id = a.organization_id
          JOIN relay_thread_vm_ready s ON s.allocation_id = a.allocation_id
          JOIN relay_thread_vm_bindings b ON b.allocation_id = a.allocation_id
          JOIN relay_thread_placements t ON t.thread_id = a.thread_id
          WHERE a.runtime_protocol='native-v1' AND (a.resource_kind='personal' OR (a.resource_kind='organization_workflow'
              AND EXISTS(SELECT 1 FROM relay_workflow_jobs j JOIN relay_workflow_recovery_heads h USING(job_id)
                JOIN relay_workflow_recovery_records r ON r.publication_id=h.publication_id
                WHERE r.manifest->>'supportsVmCheckpointRecovery'='true' AND j.job_id=t.workflow_job_id AND j.status IN ('awaiting_review','awaiting_input')
                  AND j.pending_control IS NULL AND j.record#>>'{progress,checkpoint,checkpointId}' IS NOT NULL))) AND c.host_id = ${hostId} AND c.state = 'started'
            AND a.state = 'running' AND a.deleted_at IS NULL AND a.compute_ref IS NOT NULL
            AND p.phase = 'created' AND s.phase = 'ready' AND b.revoked_at IS NULL
            AND b.generation = p.generation AND t.environment_id = b.environment_id
            AND t.generation = p.generation AND t.operation_id IS NULL
            AND v.activity = 'idle' AND v.observed_at >= clock_timestamp() - interval '2 minutes'
            AND v.idle_since <= clock_timestamp() - make_interval(mins => policy.pause_after_idle_minutes)
            AND NOT EXISTS (SELECT 1 FROM relay_thread_execution_admissions e
              WHERE e.thread_id = a.thread_id AND e.generation = p.generation AND e.completed = false
                AND NOT (e.environment_id=t.environment_id AND jsonb_exists(v.inactive_work_ids,e.work_id)))
            AND NOT EXISTS (SELECT 1 FROM relay_thread_commands q
              WHERE q.thread_id = a.thread_id AND q.receipt_json IS NULL)
            AND NOT EXISTS (SELECT 1 FROM relay_thread_vm_pauses x
              WHERE x.allocation_id = a.allocation_id AND (x.phase IN ('pending','sealed') OR (x.phase='cancelled' AND x.source_reopened_at IS NULL) OR (x.phase='completed' AND NOT EXISTS (SELECT 1 FROM relay_thread_vm_resumes r WHERE r.allocation_id=a.allocation_id AND r.generation=t.generation AND r.phase='completed'))))
            AND NOT EXISTS (SELECT 1 FROM relay_thread_vm_pauses x
              JOIN relay_thread_native_checkpoint_operations n ON n.operation_id=x.operation_id AND n.phase='active'
              WHERE x.allocation_id=a.allocation_id)
            AND NOT EXISTS (SELECT 1 FROM relay_thread_vm_backups x
              WHERE x.allocation_id = a.allocation_id
                AND (x.phase IN ('pending','creating','captured','verifying','cleanup') OR ((x.source_receipt IS NOT NULL OR (x.phase='failed' AND x.capture_started_at IS NULL)) AND x.source_reopened_at IS NULL
                  AND NOT EXISTS(SELECT 1 FROM relay_thread_vm_pauses p WHERE p.backup_operation_id=x.operation_id))))
          ORDER BY v.idle_since, a.allocation_id LIMIT 1 FOR UPDATE OF t SKIP LOCKED`;
        if (!candidate) return null;
        // The candidate query owns the placement lock, shared with new commands and moves.
        const [workflowCheckpoint] = candidate.workflowJobId
          ? yield* sql<RelayThreadVmWorkflowCheckpoint>`
              SELECT j.job_id AS "jobId",j.record#>>'{progress,checkpoint,checkpointId}' AS "checkpointId",
                COALESCE((j.record#>>'{progress,checkpoint,generation}')::int,0) AS "checkpointGeneration",
                h.publication_id AS "publicationId",h.revision AS "publicationRevision"
              FROM relay_workflow_jobs j JOIN relay_workflow_recovery_heads h USING(job_id)
              JOIN relay_workflow_recovery_records r ON r.publication_id=h.publication_id AND r.job_id=j.job_id
              JOIN relay_thread_vm_bindings b ON b.allocation_id=${candidate.allocationId} AND b.generation=${candidate.generation}
              WHERE j.job_id=${candidate.workflowJobId} AND j.status IN ('awaiting_review','awaiting_input')
                AND j.pending_control IS NULL AND j.record#>>'{progress,checkpoint,checkpointId}' IS NOT NULL
                AND r.manifest->>'supportsVmCheckpointRecovery'='true'
                AND COALESCE(j.record#>'{progress,resultSaving}','null'::jsonb)='null'::jsonb
                AND COALESCE(j.record#>'{progress,manualPause}','null'::jsonb)='null'::jsonb
                AND r.manifest#>>'{binding,environmentId}'=b.environment_id
                AND (r.manifest#>>'{binding,generation}')::int=b.generation`
          : [];
        if (candidate.workflowJobId && !workflowCheckpoint) return null;
        yield* acknowledgeThreadVmPauseBackup(sql, candidate.allocationId);
        const operationId = yield* (yield* Crypto.Crypto).randomUUIDv4;
        yield* sql`INSERT INTO relay_thread_vm_pauses (allocation_id, operation_id, generation, phase, workflow_checkpoint)
          VALUES (${candidate.allocationId}, ${operationId}, ${candidate.generation}, 'pending',
            ${workflowCheckpoint ? sql.json(workflowCheckpoint) : null})
          ON CONFLICT (allocation_id) DO UPDATE SET operation_id = excluded.operation_id,
            generation = excluded.generation, phase = 'pending', boot_id = NULL, workflow_checkpoint=excluded.workflow_checkpoint,
            native_checkpoint_operation_id = NULL, source_receipt=NULL,backup_operation_id=NULL,source_sequence = NULL, source_frozen_at = NULL, source_reopened_at = NULL,
            pause_dispatch_claim_id=NULL,pause_dispatched_at=NULL,pause_acknowledged_at=NULL,
            claim_id = NULL, claim_until = NULL, retry_at = clock_timestamp()
          WHERE relay_thread_vm_pauses.phase IN ('cancelled','completed')`;
        return candidate.allocationId;
      }),
    );
  });

  const reserveFinished = Effect.fn("relay.thread_vm.pause.reserve_finished")(function* (
    hostId: string,
    linear: Pick<LinearWorkflowConfiguration, "clientId" | "organizationId"> | undefined,
  ) {
    const capacity = makeThreadVmCapacityStore(sql);
    const allocationId = yield* capacity.finishedVmDueToPause(hostId, linear, true);
    if (!allocationId) return null;
    return yield* sql.withTransaction(
      Effect.gen(function* () {
        const [owner] = yield* sql<{ jobId: string }>`SELECT t.workflow_job_id AS "jobId"
          FROM relay_thread_vm_allocations a JOIN relay_thread_placements t USING(thread_id)
          WHERE a.allocation_id=${allocationId}`;
        if (!owner?.jobId || !(yield* lockWorkflowVmCheckpoint(sql, owner.jobId))) return null;
        yield* sql`SELECT allocation_id FROM relay_thread_vm_allocations WHERE allocation_id=${allocationId} FOR UPDATE`;
        if ((yield* capacity.finishedVmDueToPause(hostId, linear, true)) !== allocationId)
          return null;
        const [checkpoint] = yield* sql<RelayThreadVmWorkflowCheckpoint & { generation: number }>`
          SELECT j.job_id AS "jobId",h.publication_id AS "checkpointId",0 AS "checkpointGeneration",
            h.publication_id AS "publicationId",h.revision AS "publicationRevision",
            COALESCE(f.workspace_revision,0)::text AS "finishedWorkspaceRevision",t.generation,
            v.background_revision AS "backgroundRevision"
          FROM relay_thread_placements t JOIN relay_workflow_jobs j ON j.job_id=t.workflow_job_id
          JOIN relay_workflow_recovery_heads h USING(job_id)
          JOIN relay_workflow_recovery_records r ON r.publication_id=h.publication_id AND r.job_id=j.job_id AND r.revision=h.revision
          JOIN relay_thread_vm_bindings b ON b.allocation_id=${allocationId} AND b.environment_id=t.environment_id
            AND b.generation=t.generation AND b.revoked_at IS NULL
          LEFT JOIN relay_workflow_vm_follow_ups f ON f.job_id=j.job_id
          LEFT JOIN relay_thread_vm_activity v ON v.allocation_id=b.allocation_id
          WHERE j.job_id=${owner.jobId} AND ${workflowVmExecutionReleased(sql)}
            AND r.manifest->>'terminalExecutionReleased'='true'
            AND r.manifest#>>'{binding,allocationId}'=b.allocation_id
            AND r.manifest#>>'{binding,environmentId}'=b.environment_id
            AND r.manifest#>>'{binding,generation}'=b.generation::text`;
        if (!checkpoint) return null;
        const { generation, backgroundRevision, ...proof } = checkpoint;
        const operationId = yield* (yield* Crypto.Crypto).randomUUIDv4;
        yield* acknowledgeThreadVmPauseBackup(sql, allocationId);
        const inserted = yield* sql`INSERT INTO relay_thread_vm_pauses
          (allocation_id,operation_id,generation,phase,workflow_checkpoint)
          VALUES (${allocationId},${operationId},${generation},'pending',
            ${sql.json({
              ...proof,
              finishedWorkspaceRevision: Number(proof.finishedWorkspaceRevision),
              ...(backgroundRevision ? { backgroundRevision } : {}),
            })})
          ON CONFLICT(allocation_id) DO UPDATE SET operation_id=excluded.operation_id,
            generation=excluded.generation,phase='pending',workflow_checkpoint=excluded.workflow_checkpoint,
            boot_id=NULL,native_checkpoint_operation_id=NULL,source_receipt=NULL,backup_operation_id=NULL,
            source_sequence=NULL,source_frozen_at=NULL,source_reopened_at=NULL,pause_dispatch_claim_id=NULL,
            pause_dispatched_at=NULL,pause_acknowledged_at=NULL,claim_id=NULL,claim_until=NULL,retry_at=clock_timestamp()
          WHERE relay_thread_vm_pauses.phase IN ('cancelled','completed')
            AND relay_thread_vm_pauses.source_reopened_at IS NOT NULL RETURNING allocation_id`;
        if (!inserted.length) return null;
        yield* sql`INSERT INTO relay_workflow_vm_follow_ups(job_id,reclaim_operation_id)
          VALUES(${owner.jobId},${operationId})
          ON CONFLICT(job_id) DO UPDATE SET reclaim_operation_id=excluded.reclaim_operation_id,reclaim_fallback=false`;
        return allocationId;
      }),
    );
  });

  /** Cancelling an uncertified pause holds delivery until the guest acknowledges its reopened fence. */
  const cancelBeforeFreeze = Effect.fn("relay.thread_vm.pause.cancel_before_freeze")(
    function* (input: {
      readonly threadId: string;
      readonly environmentId: string;
      readonly generation: number;
      readonly operationId: string;
    }) {
      return yield* sql.withTransaction(
        Effect.gen(function* () {
          const [placement] =
            yield* sql`SELECT 1 FROM relay_thread_placements WHERE thread_id=${input.threadId}
        AND environment_id=${input.environmentId} AND generation=${input.generation} AND operation_id IS NULL FOR UPDATE`;
          if (!placement) return false;
          const [allocation] = yield* sql<{
            allocationId: string;
          }>`SELECT a.allocation_id AS "allocationId" FROM relay_thread_vm_allocations a
        JOIN relay_thread_vm_bindings b USING(allocation_id)
        WHERE a.runtime_protocol='native-v1' AND (a.resource_kind='personal' OR (a.resource_kind='organization_workflow' AND EXISTS(SELECT 1 FROM relay_thread_vm_pauses x WHERE x.allocation_id=a.allocation_id AND x.operation_id=${input.operationId} AND x.workflow_checkpoint IS NOT NULL))) AND a.thread_id=${input.threadId} AND a.state='running' AND a.deleted_at IS NULL
          AND b.environment_id=${input.environmentId} AND b.generation=${input.generation} AND b.revoked_at IS NULL FOR UPDATE OF a`;
          if (!allocation) return false;
          const rows =
            yield* sql`UPDATE relay_thread_vm_pauses SET phase='cancelled',claim_id=NULL,claim_until=NULL
        WHERE allocation_id=${allocation.allocationId} AND operation_id=${input.operationId} AND generation=${input.generation}
          AND phase='pending' AND native_checkpoint_operation_id IS NULL AND source_frozen_at IS NULL AND claim_id IS NULL
        RETURNING allocation_id`;
          if (rows.length !== 1) return false;
          yield* sql`UPDATE relay_thread_vm_activity SET revision=revision+1,activity='unknown',observed_at=NULL,idle_since=NULL,
        pause_due_at=NULL,delete_due_at=NULL,deadline_idle_since=NULL,deadline_policy_revision=NULL,deadline_time_zone=NULL,lifecycle_checked_at=NULL
        WHERE allocation_id=${allocation.allocationId}`;
          return true;
        }),
      );
    },
  );

  const claim = Effect.fn("relay.thread_vm.pause.claim")(function* (hostId: string) {
    return yield* sql.withTransaction(
      Effect.gen(function* () {
        const [row] = yield* sql<Omit<PauseClaim, "claimId">>`
          SELECT x.allocation_id AS "allocationId", x.operation_id AS "operationId",
            a.compute_ref AS "computeRef", a.template_id AS "templateId", p.operation_id AS "provisionOperationId",
            a.thread_id AS "threadId", b.repository_id AS "repositoryId",
            x.generation, x.phase, x.boot_id AS "bootId",x.pause_dispatched_at::text AS "pauseDispatchedAt",
            x.pause_dispatch_claim_id AS "pauseDispatchClaimId",
            COALESCE(${dispatchExpired},false) AS "canSettleDispatch"
          FROM relay_thread_vm_pauses x
          JOIN relay_thread_vm_allocations a ON a.allocation_id = x.allocation_id
          JOIN relay_thread_vm_provisions p ON p.allocation_id = x.allocation_id
          JOIN relay_thread_vm_capacity c ON c.allocation_id = a.allocation_id AND c.compute_ref = a.compute_ref
          JOIN relay_thread_vm_bindings b ON b.allocation_id = x.allocation_id
            AND b.generation = x.generation AND b.revoked_at IS NULL
          JOIN relay_thread_placements t ON t.thread_id = a.thread_id
          WHERE a.runtime_protocol='native-v1' AND (a.resource_kind='personal' OR (a.resource_kind='organization_workflow' AND x.workflow_checkpoint IS NOT NULL)) AND c.host_id = ${hostId}
            AND ((a.state='running' AND c.state='started' AND x.phase IN ('pending','sealed'))
              OR (a.state='paused' AND c.state='released' AND x.phase='completed' AND x.pause_dispatch_claim_id IS NOT NULL))
            AND a.deleted_at IS NULL
            AND t.generation = x.generation AND t.environment_id = b.environment_id
            AND t.operation_id IS NULL
            AND x.source_sequence IS NOT NULL
            AND x.source_frozen_at IS NOT NULL AND x.boot_id IS NOT NULL
            AND EXISTS(SELECT 1 FROM relay_thread_vm_backups z WHERE z.operation_id=x.backup_operation_id
              AND z.phase='verified' AND z.native_capture_receipt IS NOT NULL AND z.source_receipt=x.source_receipt)
            AND ((x.native_checkpoint_operation_id IS NULL AND x.workflow_checkpoint IS NOT NULL)
              OR EXISTS (SELECT 1 FROM relay_thread_native_checkpoint_operations n
                WHERE n.operation_id=x.operation_id AND n.checkpoint_operation_id=x.native_checkpoint_operation_id AND n.phase='active'))
            AND ((x.pause_dispatch_claim_id IS NULL AND (x.pause_dispatched_at IS NULL OR x.pause_acknowledged_at IS NOT NULL))
              OR (x.phase IN ('sealed','completed') AND x.pause_dispatch_claim_id IS NOT NULL AND x.pause_dispatched_at IS NOT NULL
                AND (${dispatchExpired} OR (
                  x.phase='sealed' AND (x.claim_id IS NULL OR x.pause_dispatched_at <= clock_timestamp()-interval '2 minutes')
                  AND ${cancelledReclaim}))))
            AND x.retry_at <= clock_timestamp()
            AND (x.claim_until IS NULL OR x.claim_until <= clock_timestamp())
          ORDER BY x.retry_at, x.allocation_id LIMIT 1 FOR UPDATE OF x SKIP LOCKED`;
        if (!row) return null;
        const claimId = yield* (yield* Crypto.Crypto).randomUUIDv4;
        yield* sql`UPDATE relay_thread_vm_pauses SET claim_id = ${claimId},
          claim_until = clock_timestamp() + interval '2 minutes'
          WHERE allocation_id = ${row.allocationId}`;
        return { ...row, claimId } satisfies PauseClaim;
      }),
    );
  });

  const markSealed = Effect.fn("relay.thread_vm.pause.mark_sealed")(function* (
    claim: PauseClaim,
    bootId: string,
  ) {
    const rows = yield* sql`UPDATE relay_thread_vm_pauses SET phase = 'sealed'
      WHERE allocation_id = ${claim.allocationId} AND operation_id = ${claim.operationId}
        AND claim_id = ${claim.claimId} AND claim_until > clock_timestamp()
        AND phase IN ('pending','sealed') AND boot_id=${bootId}
        AND (native_checkpoint_operation_id IS NOT NULL OR workflow_checkpoint IS NOT NULL) AND source_frozen_at IS NOT NULL
        AND EXISTS(SELECT 1 FROM relay_thread_vm_backups z WHERE z.operation_id=relay_thread_vm_pauses.backup_operation_id
          AND z.phase='verified' AND z.native_capture_receipt IS NOT NULL AND z.source_receipt=relay_thread_vm_pauses.source_receipt)
      RETURNING allocation_id`;
    return rows.length === 1;
  });

  /** Persist before POST. A paused observation can settle capacity without clearing this dispatch fence. */
  const beginPause = Effect.fn("relay.thread_vm.pause.begin_dispatch")(function* (
    claim: PauseClaim,
  ) {
    return yield* sql.withTransaction(
      Effect.gen(function* () {
        yield* sql`SELECT thread_id FROM relay_thread_placements WHERE thread_id=${claim.threadId} FOR UPDATE`;
        yield* sql`SELECT allocation_id FROM relay_thread_vm_allocations WHERE allocation_id=${claim.allocationId} FOR UPDATE`;
        const rows =
          yield* sql`UPDATE relay_thread_vm_pauses x SET pause_dispatch_claim_id=${claim.claimId},pause_dispatched_at=clock_timestamp()
        WHERE x.allocation_id=${claim.allocationId} AND x.operation_id=${claim.operationId} AND x.generation=${claim.generation}
          AND x.claim_id=${claim.claimId} AND x.claim_until>clock_timestamp() AND x.phase='sealed'
          AND x.pause_dispatched_at IS NULL AND x.pause_dispatch_claim_id IS NULL
          AND EXISTS(SELECT 1 FROM relay_thread_vm_allocations a JOIN relay_thread_placements t USING(thread_id)
            JOIN relay_thread_vm_bindings b USING(allocation_id) JOIN relay_thread_vm_provisions p USING(allocation_id)
            WHERE a.runtime_protocol='native-v1' AND (a.resource_kind='personal' OR (a.resource_kind='organization_workflow' AND x.workflow_checkpoint IS NOT NULL)) AND a.allocation_id=x.allocation_id AND a.state='running' AND a.deleted_at IS NULL AND a.compute_ref=${claim.computeRef}
              AND t.thread_id=${claim.threadId} AND t.generation=x.generation AND t.operation_id IS NULL
              AND b.generation=x.generation AND b.environment_id=t.environment_id AND b.revoked_at IS NULL
              AND p.phase='created' AND p.operation_id=${claim.provisionOperationId})
        RETURNING x.allocation_id`;
        return rows.length === 1;
      }),
    );
  });
  /** An exact call acknowledgement can settle transport after its worker claim expires. */
  const acknowledgePause = Effect.fn("relay.thread_vm.pause.acknowledge_dispatch")(function* (
    claim: PauseClaim,
  ) {
    const rows =
      yield* sql`UPDATE relay_thread_vm_pauses x SET pause_dispatch_claim_id=NULL,pause_acknowledged_at=clock_timestamp()
      WHERE x.allocation_id=${claim.allocationId} AND x.operation_id=${claim.operationId} AND x.generation=${claim.generation}
        AND x.phase IN ('sealed','completed') AND x.boot_id=${claim.bootId}
        AND x.pause_dispatch_claim_id=${claim.claimId} AND x.pause_dispatched_at IS NOT NULL
        AND EXISTS(SELECT 1 FROM relay_thread_vm_allocations a WHERE a.runtime_protocol='native-v1' AND (a.resource_kind='personal' OR (a.resource_kind='organization_workflow' AND x.workflow_checkpoint IS NOT NULL)) AND a.allocation_id=x.allocation_id AND a.thread_id=${claim.threadId} AND a.compute_ref=${claim.computeRef}
          AND a.deleted_at IS NULL AND a.state IN ('running','paused'))
      RETURNING x.allocation_id`;
    return rows.length === 1;
  });
  const finish = Effect.fn("relay.thread_vm.pause.finish")(function* (
    claim: PauseClaim,
    recovery?: "observed" | "confirmed",
  ) {
    return yield* sql.withTransaction(
      Effect.gen(function* () {
        // Lock order matches command admission: placement, then allocation.
        yield* sql`SELECT thread_id FROM relay_thread_placements WHERE thread_id = ${claim.threadId} FOR UPDATE`;
        const [allocation] = yield* sql<{ state: string; computeRef: string }>`
          SELECT state, compute_ref AS "computeRef" FROM relay_thread_vm_allocations
          WHERE allocation_id = ${claim.allocationId} AND thread_id=${claim.threadId}
            AND deleted_at IS NULL AND runtime_protocol='native-v1' FOR UPDATE`;
        const [pause] = yield* sql<{ phase: string; workflowJobId: string | null }>`
          SELECT x.phase,t.workflow_job_id AS "workflowJobId" FROM relay_thread_vm_pauses x
          JOIN relay_thread_vm_backups z ON z.operation_id=x.backup_operation_id AND z.phase='verified'
            AND z.native_capture_receipt IS NOT NULL AND z.source_receipt=x.source_receipt
            AND z.allocation_id=x.allocation_id AND z.generation=x.generation AND z.compute_ref=${claim.computeRef}
          JOIN relay_thread_placements t ON t.thread_id=${claim.threadId} AND t.generation=x.generation
          WHERE x.allocation_id = ${claim.allocationId} AND x.operation_id = ${claim.operationId}
            AND x.generation=${claim.generation} AND x.boot_id=${claim.bootId}
            AND x.claim_id = ${claim.claimId} AND x.claim_until > clock_timestamp()
            AND ((x.pause_dispatch_claim_id IS NULL AND (x.pause_dispatched_at IS NULL OR x.pause_acknowledged_at IS NOT NULL))
              OR (x.phase IN ('sealed','completed') AND x.pause_dispatch_claim_id=${claim.pauseDispatchClaimId}
                AND ((${recovery === "confirmed"} AND ${dispatchExpired})
                  OR (x.phase='sealed' AND ${recovery === "observed"} AND ${cancelledReclaim})))) FOR UPDATE OF x`;
        const alreadyPaused = pause?.phase === "completed" && allocation?.state === "paused";
        if (
          !pause ||
          (!alreadyPaused && (pause.phase !== "sealed" || allocation?.state !== "running")) ||
          allocation?.computeRef !== claim.computeRef
        )
          return false;
        const [placement] = yield* sql`SELECT 1 FROM relay_thread_placements t
          JOIN relay_thread_vm_bindings b ON b.thread_id = t.thread_id
          WHERE t.thread_id = ${claim.threadId} AND t.generation = ${claim.generation}
            AND t.operation_id IS NULL AND b.allocation_id = ${claim.allocationId}
            AND b.environment_id = t.environment_id AND b.generation = t.generation
            AND b.revoked_at IS NULL`;
        if (!placement) return false;
        if (!alreadyPaused) {
          const capacity = yield* sql`SELECT 1 FROM relay_thread_vm_capacity
            WHERE allocation_id = ${claim.allocationId} AND state = 'started'
              AND compute_ref = ${claim.computeRef} FOR UPDATE`;
          if (capacity.length !== 1) return false;
          yield* sql`UPDATE relay_thread_vm_allocations SET state = 'paused'
            WHERE allocation_id = ${claim.allocationId}`;
          yield* sql`UPDATE relay_thread_vm_capacity SET state = 'released'
            WHERE allocation_id = ${claim.allocationId} AND state = 'started'
              AND compute_ref = ${claim.computeRef}`;
        }
        // An early cancelled-workflow observation frees capacity while leaving
        // the original dispatch fence in place.
        yield* sql`UPDATE relay_thread_vm_pauses SET phase = 'completed',
          pause_dispatch_claim_id=CASE WHEN ${recovery === "confirmed"} THEN NULL ELSE pause_dispatch_claim_id END,
          pause_acknowledged_at=CASE WHEN ${recovery === "confirmed"} THEN clock_timestamp() ELSE pause_acknowledged_at END,
          claim_id = NULL, claim_until = NULL WHERE allocation_id = ${claim.allocationId}`;
        const [finished] =
          yield* sql`UPDATE relay_workflow_vm_follow_ups SET reclaim_operation_id=NULL,reclaim_fallback=false
          WHERE reclaim_operation_id=${claim.operationId} RETURNING job_id`;
        if (finished || pause.workflowJobId) yield* wakeWorkflows();
        else yield* wakeQueuedThreadVm(sql, claim.threadId);
        return true;
      }),
    );
  });

  const cancel = Effect.fn("relay.thread_vm.pause.cancel")(function* (claim: PauseClaim) {
    return yield* sql.withTransaction(
      Effect.gen(function* () {
        const rows = yield* sql`UPDATE relay_thread_vm_pauses SET phase = 'cancelled',
        claim_id = NULL, claim_until = NULL WHERE allocation_id = ${claim.allocationId}
        AND operation_id = ${claim.operationId} AND claim_id = ${claim.claimId}
        AND phase IN ('pending','sealed') AND pause_dispatched_at IS NULL AND pause_dispatch_claim_id IS NULL RETURNING allocation_id`;
        if (rows.length)
          yield* sql`UPDATE relay_thread_vm_activity SET revision = revision + 1,
        activity = 'unknown', observed_at = NULL, idle_since = NULL
        WHERE allocation_id = ${claim.allocationId}`;
        return rows.length === 1;
      }),
    );
  });
  const defer = Effect.fn("relay.thread_vm.pause.defer")(function* (claim: PauseClaim) {
    yield* sql`UPDATE relay_thread_vm_pauses SET claim_id = NULL, claim_until = NULL,
      retry_at = clock_timestamp() + interval '1 minute'
      WHERE allocation_id = ${claim.allocationId} AND operation_id = ${claim.operationId}
        AND claim_id = ${claim.claimId}
        AND (phase IN ('pending','sealed') OR (phase='completed' AND pause_dispatch_claim_id IS NOT NULL))`;
  });
  return {
    reserveIdle,
    reserveFinished,
    cancelBeforeFreeze,
    claim,
    markSealed,
    beginPause,
    acknowledgePause,
    finish,
    cancel,
    defer,
  };
}

export const supersedeUnissuedWorkflowPause = Effect.fn("relay.thread_vm.pause.supersede_workflow")(
  function* (sql: PgClient, threadId: string, jobId: string) {
    return yield* sql.withTransaction(
      Effect.gen(function* () {
        const job = yield* lockWorkflowVmCheckpoint(sql, jobId);
        if (!job || job.record.runtime?.kind !== "vm" || job.record.runtime.threadId !== threadId)
          return false;
        const response = yield* authorizeWorkflowVmCheckpoint(sql, job);
        if (
          (!response || response.checkpointDispatch) &&
          job.pendingControl?.response.operation !== "cancel"
        )
          return false;
        const [pause] = yield* sql<{
          operationId: string;
          generation: number;
          environmentId: string;
        }>`
          SELECT x.operation_id AS "operationId",x.generation,t.environment_id AS "environmentId"
          FROM relay_thread_vm_pauses x JOIN relay_thread_vm_allocations a USING(allocation_id)
          JOIN relay_thread_placements t ON t.thread_id=a.thread_id AND t.generation=x.generation
          WHERE t.thread_id=${threadId} AND t.workflow_job_id=${jobId} AND a.resource_kind='organization_workflow'
            AND x.workflow_checkpoint->>'jobId'=${jobId} AND x.phase='pending'
            AND x.pause_dispatched_at IS NULL AND x.pause_dispatch_claim_id IS NULL
            AND x.source_frozen_at IS NULL AND x.source_receipt IS NULL AND x.claim_id IS NULL`;
        return pause
          ? yield* makeThreadVmPauseStore(sql).cancelBeforeFreeze({ ...pause, threadId })
          : false;
      }),
    );
  },
);

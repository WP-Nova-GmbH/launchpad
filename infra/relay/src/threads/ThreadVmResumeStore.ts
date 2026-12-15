import type { PgClient } from "@effect/sql-pg/PgClient";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import {
  lockReadyWorkflowVmProviders,
  makeThreadVmCapacityStore,
  workflowVmCodexConnectionReady,
} from "./ThreadVmCapacityStore.ts";
import { releaseThreadNativeCheckpointOperation } from "./ThreadNativeCheckpointStore.ts";
import { workflowVmClaudeGatewayReadySql } from "../jobs/WorkflowVmClaude.ts";
import type { ThreadVmCaptureSourceReceipt } from "../machines/E2BNativeSnapshotReceipt.ts";
import { acknowledgeThreadVmPauseBackup } from "./ThreadVmPauseStore.ts";
import { clearThreadVmIdleDeadline } from "./ThreadVmPolicy.ts";
import { personalVmSourceMissing } from "./ThreadVmSourceActivation.ts";
import {
  authorizeWorkflowVmCheckpoint,
  lockWorkflowVmCheckpoint,
} from "../jobs/WorkflowVmCheckpoint.ts";
import {
  authorizeWorkflowVmFollowUpRequest,
  workflowVmExecutionReleased,
} from "./WorkflowVmFollowUpState.ts";

export class ThreadVmResumeConflict extends Schema.TaggedError<ThreadVmResumeConflict>()(
  "ThreadVmResumeConflict",
  { message: Schema.String },
) {}
const conflict = (message: string) => new ThreadVmResumeConflict({ message });

// Four catalog reads, native Connect, and authenticated guest reopening share one attempt.
export const THREAD_VM_RESUME_ATTEMPT_TIMEOUT_MS = 7 * 60_000;
const RESUME_CLAIM_DURATION_MS = THREAD_VM_RESUME_ATTEMPT_TIMEOUT_MS + 60_000;
const UNKNOWN_CONNECT_SETTLE_AFTER_MS = 4 * 60_000;
const operationId = () =>
  Array.from(globalThis.crypto.getRandomValues(new Uint8Array(16)), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");

interface ResumeRecord {
  readonly operationId: string;
  readonly allocationId: string;
  readonly generation: number;
  readonly phase: "waiting" | "resuming" | "completed";
}
export interface ResumeClaim extends ResumeRecord {
  readonly claimId: string;
  readonly threadId: string;
  readonly workflowJobId: string | null;
  readonly repositoryId: string;
  readonly computeRef: string;
  readonly templateId: string;
  readonly provisionOperationId: string;
  readonly pauseOperationId: string | null;
  readonly guestPauseOperationId: string | null;
  readonly finalSaveOperationId: string | null;
  readonly capacityState: "reserved" | "started";
  readonly hostId: string;
  readonly unknownConnectClaimId: string | null;
}

/** Power may return under a cleaned-up final save's hold; execution still waits
 * for its guest activation acknowledgement. Queries use placement t/allocation a. */
export const threadVmResumePlacement = (sql: PgClient) => sql`(NOT ${personalVmSourceMissing(sql)}
  AND (t.operation_id IS NULL OR EXISTS(
  SELECT 1 FROM relay_thread_vm_final_saves f WHERE f.operation_id=t.operation_id
    AND f.thread_id=t.thread_id AND f.generation=t.generation AND f.environment_id=t.environment_id
    AND f.allocation_id=a.allocation_id AND f.compute_ref=a.compute_ref
    AND f.original_state='running' AND f.phase='aborted')))`;

/** SQL aliases t (placement) and a (allocation). The guest still checks the response revision. */
export const workflowVmNativePauseCheckpoint = (sql: PgClient) => sql`EXISTS (
  SELECT 1 FROM relay_workflow_jobs j JOIN relay_workflow_recovery_heads h USING(job_id)
  JOIN relay_workflow_recovery_records r ON r.publication_id=h.publication_id AND r.job_id=j.job_id
  WHERE j.job_id=t.workflow_job_id AND j.organization_id=t.organization_id AND j.repository_id=t.repository_id
    AND j.record#>>'{runtime,threadId}'=t.thread_id
    AND j.record#>>'{progress,status}' IN ('awaiting_review','awaiting_input')
    AND j.record#>>'{progress,checkpoint,checkpointId}' IS NOT NULL
    AND j.status IN ('awaiting_review','awaiting_input','cancelling')
    AND r.manifest->>'supportsVmCheckpointRecovery'='true'
    AND r.manifest#>>'{binding,jobId}'=j.job_id AND r.manifest#>>'{binding,threadId}'=t.thread_id
    AND r.manifest#>>'{binding,environmentId}'=t.environment_id
    AND r.manifest#>>'{binding,generation}'=t.generation::text)`;

const workflowVmCheckpointControlUnissued = (sql: PgClient) => sql`NOT EXISTS (
  SELECT 1 FROM relay_workflow_jobs j WHERE j.job_id=t.workflow_job_id AND
    (j.pending_control->'checkpointDispatch' IS NOT NULL OR j.pending_control->'supersededCheckpoint' IS NOT NULL
      OR j.record#>>'{progress,approvalPending}'='true'
      OR COALESCE(j.record#>'{progress,resultSaving}','null'::jsonb)<>'null'::jsonb
      OR COALESCE(j.record#>'{progress,manualPause}','null'::jsonb)<>'null'::jsonb
      OR (j.pending_control#>>'{response,operation}' IN ('approve','input','request_changes')
        AND j.pending_control->>'responseId' IS NULL)))`;

/** This proves only recoverable native power, not a disk backup or safe offline cancellation. */
export const workflowVmHasResumableNativePause = (sql: PgClient) => sql`(
  a.runtime_protocol='native-v1' AND a.resource_kind='organization_workflow'
  AND a.compute_ref IS NOT NULL AND a.native_paused_generation=t.generation
  AND t.audience='repository' AND t.operation_id IS NULL AND ${workflowVmNativePauseCheckpoint(sql)}
  AND ${workflowVmCheckpointControlUnissued(sql)}
  AND NOT EXISTS (SELECT 1 FROM relay_thread_vm_pauses p2
    WHERE p2.allocation_id=a.allocation_id AND p2.generation=t.generation
      AND (p2.phase IN ('pending','sealed') OR p2.pause_dispatch_claim_id IS NOT NULL
        OR (p2.source_reopened_at IS NULL AND (p2.phase='completed'
          OR p2.workflow_checkpoint->>'jobId' IS DISTINCT FROM t.workflow_job_id
          OR p2.pause_dispatched_at IS NOT NULL))))
  AND NOT EXISTS (SELECT 1 FROM relay_thread_vm_backups z
    WHERE z.allocation_id=a.allocation_id AND z.generation=t.generation
      AND (z.phase IN ('pending','creating','captured','verifying','cleanup')
        OR (z.source_receipt IS NOT NULL AND z.source_reopened_at IS NULL AND NOT EXISTS (
          SELECT 1 FROM relay_thread_vm_pauses p2 WHERE p2.allocation_id=a.allocation_id
            AND p2.generation=t.generation AND p2.phase='cancelled' AND p2.backup_operation_id=z.operation_id
            AND p2.source_receipt=z.source_receipt))))
)`;

/** Recognize an exact finished reclaim, including automatic native pause while capture was unissued. */
export const workflowVmFinishedReclaim = (sql: PgClient) => sql`EXISTS(
  SELECT 1 FROM relay_workflow_jobs j JOIN relay_workflow_vm_follow_ups f USING(job_id)
  JOIN relay_thread_vm_pauses x ON x.operation_id=f.reclaim_operation_id
  WHERE j.job_id=t.workflow_job_id AND ${workflowVmExecutionReleased(sql)}
    AND x.allocation_id=a.allocation_id AND x.generation=t.generation
    AND x.workflow_checkpoint->>'finishedWorkspaceRevision'=f.workspace_revision::text
    AND (x.phase='pending' OR (x.phase='cancelled' AND f.reclaim_fallback AND x.source_reopened_at IS NOT NULL))
)`;

/** A completed run can wake an intact native pause without a Review/Input response. */
const workflowVmFollowUpCanResume = (sql: PgClient) => sql`(
  EXISTS(SELECT 1 FROM relay_workflow_jobs j JOIN relay_workflow_vm_follow_ups f USING(job_id)
    WHERE j.job_id=t.workflow_job_id AND ${workflowVmExecutionReleased(sql)}
      AND f.allocation_id=a.allocation_id AND f.generation=t.generation
      AND f.operation_id IS NOT NULL AND f.reclaim_operation_id IS NULL)
  AND (a.native_paused_generation=t.generation OR EXISTS(SELECT 1 FROM relay_thread_vm_pauses x
    WHERE x.allocation_id=a.allocation_id AND x.generation=t.generation AND x.phase='completed'
      AND x.workflow_checkpoint->>'jobId'=t.workflow_job_id
      AND x.workflow_checkpoint ? 'finishedWorkspaceRevision'))
  AND NOT EXISTS(SELECT 1 FROM relay_thread_vm_pauses p2
    WHERE p2.allocation_id=a.allocation_id AND p2.generation=t.generation
      AND (p2.phase IN ('pending','sealed') OR p2.pause_dispatch_claim_id IS NOT NULL))
)`;

/** Explicit wake reserves the same allocation and waits for physical host capacity. */
export function makeThreadVmResumeStore(sql: PgClient) {
  /** Only an exact, non-waking native inspection may call this. A timeout
   * releases power capacity without inventing a frozen conversation checkpoint. */
  const reconcileNativePause = Effect.fn("relay.thread_vm.resume.reconcile_native_pause")(
    function* (input: {
      readonly allocationId: string;
      readonly computeRef: string;
      readonly threadId: string;
      readonly generation: number;
      readonly operationId: string;
      readonly hostId: string;
      readonly capacityOperationId: string;
      readonly workflowJobId?: string;
    }) {
      return yield* sql.withTransaction(
        Effect.gen(function* () {
          if (input.workflowJobId) {
            const job = yield* lockWorkflowVmCheckpoint(sql, input.workflowJobId);
            if (
              !job ||
              job.record.runtime?.kind !== "vm" ||
              job.record.runtime.threadId !== input.threadId
            )
              return false;
          }
          yield* sql`SELECT thread_id FROM relay_thread_placements
            WHERE thread_id=${input.threadId} FOR UPDATE`;
          const [current] = yield* sql<{
            environmentId: string;
          }>`SELECT t.environment_id AS "environmentId" FROM relay_thread_vm_allocations a
            JOIN relay_thread_vm_bindings b USING(allocation_id)
            JOIN relay_environment_credentials k ON k.credential_id=b.credential_id
            JOIN relay_thread_vm_provisions p USING(allocation_id)
            JOIN relay_thread_placements t ON t.thread_id=a.thread_id
            JOIN relay_thread_vm_capacity c ON c.allocation_id=a.allocation_id
            WHERE a.runtime_protocol='native-v1' AND a.resource_kind=${input.workflowJobId ? "organization_workflow" : "personal"}
              AND a.allocation_id=${input.allocationId} AND a.compute_ref=${input.computeRef}
              AND a.thread_id=${input.threadId} AND a.state='running' AND a.deleted_at IS NULL
              AND t.generation=${input.generation} AND ${
                input.workflowJobId
                  ? sql`t.operation_id IS NULL AND t.audience='repository' AND t.workflow_job_id=${input.workflowJobId}
                    AND p.workflow_snapshot IS NOT NULL
                    AND ((${workflowVmNativePauseCheckpoint(sql)} AND ${workflowVmCheckpointControlUnissued(sql)})
                      OR ${workflowVmFinishedReclaim(sql)})`
                  : sql`${threadVmResumePlacement(sql)} AND t.owner_user_id=a.owner_user_id`
              }
              AND t.environment_id=b.environment_id
              AND b.generation=t.generation AND b.revoked_at IS NULL AND k.revoked_at IS NULL
              AND p.operation_id=${input.operationId} AND p.generation=t.generation AND p.phase='created' AND p.ingress_recovery_claim_id IS NULL
              AND c.host_id=${input.hostId} AND c.operation_id=${input.capacityOperationId} AND c.compute_ref=a.compute_ref AND c.state='started'
              AND NOT EXISTS (SELECT 1 FROM relay_thread_vm_pauses x WHERE x.allocation_id=a.allocation_id
                AND (x.phase='sealed' OR (x.phase='pending' AND x.claim_id IS NOT NULL)))
              AND NOT EXISTS (SELECT 1 FROM relay_thread_vm_resumes r WHERE r.allocation_id=a.allocation_id AND r.phase IN ('waiting','resuming'))
              AND NOT EXISTS(SELECT 1 FROM relay_thread_vm_pauses x WHERE x.allocation_id=a.allocation_id
                AND (x.pause_dispatch_claim_id IS NOT NULL OR (x.phase='pending' AND x.pause_dispatched_at IS NOT NULL)))
            FOR UPDATE OF a,c`;
          if (!current) return false;
          const [pause] = yield* sql<{
            operationId: string;
            phase: string;
            backupOperationId: string | null;
            sourceReceipt: ThreadVmCaptureSourceReceipt | null;
            checkpointOperationId: string | null;
            bootId: string | null;
            sourceFrozen: boolean;
            workflowCheckpoint: ThreadVmCaptureSourceReceipt["workflowCheckpoint"] | null;
          }>`SELECT operation_id AS "operationId",phase,backup_operation_id AS "backupOperationId",
            source_receipt AS "sourceReceipt",native_checkpoint_operation_id AS "checkpointOperationId",
            boot_id AS "bootId",source_frozen_at IS NOT NULL AS "sourceFrozen",workflow_checkpoint AS "workflowCheckpoint"
            FROM relay_thread_vm_pauses WHERE allocation_id=${input.allocationId}
              AND generation=${input.generation} FOR UPDATE`;
          const backups = yield* sql<{
            operationId: string;
            phase: string;
            sourceReceipt: ThreadVmCaptureSourceReceipt | null;
            unissued: boolean;
          }>`SELECT x.operation_id AS "operationId",x.phase,x.source_receipt AS "sourceReceipt",
            (x.capture_started_at IS NULL AND x.snapshot_id IS NULL AND x.source_template_id IS NULL
              AND x.source_build_id IS NULL AND x.probe_receipt IS NULL AND x.native_capture_receipt IS NULL) AS unissued
            FROM relay_thread_vm_backups x WHERE x.allocation_id=${input.allocationId}
              AND x.generation=${input.generation} AND x.compute_ref=${input.computeRef}
              AND (x.phase IN ('pending','creating','captured','verifying','cleanup')
                OR (x.source_reopened_at IS NULL AND (x.source_receipt IS NOT NULL OR (x.phase='failed' AND x.capture_started_at IS NULL))))
              AND NOT EXISTS(SELECT 1 FROM relay_thread_vm_final_saves f WHERE f.backup_operation_id=x.operation_id)
            FOR UPDATE`;
          for (const backup of backups) {
            if (["creating", "captured", "verifying", "cleanup"].includes(backup.phase))
              return false;
            const receipt = backup.sourceReceipt,
              captureOperationId =
                pause?.backupOperationId === backup.operationId
                  ? pause.operationId
                  : backup.operationId;
            if (
              input.workflowJobId &&
              (pause?.backupOperationId !== backup.operationId ||
                receipt?.workflowCheckpoint?.jobId !== input.workflowJobId)
            )
              return false;
            if (
              receipt &&
              (receipt.allocationId !== input.allocationId ||
                receipt.computeRef !== input.computeRef ||
                receipt.threadId !== input.threadId ||
                receipt.generation !== input.generation ||
                receipt.environmentId !== current.environmentId ||
                receipt.provisionOperationId !== input.operationId ||
                receipt.captureOperationId !== captureOperationId)
            )
              return false;
            if (backup.phase === "pending" && !backup.unissued) return false;
          }
          if (
            pause?.phase === "pending" &&
            (pause.checkpointOperationId || (pause.workflowCheckpoint && pause.sourceFrozen))
          ) {
            const backup = backups.find((row) => row.operationId === pause.backupOperationId);
            if (
              !backup ||
              backup.phase !== "pending" ||
              !backup.unissued ||
              !pause.sourceReceipt ||
              pause.sourceReceipt.nativeCheckpointOperationId !== pause.checkpointOperationId ||
              pause.sourceReceipt.bootId !== pause.bootId ||
              !pause.sourceFrozen
            )
              return false;
            if (pause.checkpointOperationId) {
              const pins =
                yield* sql`SELECT operation_id FROM relay_thread_native_checkpoint_operations
              WHERE operation_id IN (${pause.operationId},${backup.operationId})
                AND checkpoint_operation_id=${pause.checkpointOperationId} AND phase='active'
                AND EXISTS(SELECT 1 FROM relay_thread_vm_backups x JOIN relay_thread_vm_pauses p ON p.backup_operation_id=x.operation_id
                  WHERE x.operation_id=${backup.operationId} AND p.operation_id=${pause.operationId}
                    AND p.source_receipt=x.source_receipt)`;
              if (pins.length !== 2) return false;
            } else {
              const [exact] = yield* sql`SELECT 1 FROM relay_thread_vm_pauses p
                JOIN relay_thread_vm_backups x ON x.operation_id=p.backup_operation_id
                WHERE p.operation_id=${pause.operationId} AND x.operation_id=${backup.operationId}
                  AND p.source_receipt=x.source_receipt
                  AND p.source_receipt->'workflowCheckpoint'=p.workflow_checkpoint
                  AND p.workflow_checkpoint->>'jobId'=${input.workflowJobId ?? null}`;
              if (!exact) return false;
            }
          } else if (
            pause?.phase === "pending" &&
            (pause.backupOperationId || pause.sourceReceipt || pause.bootId || pause.sourceFrozen)
          )
            return false;
          // A write-ahead candidate has no native side effect to reconcile.
          // Keep the generic source pin until its real activation acknowledgement.
          for (const backup of backups) {
            if (backup.phase !== "pending") continue;
            const pauseOwned = backup.operationId === pause?.backupOperationId;
            yield* sql`UPDATE relay_thread_vm_backups SET phase=${pauseOwned ? "retired" : "failed"},claim_id=NULL,claim_until=NULL
              WHERE operation_id=${backup.operationId} AND phase='pending' AND capture_started_at IS NULL`;
            if (pauseOwned && pause?.checkpointOperationId)
              yield* releaseThreadNativeCheckpointOperation(sql, {
                threadId: input.threadId,
                operationId: backup.operationId,
              });
          }
          // The guest may already own this drain even before publishing its
          // checkpoint. Keep its identity and delivery hold until resumed ack.
          yield* sql`UPDATE relay_thread_vm_pauses SET phase='cancelled',claim_id=NULL,claim_until=NULL
            WHERE allocation_id=${input.allocationId} AND generation=${input.generation} AND phase='pending'
              AND claim_id IS NULL AND pause_dispatched_at IS NULL AND pause_dispatch_claim_id IS NULL`;
          yield* sql`UPDATE relay_thread_vm_allocations SET state='paused',native_paused_generation=${input.generation}
            WHERE allocation_id=${input.allocationId}`;
          if (pause?.workflowCheckpoint?.finishedWorkspaceRevision !== undefined)
            yield* sql`UPDATE relay_workflow_vm_follow_ups SET reclaim_operation_id=NULL,reclaim_fallback=false
              WHERE reclaim_operation_id=${pause.operationId}`;
          yield* sql`UPDATE relay_thread_vm_capacity SET state='released'
            WHERE operation_id=${input.capacityOperationId} AND allocation_id=${input.allocationId} AND compute_ref=${input.computeRef} AND state='started'`;
          yield* sql`UPDATE relay_thread_vm_activity SET revision=revision+1,activity='unknown',observed_at=NULL,
            idle_since=NULL,${clearThreadVmIdleDeadline(sql)} WHERE allocation_id=${input.allocationId}`;
          return true;
        }),
      );
    },
  );
  const get = Effect.fn("relay.thread_vm.resume.get")(function* (allocationId: string) {
    const [row] = yield* sql<ResumeRecord>`SELECT operation_id AS "operationId",
      allocation_id AS "allocationId", generation, phase
      FROM relay_thread_vm_resumes WHERE allocation_id = ${allocationId}`;
    return row ?? null;
  });
  const request = Effect.fn("relay.thread_vm.resume.request")(function* (
    threadId: string,
    workflowJobId?: string,
    followUp = false,
  ) {
    return yield* sql.withTransaction(
      Effect.gen(function* () {
        const job = workflowJobId ? yield* lockWorkflowVmCheckpoint(sql, workflowJobId) : null;
        const response = job && !followUp ? yield* authorizeWorkflowVmCheckpoint(sql, job) : null;
        const followUpRequest =
          job && followUp ? yield* authorizeWorkflowVmFollowUpRequest(sql, job) : null;
        if (
          workflowJobId &&
          !(followUp ? followUpRequest : response && !response.checkpointDispatch)
        )
          return yield* conflict("The workflow checkpoint no longer permits this wake.");
        const [placement] = yield* sql<{ generation: number; operationId: string | null }>`
        SELECT generation, operation_id AS "operationId" FROM relay_thread_placements
        WHERE thread_id = ${threadId} AND workflow_job_id IS NOT DISTINCT FROM ${workflowJobId ?? null} FOR UPDATE`;
        if (!placement) return yield* conflict("Thread placement is unavailable for wake");
        const [allocation] = yield* sql<{
          allocationId: string;
          state: string;
          computeRef: string;
          nativePausedGeneration: number | null;
          runtimeProtocol: string;
        }>`
        SELECT allocation_id AS "allocationId", state, compute_ref AS "computeRef",
          native_paused_generation AS "nativePausedGeneration",runtime_protocol AS "runtimeProtocol"
        FROM relay_thread_vm_allocations WHERE thread_id = ${threadId}
          AND resource_kind=${workflowJobId ? "organization_workflow" : "personal"}
          AND deleted_at IS NULL FOR UPDATE`;
        if (allocation && allocation.runtimeProtocol !== "native-v1")
          return yield* conflict(
            "This VM belongs to an earlier runtime and requires manual migration.",
          );
        if (!allocation || allocation.state !== "paused" || !allocation.computeRef)
          return yield* conflict("VM is not paused");
        const [placementReady] = yield* sql`SELECT 1 FROM relay_thread_placements t
          JOIN relay_thread_vm_allocations a ON a.allocation_id=${allocation.allocationId} AND a.thread_id=t.thread_id
          WHERE t.thread_id=${threadId} AND ${workflowJobId ? sql`t.operation_id IS NULL` : threadVmResumePlacement(sql)}`;
        if (!placementReady) return yield* conflict("Thread placement is unavailable for wake");
        const [binding] = yield* sql`SELECT 1 FROM relay_thread_vm_bindings b
        JOIN relay_environment_credentials k ON k.credential_id=b.credential_id
        WHERE b.allocation_id = ${allocation.allocationId}
          AND b.generation = ${placement.generation} AND b.revoked_at IS NULL AND k.revoked_at IS NULL
          AND NOT EXISTS(SELECT 1 FROM relay_thread_vm_pauses x WHERE x.allocation_id=b.allocation_id AND x.pause_dispatch_claim_id IS NOT NULL)`;
        const [pause] = yield* sql`SELECT 1 FROM relay_thread_vm_pauses x
        WHERE allocation_id = ${allocation.allocationId} AND phase = 'completed' AND generation=${placement.generation}
        ${
          response
            ? sql`AND x.workflow_checkpoint->>'jobId'=${workflowJobId}
          AND x.workflow_checkpoint->>'checkpointId'=${response.checkpoint.checkpointId}
          AND x.workflow_checkpoint->>'checkpointGeneration'=${String(response.checkpoint.generation ?? 0)}
          AND x.source_receipt->'workflowCheckpoint'=x.workflow_checkpoint AND x.source_reopened_at IS NULL`
            : sql``
        }`;
        const [native] =
          workflowJobId && !pause
            ? yield* sql`SELECT 1 FROM relay_thread_placements t JOIN relay_thread_vm_allocations a USING(thread_id)
            WHERE t.thread_id=${threadId} AND a.allocation_id=${allocation.allocationId}
              AND ${followUp ? workflowVmFollowUpCanResume(sql) : workflowVmHasResumableNativePause(sql)}`
            : [];
        if (
          !binding ||
          (!pause &&
            (workflowJobId ? !native : allocation.nativePausedGeneration !== placement.generation))
        )
          return yield* conflict("VM pause has not been confirmed");
        if (
          followUpRequest &&
          job?.record.status === "cancelled" &&
          allocation.nativePausedGeneration === placement.generation
        ) {
          const [awaitingGuest] = yield* sql`SELECT 1 FROM relay_thread_vm_pauses
            WHERE allocation_id=${allocation.allocationId} AND generation=${placement.generation}
              AND phase IN ('cancelled','completed') AND source_reopened_at IS NULL
              AND workflow_checkpoint->>'jobId'=${job.jobId}
              AND workflow_checkpoint ? 'finishedWorkspaceRevision'`;
          if (!awaitingGuest) {
            // A provider timeout can pause a cancelled VM before a reclaim is
            // reserved. Give its guest the same activation handshake on wake.
            yield* acknowledgeThreadVmPauseBackup(sql, allocation.allocationId);
            const [activation] = yield* sql`INSERT INTO relay_thread_vm_pauses
              (allocation_id,operation_id,generation,phase,workflow_checkpoint)
              SELECT b.allocation_id,${operationId()},b.generation,'cancelled',jsonb_build_object(
                'jobId',h.job_id,'checkpointId',h.publication_id,'checkpointGeneration',0,
                'publicationId',h.publication_id,'publicationRevision',h.revision,
                'finishedWorkspaceRevision',f.workspace_revision)
              FROM relay_workflow_recovery_heads h
              JOIN relay_workflow_recovery_records r USING(job_id,publication_id,revision)
              JOIN relay_workflow_vm_follow_ups f USING(job_id)
              JOIN relay_thread_vm_bindings b ON b.allocation_id=f.allocation_id AND b.generation=f.generation
              WHERE h.job_id=${job.jobId} AND b.allocation_id=${allocation.allocationId}
                AND b.generation=${placement.generation} AND b.revoked_at IS NULL
                AND r.manifest->>'terminalExecutionReleased'='true'
                AND r.manifest#>>'{binding,allocationId}'=b.allocation_id
                AND r.manifest#>>'{binding,environmentId}'=b.environment_id
                AND r.manifest#>>'{binding,generation}'=b.generation::text
              ON CONFLICT(allocation_id) DO UPDATE SET operation_id=excluded.operation_id,
                generation=excluded.generation,phase=excluded.phase,workflow_checkpoint=excluded.workflow_checkpoint,
                boot_id=NULL,source_receipt=NULL,backup_operation_id=NULL,source_sequence=NULL,
                native_checkpoint_operation_id=NULL,source_frozen_at=NULL,source_reopened_at=NULL,
                pause_dispatched_at=NULL,pause_acknowledged_at=NULL,claim_id=NULL,claim_until=NULL,
                retry_at=clock_timestamp()
              WHERE relay_thread_vm_pauses.phase IN ('cancelled','completed')
                AND relay_thread_vm_pauses.source_reopened_at IS NOT NULL
                AND relay_thread_vm_pauses.pause_dispatch_claim_id IS NULL
              RETURNING allocation_id`;
            if (!activation)
              return yield* conflict("The cancelled workflow has no saved state for a safe wake.");
          }
        }
        const prior = yield* get(allocation.allocationId);
        if (prior?.phase !== "completed" && prior) {
          if (
            (response && prior.operationId !== response.responseId) ||
            (followUpRequest && prior.operationId !== followUpRequest.operationId)
          )
            return yield* conflict("Another response already owns this VM wake.");
          return prior;
        }
        const [host] = yield* sql<{ hostId: string }>`SELECT host_id AS "hostId"
        FROM relay_thread_vm_capacity WHERE allocation_id = ${allocation.allocationId}
        ORDER BY position DESC LIMIT 1`;
        if (!host) return yield* conflict("VM host is unknown");
        if (prior && response?.responseId === prior.operationId) {
          if (
            prior.generation !== placement.generation ||
            allocation.nativePausedGeneration !== placement.generation
          )
            return yield* conflict(
              "A later native pause has not been confirmed for this workflow wake.",
            );
          const [resume] =
            yield* sql<ResumeRecord>`UPDATE relay_thread_vm_resumes SET phase='waiting',retry_at=clock_timestamp()
            WHERE allocation_id=${allocation.allocationId} AND operation_id=${prior.operationId}
              AND generation=${placement.generation} AND phase='completed'
              AND claim_id IS NULL AND claim_until IS NULL AND connect_claim_id IS NULL
            RETURNING operation_id AS "operationId",allocation_id AS "allocationId",generation,phase`;
          if (!resume) return yield* conflict("The completed workflow wake changed.");
          const [capacity] =
            yield* sql`UPDATE relay_thread_vm_capacity c SET state='waiting',position=DEFAULT
            WHERE c.operation_id=${prior.operationId} AND c.allocation_id=${allocation.allocationId}
              AND c.host_id=${host.hostId} AND c.kind='resume' AND c.state='released' AND c.compute_ref=${allocation.computeRef}
              AND NOT EXISTS(SELECT 1 FROM relay_thread_vm_capacity active
                WHERE active.allocation_id=c.allocation_id AND active.state<>'released')
            RETURNING c.operation_id`;
          if (!capacity) return yield* conflict("The completed workflow wake capacity changed.");
          return resume;
        }
        const newOperationId =
          response?.responseId ?? followUpRequest?.operationId ?? operationId();
        yield* sql`INSERT INTO relay_thread_vm_resumes (allocation_id, operation_id, generation, phase)
        VALUES (${allocation.allocationId}, ${newOperationId}, ${placement.generation}, 'waiting')
        ON CONFLICT (allocation_id) DO UPDATE SET operation_id = excluded.operation_id,
          generation = excluded.generation, phase = 'waiting', claim_id = NULL,
          claim_until = NULL, connect_claim_id = NULL, retry_at = clock_timestamp()
        WHERE relay_thread_vm_resumes.phase = 'completed'`;
        yield* makeThreadVmCapacityStore(sql).request({
          operationId: newOperationId,
          allocationId: allocation.allocationId,
          hostId: host.hostId,
          kind: "resume",
        });
        return (yield* get(allocation.allocationId))!;
      }),
    );
  });

  const cancelWorkflow = Effect.fn("relay.thread_vm.resume.cancel_workflow")(function* (
    threadId: string,
    jobId: string,
  ) {
    return yield* sql.withTransaction(
      Effect.gen(function* () {
        const job = yield* lockWorkflowVmCheckpoint(sql, jobId);
        if (!job || job.record.runtime?.kind !== "vm" || job.record.runtime.threadId !== threadId)
          return "missing" as const;
        const [resume] = yield* sql<{ operationId: string; state: string }>`
          SELECT r.operation_id AS "operationId",c.state FROM relay_thread_vm_resumes r
          JOIN relay_thread_vm_allocations a USING(allocation_id)
          JOIN relay_thread_vm_capacity c ON c.operation_id=r.operation_id
          JOIN relay_thread_placements t ON t.thread_id=a.thread_id AND t.generation=r.generation
          WHERE t.thread_id=${threadId} AND t.workflow_job_id=${jobId}
            AND a.resource_kind='organization_workflow' AND a.deleted_at IS NULL
            AND r.phase IN ('waiting','resuming') FOR UPDATE OF r,c`;
        if (!resume) return "missing" as const;
        if (resume.state === "started") return "started" as const;
        const response = yield* authorizeWorkflowVmCheckpoint(sql, job);
        const followUp = yield* authorizeWorkflowVmFollowUpRequest(sql, job, resume.operationId);
        if (response?.responseId === resume.operationId || followUp) return "missing" as const;
        yield* makeThreadVmCapacityStore(sql).cancelUnstarted(resume.operationId);
        yield* sql`DELETE FROM relay_thread_vm_resumes WHERE operation_id=${resume.operationId}`;
        yield* sql`UPDATE relay_workflow_vm_follow_ups SET operation_id=NULL,requested_at=NULL
          WHERE job_id=${jobId} AND operation_id=${resume.operationId}`;
        return "released" as const;
      }),
    );
  });

  const claim = Effect.fn("relay.thread_vm.resume.claim")(function* (hostId: string) {
    return yield* sql.withTransaction(
      Effect.gen(function* () {
        // Capacity has already been admitted FIFO. Retry oldest due work first so a
        // powered VM waiting for its guest cannot monopolize the resume worker.
        const [row] = yield* sql<Omit<ResumeClaim, "claimId">>`
        SELECT r.operation_id AS "operationId", r.allocation_id AS "allocationId",
          r.generation, r.phase, a.thread_id AS "threadId",t.workflow_job_id AS "workflowJobId",
          r.connect_claim_id AS "unknownConnectClaimId",
          b.repository_id AS "repositoryId", a.compute_ref AS "computeRef", a.template_id AS "templateId",
          p.operation_id AS "provisionOperationId",final.operation_id AS "finalSaveOperationId",
          CASE WHEN x.phase IN ('cancelled','completed') AND x.source_reopened_at IS NULL THEN x.operation_id
            WHEN generic.operation_id IS NOT NULL THEN generic.operation_id
            WHEN a.native_paused_generation=r.generation THEN NULL ELSE x.operation_id END AS "pauseOperationId",
          CASE WHEN a.resource_kind='organization_workflow' AND x.phase='cancelled'
            AND x.workflow_checkpoint->>'jobId'=t.workflow_job_id
            AND x.workflow_checkpoint ? 'finishedWorkspaceRevision'
            AND x.source_frozen_at IS NULL AND x.native_checkpoint_operation_id IS NULL
            AND x.source_receipt IS NULL AND final.operation_id IS NULL
            THEN x.operation_id END AS "guestPauseOperationId",
          c.state AS "capacityState",c.host_id AS "hostId"
        FROM relay_thread_vm_resumes r
        JOIN relay_thread_vm_allocations a ON a.allocation_id = r.allocation_id
        JOIN relay_thread_vm_provisions p ON p.allocation_id = r.allocation_id
        LEFT JOIN relay_thread_vm_pauses x ON x.allocation_id = r.allocation_id AND x.generation=r.generation
        JOIN relay_thread_vm_capacity c ON c.operation_id = r.operation_id
        JOIN relay_thread_vm_bindings b ON b.allocation_id = r.allocation_id
          AND b.generation = r.generation AND b.revoked_at IS NULL
        JOIN relay_environment_credentials k ON k.credential_id=b.credential_id AND k.revoked_at IS NULL
        JOIN relay_thread_placements t ON t.thread_id = a.thread_id
        LEFT JOIN LATERAL(SELECT z.operation_id FROM relay_thread_vm_backups z
          WHERE z.allocation_id=a.allocation_id AND z.generation=t.generation AND z.compute_ref=a.compute_ref
            AND z.source_reopened_at IS NULL AND z.phase IN ('verified','failed','retiring','retired')
            AND (z.source_receipt @> jsonb_build_object('allocationId',a.allocation_id,'computeRef',a.compute_ref,
                'threadId',t.thread_id,'generation',t.generation,'environmentId',t.environment_id,
                'provisionOperationId',p.operation_id,'captureOperationId',z.operation_id)
              OR (z.source_receipt IS NULL AND z.phase='failed' AND z.capture_started_at IS NULL
                AND z.snapshot_id IS NULL AND z.source_template_id IS NULL AND z.source_build_id IS NULL
                AND z.probe_receipt IS NULL AND z.native_capture_receipt IS NULL))
            AND NOT EXISTS(SELECT 1 FROM relay_thread_vm_final_saves f WHERE f.backup_operation_id=z.operation_id)
            AND NOT EXISTS(SELECT 1 FROM relay_thread_vm_pauses p WHERE p.backup_operation_id=z.operation_id)
          ORDER BY z.created_at DESC,z.operation_id DESC LIMIT 1) generic ON true
        LEFT JOIN LATERAL(SELECT f.operation_id FROM relay_thread_vm_final_saves f
          WHERE f.allocation_id=a.allocation_id AND f.compute_ref=a.compute_ref AND f.thread_id=t.thread_id
            AND f.generation=t.generation AND f.environment_id=t.environment_id
            AND f.original_state='running' AND f.phase='aborted'
            AND (t.operation_id=f.operation_id OR (t.operation_id IS NULL AND EXISTS(
              SELECT 1 FROM relay_thread_vm_backups z WHERE z.operation_id=f.backup_operation_id
                AND z.source_receipt IS NOT NULL AND z.source_reopened_at IS NULL)))
          ORDER BY f.completed_at DESC,f.operation_id LIMIT 1) final ON true
        WHERE a.runtime_protocol='native-v1' AND c.host_id = ${hostId} AND r.phase IN ('waiting','resuming')
          AND c.state IN ('reserved','started') AND a.state IN ('paused','running')
          AND a.deleted_at IS NULL AND a.compute_ref IS NOT NULL
          AND (a.native_paused_generation=r.generation OR (x.phase='completed' AND x.generation=r.generation))
          AND t.generation = r.generation AND t.environment_id = b.environment_id
          AND ((a.resource_kind='personal' AND t.owner_user_id=a.owner_user_id AND ${threadVmResumePlacement(sql)})
            OR (a.resource_kind='organization_workflow' AND t.audience='repository' AND t.workflow_job_id IS NOT NULL
              AND t.operation_id IS NULL AND ((x.phase='completed' AND x.workflow_checkpoint->>'jobId'=t.workflow_job_id)
                OR ${workflowVmHasResumableNativePause(sql)} OR ${workflowVmFollowUpCanResume(sql)})))
          AND r.retry_at <= clock_timestamp()
          AND NOT EXISTS(SELECT 1 FROM relay_thread_vm_pauses x WHERE x.allocation_id=a.allocation_id AND x.pause_dispatch_claim_id IS NOT NULL)
          AND (r.connect_claim_id IS NULL OR r.connect_dispatched_at IS NULL
            OR r.connect_dispatched_at <= clock_timestamp() - ${UNKNOWN_CONNECT_SETTLE_AFTER_MS} * interval '1 millisecond')
          AND p.ingress_recovery_claim_id IS NULL
          AND (r.claim_until IS NULL OR r.claim_until <= clock_timestamp())
        ORDER BY r.retry_at,c.position LIMIT 1 FOR UPDATE OF r SKIP LOCKED`;
        if (!row) return null;
        const claimId = operationId();
        yield* sql`UPDATE relay_thread_vm_resumes SET claim_id = ${claimId},
        claim_until = clock_timestamp() + ${RESUME_CLAIM_DURATION_MS} * interval '1 millisecond'
        WHERE allocation_id = ${row.allocationId}`;
        return { ...row, claimId } satisfies ResumeClaim;
      }),
    );
  });
  const requireCurrent = Effect.fnUntraced(function* (claim: ResumeClaim, dispatchConnect = false) {
    if (claim.workflowJobId) {
      const job = yield* lockWorkflowVmCheckpoint(sql, claim.workflowJobId);
      const [current] = yield* sql`SELECT 1 FROM relay_thread_placements t
        JOIN relay_thread_vm_allocations a ON a.thread_id=t.thread_id
        JOIN relay_thread_vm_bindings b USING(allocation_id)
        JOIN relay_environment_credentials k ON k.credential_id=b.credential_id
        JOIN relay_thread_vm_provisions p USING(allocation_id)
        LEFT JOIN relay_thread_vm_pauses x ON x.allocation_id=a.allocation_id AND x.generation=t.generation
        WHERE t.thread_id=${claim.threadId} AND t.workflow_job_id=${claim.workflowJobId}
          AND t.audience='repository' AND t.repository_id=${claim.repositoryId}
          AND t.generation=${claim.generation} AND t.operation_id IS NULL
          AND a.runtime_protocol='native-v1' AND a.resource_kind='organization_workflow'
          AND a.allocation_id=${claim.allocationId} AND a.compute_ref=${claim.computeRef}
          AND a.deleted_at IS NULL AND a.state IN ('paused','running') AND a.template_id=${claim.templateId}
          AND b.environment_id=t.environment_id AND b.generation=t.generation AND b.repository_id=t.repository_id
          AND b.revoked_at IS NULL AND k.revoked_at IS NULL AND p.operation_id=${claim.provisionOperationId}
          AND p.generation=t.generation AND p.phase='created' AND p.ingress_recovery_claim_id IS NULL
          AND ((x.phase='completed' AND x.operation_id=${claim.pauseOperationId} AND x.pause_dispatch_claim_id IS NULL
            AND x.workflow_checkpoint->>'jobId'=t.workflow_job_id)
            OR ${workflowVmFollowUpCanResume(sql)}
            OR (${workflowVmHasResumableNativePause(sql)} AND (
              (x.phase='cancelled' AND x.operation_id=${claim.pauseOperationId})
              OR (${claim.pauseOperationId}::text IS NULL AND
                (x.phase IS DISTINCT FROM 'cancelled' OR x.source_reopened_at IS NOT NULL)))))
          AND NOT EXISTS(SELECT 1 FROM relay_thread_deletions d WHERE d.thread_id=t.thread_id)
        FOR UPDATE OF a`;
      if (!job || !current) return yield* conflict("Workflow resume ownership changed.");
      if (claim.capacityState === "reserved" || dispatchConnect) {
        const response = yield* authorizeWorkflowVmCheckpoint(sql, job);
        const followUp = yield* authorizeWorkflowVmFollowUpRequest(sql, job, claim.operationId);
        if (
          (!response || response.responseId !== claim.operationId || response.checkpointDispatch) &&
          !followUp
        )
          return yield* conflict("The workflow checkpoint no longer permits this wake.");
        if (!(yield* lockReadyWorkflowVmProviders(sql, job)))
          return yield* conflict("The original workflow Codex connection is unavailable.");
      }
      return;
    }
    const [current] = yield* sql<{ role: string; userId: string; organizationId: string }>`
      SELECT m.role,m.user_id AS "userId",m.organization_id AS "organizationId" FROM relay_thread_placements t
      JOIN relay_thread_vm_allocations a ON a.thread_id=t.thread_id
      JOIN relay_thread_vm_bindings b USING(allocation_id)
      JOIN relay_environment_credentials k ON k.credential_id=b.credential_id
      JOIN relay_thread_vm_provisions p USING(allocation_id)
      JOIN relay_organization_members m ON m.organization_id=t.organization_id AND m.user_id=t.owner_user_id
      JOIN relay_repositories repo ON repo.repository_id=t.repository_id AND repo.organization_id=t.organization_id
      WHERE a.runtime_protocol='native-v1' AND a.resource_kind='personal' AND t.thread_id=${claim.threadId} AND t.generation=${claim.generation}
        AND (t.operation_id IS NULL OR t.operation_id=${claim.finalSaveOperationId}) AND ${threadVmResumePlacement(sql)}
        AND a.allocation_id=${claim.allocationId} AND a.compute_ref=${claim.computeRef} AND a.deleted_at IS NULL
        AND a.state IN ('paused','running') AND a.template_id=${claim.templateId}
        AND t.owner_user_id=a.owner_user_id AND b.environment_id=t.environment_id AND b.generation=t.generation
        AND b.repository_id=t.repository_id
        AND b.revoked_at IS NULL AND k.revoked_at IS NULL
        AND p.operation_id=${claim.provisionOperationId} AND p.generation=t.generation AND p.phase='created'
        AND p.ingress_recovery_claim_id IS NULL
        AND NOT EXISTS(SELECT 1 FROM relay_thread_vm_pauses x WHERE x.allocation_id=a.allocation_id AND x.pause_dispatch_claim_id IS NOT NULL)
        AND (m.role='admin' OR EXISTS(SELECT 1 FROM relay_repository_access grant_access
          WHERE grant_access.repository_id=t.repository_id AND grant_access.organization_id=t.organization_id
            AND grant_access.user_id=t.owner_user_id))
      FOR UPDATE OF t,a FOR SHARE OF m,repo`;
    if (!current) return yield* conflict("Resume ownership or credentials changed.");
    if (current.role !== "admin") {
      const [grant] = yield* sql`SELECT 1 FROM relay_repository_access
        WHERE repository_id=${claim.repositoryId} AND user_id=${current.userId}
          AND organization_id=${current.organizationId} FOR SHARE`;
      if (!grant) return yield* conflict("The resume owner no longer has repository access.");
    }
  });
  const requireActive = Effect.fnUntraced(function* (claim: ResumeClaim, dispatchConnect = false) {
    yield* requireCurrent(claim, dispatchConnect);
    const [row] = yield* sql`SELECT 1 FROM relay_thread_vm_resumes
      WHERE allocation_id=${claim.allocationId} AND operation_id=${claim.operationId} AND generation=${claim.generation}
        AND claim_id=${claim.claimId} AND claim_until>clock_timestamp()
        AND phase IN ('waiting','resuming') AND connect_claim_id IS NULL FOR UPDATE`;
    const [capacity] = yield* sql`SELECT 1 FROM relay_thread_vm_capacity
      WHERE operation_id=${claim.operationId} AND allocation_id=${claim.allocationId}
        AND host_id=${claim.hostId} AND state='started' AND compute_ref=${claim.computeRef} FOR UPDATE`;
    if (!row || !capacity) return yield* conflict("Resume claim or execution capacity changed.");
  });
  const begin = Effect.fn("relay.thread_vm.resume.begin")(function* (claim: ResumeClaim) {
    return yield* sql.withTransaction(
      Effect.gen(function* () {
        yield* requireCurrent(claim);
        if (claim.capacityState === "reserved")
          yield* makeThreadVmCapacityStore(sql).beginExecution(claim.operationId);
        yield* requireActive(claim);
        yield* sql`UPDATE relay_thread_vm_resumes SET phase = 'resuming'
        WHERE allocation_id = ${claim.allocationId}`;
      }),
    );
  });
  const beginConnect = Effect.fn("relay.thread_vm.resume.begin_connect")(function* (
    claim: ResumeClaim,
    startWorkflowExecution = false,
  ) {
    yield* sql.withTransaction(
      Effect.gen(function* () {
        if (startWorkflowExecution) yield* begin(claim);
        // A fresh Connect can wake the sandbox even if the previous attempt got power back.
        yield* requireActive(claim, true);
        const rows =
          yield* sql`UPDATE relay_thread_vm_resumes SET connect_claim_id=${claim.claimId},
          connect_dispatched_at=clock_timestamp()
        WHERE allocation_id=${claim.allocationId} AND operation_id=${claim.operationId} AND phase='resuming'
        AND connect_claim_id IS NULL RETURNING allocation_id`;
        if (rows.length !== 1) return yield* conflict("Native resume was already dispatched.");
        // Connect may rotate the native routing token. A late acknowledgement
        // must not leave the next claim able to reuse the old execution's token.
        yield* sql`UPDATE relay_thread_vm_allocations SET sealed_traffic_access_token=NULL
          WHERE allocation_id=${claim.allocationId} AND compute_ref=${claim.computeRef}`;
      }),
    );
  });
  const releaseMissingPersonalWake = Effect.fn("relay.thread_vm.resume.release_missing_personal")(
    function* (claim: ResumeClaim) {
      if (claim.workflowJobId !== null) return yield* conflict("Expected a personal VM.");
      yield* sql.withTransaction(
        Effect.gen(function* () {
          yield* requireActive(claim);
          const [released] = yield* sql`UPDATE relay_thread_vm_capacity SET state='released'
            WHERE operation_id=${claim.operationId} AND allocation_id=${claim.allocationId}
              AND host_id=${claim.hostId} AND compute_ref=${claim.computeRef}
              AND kind='resume' AND state='started' RETURNING operation_id`;
          const [retired] = yield* sql`DELETE FROM relay_thread_vm_resumes
            WHERE allocation_id=${claim.allocationId} AND operation_id=${claim.operationId}
              AND claim_id=${claim.claimId} AND claim_until>clock_timestamp() AND phase='resuming'
              AND connect_claim_id IS NULL RETURNING operation_id`;
          if (!released || !retired) return yield* conflict("Resume claim or capacity changed.");
          const receipt = {
            kind: "native-personal-source-lost",
            operationId: claim.operationId,
            allocationId: claim.allocationId,
            computeRef: claim.computeRef,
            sourceOperationId: claim.provisionOperationId,
            generation: claim.generation,
            confirmedAbsent: true,
          };
          yield* sql`UPDATE relay_thread_vm_allocations SET state='paused',native_paused_generation=NULL,
            sealed_traffic_access_token=NULL,deletion_stop_receipt=${sql.json(receipt)}
            WHERE allocation_id=${claim.allocationId}`;
          yield* sql`UPDATE relay_thread_vm_activity SET revision=revision+1,activity='unknown',observed_at=NULL,
            idle_since=NULL,${clearThreadVmIdleDeadline(sql)} WHERE allocation_id=${claim.allocationId}`;
          if (claim.finalSaveOperationId)
            yield* sql`UPDATE relay_thread_placements SET operation_id=NULL
              WHERE thread_id=${claim.threadId} AND generation=${claim.generation}
                AND operation_id=${claim.finalSaveOperationId}`;
        }),
      );
    },
  );
  /** The worker only calls after a matching non-waking inspect still shows paused. */
  const releaseInactiveWorkflowWake = Effect.fn("relay.thread_vm.resume.release_inactive_workflow")(
    function* (claim: ResumeClaim) {
      if (!claim.workflowJobId || claim.capacityState !== "started") return false;
      return yield* sql.withTransaction(
        Effect.gen(function* () {
          const job = yield* lockWorkflowVmCheckpoint(sql, claim.workflowJobId!);
          if (!job) return false;
          const response = yield* authorizeWorkflowVmCheckpoint(sql, job);
          const followUp = yield* authorizeWorkflowVmFollowUpRequest(sql, job, claim.operationId);
          const park = response?.responseId === claim.operationId || followUp !== null;
          if (park && response?.checkpointDispatch) return false;
          yield* requireActive(claim);
          if (park && (yield* lockReadyWorkflowVmProviders(sql, job))) return false;
          const [row] =
            yield* sql`UPDATE relay_thread_vm_capacity c SET state=${park ? "waiting" : "released"}
            FROM relay_thread_vm_allocations a,relay_thread_vm_resumes r
            WHERE c.operation_id=${claim.operationId} AND c.host_id=${claim.hostId}
              AND c.kind='resume' AND c.state='started' AND c.compute_ref=${claim.computeRef}
              AND a.allocation_id=c.allocation_id AND a.state IN ('paused','running') AND a.compute_ref=${claim.computeRef}
              AND r.operation_id=c.operation_id AND r.claim_id=${claim.claimId}
              AND r.phase='resuming' AND r.connect_claim_id IS NULL RETURNING c.operation_id`;
          if (!row) return false;
          yield* sql`UPDATE relay_thread_vm_allocations SET state='paused',native_paused_generation=${claim.generation},
            sealed_traffic_access_token=NULL WHERE allocation_id=${claim.allocationId}`;
          yield* sql`UPDATE relay_thread_vm_activity SET revision=revision+1,activity='unknown',observed_at=NULL,
            idle_since=NULL,${clearThreadVmIdleDeadline(sql)} WHERE allocation_id=${claim.allocationId}`;
          if (park)
            yield* sql`UPDATE relay_thread_vm_resumes SET phase='waiting',claim_id=NULL,claim_until=NULL,retry_at=clock_timestamp()
              WHERE operation_id=${claim.operationId}`;
          else {
            yield* sql`DELETE FROM relay_thread_vm_resumes WHERE operation_id=${claim.operationId}`;
            yield* sql`UPDATE relay_workflow_vm_follow_ups SET operation_id=NULL,requested_at=NULL
              WHERE operation_id=${claim.operationId} AND allocation_id=${claim.allocationId}`;
          }
          return true;
        }),
      );
    },
  );
  /** Settlement records an exact transport result, even after its admission claim expired. */
  const settleConnect = Effect.fn("relay.thread_vm.resume.settle_connect")(function* (
    claim: ResumeClaim,
  ) {
    const rows =
      yield* sql`UPDATE relay_thread_vm_resumes r SET connect_claim_id=NULL,connect_dispatched_at=NULL
      WHERE r.allocation_id=${claim.allocationId} AND r.operation_id=${claim.operationId}
        AND r.generation=${claim.generation} AND r.connect_claim_id=${claim.claimId}
        AND EXISTS(SELECT 1 FROM relay_thread_vm_allocations a
          WHERE a.runtime_protocol='native-v1' AND a.resource_kind=${claim.workflowJobId ? "organization_workflow" : "personal"}
            AND a.allocation_id=r.allocation_id AND a.thread_id=${claim.threadId} AND a.compute_ref=${claim.computeRef})
      RETURNING r.allocation_id`;
    return rows.length === 1;
  });
  const finishPower = Effect.fn("relay.thread_vm.resume.finish_power")(function* (
    claim: ResumeClaim,
    sealedTrafficAccessToken: string,
  ) {
    return yield* sql.withTransaction(
      Effect.gen(function* () {
        yield* requireActive(claim);
        if (!sealedTrafficAccessToken.trim())
          return yield* conflict("Private ingress is unavailable.");
        const [allocation] = yield* sql<{ state: string; computeRef: string }>`
        SELECT state, compute_ref AS "computeRef" FROM relay_thread_vm_allocations
        WHERE allocation_id = ${claim.allocationId} FOR UPDATE`;
        const [resume] = yield* sql`SELECT 1 FROM relay_thread_vm_resumes
        WHERE allocation_id = ${claim.allocationId} AND operation_id = ${claim.operationId}
          AND claim_id = ${claim.claimId} AND claim_until > clock_timestamp()
          AND phase = 'resuming' AND connect_claim_id IS NULL FOR UPDATE`;
        const [capacity] = yield* sql`SELECT 1 FROM relay_thread_vm_capacity
        WHERE operation_id = ${claim.operationId} AND allocation_id = ${claim.allocationId}
          AND state = 'started' AND compute_ref = ${claim.computeRef} FOR UPDATE`;
        if (
          !resume ||
          !capacity ||
          allocation?.computeRef !== claim.computeRef ||
          !["paused", "running"].includes(allocation.state)
        )
          return false;
        yield* sql`UPDATE relay_thread_vm_allocations SET state = 'running',sealed_traffic_access_token=${sealedTrafficAccessToken}
        WHERE allocation_id = ${claim.allocationId}`;
        yield* sql`UPDATE relay_thread_vm_activity SET revision = revision + 1,
        activity = 'unknown', observed_at = NULL, idle_since = NULL,
        last_work_at = clock_timestamp() WHERE allocation_id = ${claim.allocationId}`;
        return true;
      }),
    );
  });
  const complete = Effect.fn("relay.thread_vm.resume.complete")(function* (claim: ResumeClaim) {
    return yield* sql.withTransaction(
      Effect.gen(function* () {
        yield* requireActive(claim);
        const rows = yield* sql`UPDATE relay_thread_vm_resumes r SET phase = 'completed',
      claim_id = NULL, claim_until = NULL FROM relay_thread_vm_allocations a
      WHERE a.runtime_protocol='native-v1' AND a.resource_kind=${claim.workflowJobId ? "organization_workflow" : "personal"}
        AND r.allocation_id = ${claim.allocationId} AND r.operation_id = ${claim.operationId}
        AND r.claim_id = ${claim.claimId} AND r.claim_until > clock_timestamp()
        AND r.phase = 'resuming' AND r.connect_claim_id IS NULL AND a.allocation_id = r.allocation_id
        AND a.state = 'running' AND a.compute_ref = ${claim.computeRef}
        AND (${claim.guestPauseOperationId}::text IS NULL OR EXISTS (
          SELECT 1 FROM relay_thread_vm_pauses x
          WHERE x.allocation_id=r.allocation_id AND x.generation=r.generation
            AND x.operation_id=${claim.guestPauseOperationId} AND x.phase='cancelled'
            AND x.source_reopened_at IS NOT NULL))
      RETURNING r.allocation_id`;
        if (rows.length === 1) {
          yield* sql`UPDATE relay_thread_vm_allocations SET native_paused_generation=NULL
            WHERE allocation_id=${claim.allocationId}`;
          yield* sql`UPDATE relay_workflow_vm_follow_ups SET operation_id=NULL,requested_at=NULL,
            open_until=clock_timestamp()+interval '1 minute'
            WHERE operation_id=${claim.operationId} AND allocation_id=${claim.allocationId} AND generation=${claim.generation}`;
        }
        return rows.length === 1;
      }),
    );
  });
  const defer = Effect.fn("relay.thread_vm.resume.defer")(function* (
    claim: ResumeClaim,
    workflowEnabled = true,
    awaitingGuest = false,
  ) {
    if (claim.workflowJobId && claim.capacityState === "reserved")
      yield* sql`UPDATE relay_thread_vm_capacity c SET state='waiting'
        FROM relay_thread_vm_resumes r,relay_workflow_jobs j
        WHERE c.operation_id=${claim.operationId} AND c.state='reserved'
          AND r.operation_id=c.operation_id AND r.phase='waiting' AND r.claim_id=${claim.claimId}
          AND j.job_id=${claim.workflowJobId} AND (${!workflowEnabled} OR NOT EXISTS (
            SELECT 1 FROM relay_codex_vm_connections x WHERE x.organization_id=j.organization_id
              AND x.connection_id=j.record#>>'{vmAdmission,codexConnectionId}' AND ${workflowVmCodexConnectionReady(sql)})
            OR NOT ${workflowVmClaudeGatewayReadySql(sql)})`;
    yield* sql`UPDATE relay_thread_vm_resumes SET claim_id = NULL, claim_until = NULL,
      retry_at = clock_timestamp() + ${awaitingGuest ? 5 : 60} * interval '1 second'
      WHERE allocation_id = ${claim.allocationId} AND operation_id = ${claim.operationId}
        AND claim_id = ${claim.claimId} AND phase IN ('waiting','resuming')`;
  });
  return {
    get,
    request: (threadId: string) => request(threadId),
    requestWorkflow: (threadId: string, jobId: string) => request(threadId, jobId),
    requestWorkflowFollowUp: (threadId: string, jobId: string) => request(threadId, jobId, true),
    cancelWorkflow,
    claim,
    begin,
    beginConnect,
    releaseInactiveWorkflowWake,
    releaseMissingPersonalWake,
    settleConnect,
    finishPower,
    complete,
    defer,
    reconcileNativePause,
  };
}

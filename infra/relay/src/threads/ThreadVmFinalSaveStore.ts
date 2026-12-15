import { makeThreadVmSavedDiskStore } from "./ThreadVmSavedDiskStore.ts";
import { readCurrentWorkflowCheckpoint } from "./WorkflowVmWorkspace.ts";
import type { PgClient } from "@effect/sql-pg/PgClient";
import * as Crypto from "effect/Crypto";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as NodeCrypto from "node:crypto";
import type { SqlError } from "effect/unstable/sql/SqlError";
import {
  E2BNativeSnapshotReceipt,
  ThreadVmCaptureSourceReceipt,
} from "../machines/E2BNativeSnapshotReceipt.ts";
import type { makeThreadArtifactObjects } from "./ThreadArtifactObjects.ts";
import { lockWorkflowVmCheckpoint } from "../jobs/WorkflowVmCheckpoint.ts";
import { readWorkflowVmPublishing } from "../jobs/WorkflowVmPublishing.ts";
import { makeThreadNativeCheckpointStore } from "./ThreadNativeCheckpointStore.ts";
import { makeThreadVmAllocationStore } from "./ThreadVmAllocationStore.ts";
import { makeThreadVmBackupRetentionStore } from "./ThreadVmBackupRetentionStore.ts";
import { idleDeadlines, makeThreadVmPolicyStore, lockThreadVmPolicy } from "./ThreadVmPolicy.ts";

export class ThreadVmFinalSaveConflict extends Schema.TaggedError<ThreadVmFinalSaveConflict>()(
  "ThreadVmFinalSaveConflict",
  { message: Schema.String },
) {}
const conflict = (message: string) => new ThreadVmFinalSaveConflict({ message });
const decodeCapture = Schema.decodeUnknownEffect(E2BNativeSnapshotReceipt);
const decodeSource = Schema.decodeUnknownEffect(ThreadVmCaptureSourceReceipt);
const decodeOperationId = Schema.decodeUnknownEffect(
  Schema.String.check(Schema.isPattern(/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/u)),
);
export interface FinalSave {
  readonly operationId: string;
  readonly threadId: string;
  readonly allocationId: string;
  readonly actorUserId: string | null;
  readonly environmentId: string;
  readonly generation: number;
  readonly hostId: string;
  readonly computeRef: string;
  readonly originalState: "running" | "paused";
  readonly reason: "idle" | "replacement" | "source_loss";
  readonly activityRevision: number;
  readonly idleSince: string | null;
  readonly sourceSequence: number | null;
  readonly nativeCheckpointOperationId: string | null;
  readonly backupOperationId: string | null;
  readonly sourceReceipt: ThreadVmCaptureSourceReceipt | null;
  readonly errorCode: string | null;
  readonly physicalDeleteStartedAt: string | null;
  readonly abortProbeStoppedAt: string | null;
  readonly sourceActivationPending: boolean;
  readonly phase:
    | "draining"
    | "frozen"
    | "saving"
    | "deleting"
    | "completed"
    | "aborting"
    | "aborted";
}

export interface MissingWorkflowVmSource {
  readonly allocationId: string;
  readonly computeRef: string;
  readonly generation: number;
  readonly hostId: string;
  readonly provisionOperationId: string;
  readonly threadId: string;
  readonly pauseClaim?: { readonly operationId: string; readonly claimId: string };
  readonly resumeClaim?: { readonly operationId: string; readonly claimId: string };
}

export type MissingWorkflowVmSourceReconciler = (
  input: MissingWorkflowVmSource,
) => Effect.Effect<boolean, SqlError>;

/** Internal protocol: a source acknowledgement and independent checkpoints must precede a new final disk capture. */
export function makeThreadVmFinalSaveStore(
  sql: PgClient,
  objects: ReturnType<typeof makeThreadArtifactObjects>,
) {
  const natives = makeThreadNativeCheckpointStore(sql, objects);
  const backups = makeThreadVmBackupRetentionStore(sql);
  const get = Effect.fn("relay.thread_vm.final_save.get")(function* (operationId: string) {
    const [row] =
      yield* sql<FinalSave>`SELECT operation_id AS "operationId", thread_id AS "threadId",
      allocation_id AS "allocationId", actor_user_id AS "actorUserId",environment_id AS "environmentId",
      generation, host_id AS "hostId",compute_ref AS "computeRef",original_state AS "originalState", reason,
      activity_revision AS "activityRevision",to_char(idle_since AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "idleSince",
      source_sequence AS "sourceSequence",native_checkpoint_operation_id AS "nativeCheckpointOperationId",
      backup_operation_id AS "backupOperationId",source_receipt AS "sourceReceipt",error_code AS "errorCode",
      to_char(physical_delete_started_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "physicalDeleteStartedAt",
      to_char(abort_probe_stopped_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "abortProbeStoppedAt",phase,
      (phase='aborted' AND original_state='running' AND EXISTS(
        SELECT 1 FROM relay_thread_placements t WHERE t.thread_id=f.thread_id
          AND t.environment_id=f.environment_id AND t.generation=f.generation
          AND (t.operation_id=f.operation_id OR (t.operation_id IS NULL AND EXISTS(
            SELECT 1 FROM relay_thread_vm_backups x WHERE x.operation_id=f.backup_operation_id
              AND x.source_receipt IS NOT NULL AND x.source_reopened_at IS NULL))))) AS "sourceActivationPending"
      FROM relay_thread_vm_final_saves f WHERE operation_id=${operationId}`;
    return row ?? null;
  });
  const lock = Effect.fnUntraced(function* (operationId: string) {
    const operation = yield* get(operationId);
    if (!operation) return yield* conflict("Final save does not exist.");
    // Admission, moves and disk expiry share this lock order.
    yield* sql`SELECT thread_id FROM relay_thread_placements WHERE thread_id=${operation.threadId} FOR UPDATE`;
    yield* sql`SELECT operation_id FROM relay_thread_vm_final_saves WHERE operation_id=${operationId} FOR UPDATE`;
    const current = (yield* get(operationId))!;
    if (current.phase !== "completed" && current.phase !== "aborted") {
      const [owned] = yield* sql`SELECT 1 FROM relay_thread_placements t
        JOIN relay_thread_vm_allocations a ON a.thread_id=t.thread_id
        JOIN relay_thread_vm_bindings b ON b.allocation_id=a.allocation_id
        WHERE a.runtime_protocol='native-v1' AND (a.resource_kind='personal' OR (a.resource_kind='organization_workflow' AND t.audience='repository' AND ${current.sourceReceipt?.workflowCheckpoint?.jobId ?? null}=t.workflow_job_id)) AND t.thread_id=${current.threadId} AND t.operation_id=${operationId}
          AND t.environment_id=${current.environmentId} AND t.generation=${current.generation}
          AND a.allocation_id=${current.allocationId} AND a.compute_ref=${current.computeRef}
          AND a.deleted_at IS NULL AND b.environment_id=t.environment_id AND b.generation=t.generation
          AND b.revoked_at IS NULL FOR UPDATE OF a`;
      if (!owned) return yield* conflict("Final save no longer owns its source allocation.");
    }
    return current;
  });
  const checkDeadline = Effect.fnUntraced(function* (
    operation: Pick<FinalSave, "threadId" | "reason" | "idleSince">,
  ) {
    if (operation.reason !== "idle") return;
    if (!operation.idleSince) return yield* conflict("The idle deadline is unavailable.");
    const [placement] = yield* sql<{
      organizationId: string;
    }>`SELECT organization_id AS "organizationId" FROM relay_thread_placements WHERE thread_id=${operation.threadId}`;
    if (!placement) return yield* conflict("Thread policy is unavailable.");
    yield* sql`SELECT organization_id FROM relay_thread_vm_policies WHERE organization_id=${placement.organizationId} FOR SHARE`;
    const { policy } = yield* makeThreadVmPolicyStore(sql).get(placement.organizationId);
    const deadlines = idleDeadlines({
      activity: "idle",
      idleSince: DateTime.makeUnsafe(operation.idleSince),
      policy,
    })!;
    const [now] = yield* sql<{
      at: string;
    }>`SELECT to_char(clock_timestamp() AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS at`;
    if (
      DateTime.makeUnsafe(now!.at).epochMilliseconds <
      DateTime.makeUnsafe(deadlines.deleteAt).epochMilliseconds
    )
      return yield* conflict("The current inactivity policy does not yet allow deletion.");
  });
  const requireStillIdle = Effect.fnUntraced(function* (operation: FinalSave) {
    const [idle] =
      yield* sql`SELECT 1 FROM relay_thread_vm_allocations a JOIN relay_thread_vm_activity v USING(allocation_id)
      WHERE a.runtime_protocol='native-v1' AND (a.resource_kind='personal' OR (a.resource_kind='organization_workflow' AND ${operation.sourceReceipt?.workflowCheckpoint !== undefined})) AND a.allocation_id=${operation.allocationId} AND a.state=${operation.originalState}
        AND date_trunc('milliseconds',v.idle_since)=${operation.idleSince}::timestamptz
        AND (a.state='paused' OR v.activity='idle')`;
    if (!idle) return yield* conflict("New source activity changed the final-save idle boundary.");
  });
  const begin = Effect.fn("relay.thread_vm.final_save.begin")(function* (input: {
    readonly operationId: string;
    readonly threadId: string;
    readonly allocationId: string;
    readonly actorUserId: string;
    readonly expectedGeneration: number;
    readonly reason: "idle" | "replacement";
  }) {
    yield* decodeOperationId(input.operationId);
    return yield* sql.withTransaction(
      Effect.gen(function* () {
        const [placement] = yield* sql<{
          operationId: string | null;
          generation: number;
          ownerUserId: string;
          environmentId: string;
          organizationId: string;
          legacyRuntime: boolean;
        }>`SELECT
        EXISTS(SELECT 1 FROM relay_thread_vm_allocations WHERE allocation_id=${input.allocationId} AND thread_id=relay_thread_placements.thread_id AND runtime_protocol<>'native-v1') AS "legacyRuntime",
        organization_id AS "organizationId",operation_id AS "operationId",generation,owner_user_id AS "ownerUserId",environment_id AS "environmentId"
        FROM relay_thread_placements WHERE thread_id=${input.threadId} FOR UPDATE`;
        if (placement?.legacyRuntime)
          return yield* conflict(
            "This VM belongs to an earlier runtime and requires manual migration.",
          );
        const prior = yield* get(input.operationId);
        if (prior) {
          if (
            prior.threadId !== input.threadId ||
            prior.allocationId !== input.allocationId ||
            prior.actorUserId !== input.actorUserId ||
            prior.generation !== input.expectedGeneration ||
            prior.reason !== input.reason
          )
            return yield* conflict("Final save operation identity changed.");
          return prior;
        }
        if (
          !placement ||
          placement.ownerUserId !== input.actorUserId ||
          placement.generation !== input.expectedGeneration ||
          placement.operationId !== null
        )
          return yield* conflict(
            "Only the current private owner can reserve an idle VM for final saving.",
          );
        yield* lockThreadVmPolicy(sql, placement.organizationId);
        const [candidate] = yield* sql<{
          computeRef: string;
          hostId: string;
          state: "running" | "paused";
          revision: number;
          idleSince: string;
        }>`SELECT
        a.compute_ref AS "computeRef", c.host_id AS "hostId",a.state,v.revision,
        to_char(v.idle_since AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "idleSince"
        FROM relay_thread_vm_allocations a JOIN relay_thread_vm_bindings b USING(allocation_id)
        JOIN relay_thread_vm_provisions p USING(allocation_id) JOIN relay_thread_vm_ready s USING(allocation_id)
        JOIN relay_thread_vm_activity v USING(allocation_id)
        JOIN LATERAL (SELECT host_id,state FROM relay_thread_vm_capacity WHERE a.runtime_protocol='native-v1' AND a.resource_kind='personal' AND allocation_id=a.allocation_id ORDER BY position DESC LIMIT 1) c ON true
        WHERE a.allocation_id=${input.allocationId} AND a.thread_id=${input.threadId}
          AND a.owner_user_id=${input.actorUserId} AND a.deleted_at IS NULL AND a.compute_ref IS NOT NULL
          AND b.environment_id=${placement.environmentId} AND b.generation=${placement.generation} AND b.revoked_at IS NULL
          AND p.phase='created' AND s.phase='ready' AND v.idle_since IS NOT NULL
          AND ((a.state='running' AND v.activity='idle' AND v.observed_at>=clock_timestamp()-interval '2 minutes' AND c.state='started')
            OR (a.state='paused' AND c.state='released' AND EXISTS(SELECT 1 FROM relay_thread_vm_pauses WHERE allocation_id=a.allocation_id AND phase='completed' AND generation=${input.expectedGeneration} AND native_checkpoint_operation_id IS NOT NULL AND source_frozen_at IS NOT NULL AND source_reopened_at IS NULL)))
          AND NOT EXISTS(SELECT 1 FROM relay_thread_vm_pauses WHERE allocation_id=a.allocation_id AND (phase IN ('pending','sealed') OR (source_reopened_at IS NULL AND (phase='cancelled' OR (phase='completed' AND a.state='running')))))
          AND NOT EXISTS(SELECT 1 FROM relay_thread_vm_resumes WHERE allocation_id=a.allocation_id AND phase IN ('waiting','resuming'))
          AND NOT EXISTS(SELECT 1 FROM relay_thread_vm_backups WHERE allocation_id=a.allocation_id AND (phase IN ('pending','creating','captured','verifying','cleanup') OR ((source_receipt IS NOT NULL OR (phase='failed' AND capture_started_at IS NULL)) AND source_reopened_at IS NULL
            AND NOT EXISTS(SELECT 1 FROM relay_thread_vm_pauses p WHERE p.backup_operation_id=relay_thread_vm_backups.operation_id))))
          AND NOT EXISTS(SELECT 1 FROM relay_thread_commands WHERE thread_id=a.thread_id AND receipt_json IS NULL)
          AND NOT EXISTS(SELECT 1 FROM relay_thread_execution_admissions e WHERE e.thread_id=a.thread_id AND NOT e.completed
            AND NOT (a.state='running' AND e.environment_id=${placement.environmentId} AND e.generation=${placement.generation}
              AND jsonb_exists(v.inactive_work_ids,e.work_id)))
        FOR UPDATE OF a,v`;
        if (!candidate)
          return yield* conflict(
            "The selected VM is busy, uncertain, or changing lifecycle state.",
          );
        yield* checkDeadline({ ...input, idleSince: candidate.idleSince });
        yield* sql`INSERT INTO relay_thread_vm_final_saves(operation_id,thread_id,allocation_id,actor_user_id,environment_id,generation,host_id,compute_ref,original_state,reason,activity_revision,idle_since,phase)
        VALUES(${input.operationId},${input.threadId},${input.allocationId},${input.actorUserId},${placement.environmentId},${placement.generation},${candidate.hostId},${candidate.computeRef},${candidate.state},${input.reason},${candidate.revision},${candidate.idleSince}::timestamptz,'draining')`;
        yield* sql`UPDATE relay_thread_placements SET operation_id=${input.operationId} WHERE thread_id=${input.threadId}`;
        if (candidate.state === "paused") {
          const [pause] = yield* sql<{
            nativeCheckpointOperationId: string;
          }>`SELECT native_checkpoint_operation_id AS "nativeCheckpointOperationId"
            FROM relay_thread_vm_pauses WHERE allocation_id=${input.allocationId} AND generation=${input.expectedGeneration}
              AND phase='completed' AND native_checkpoint_operation_id IS NOT NULL`;
          if (!pause) return yield* conflict("Paused source has no certified recovery point.");
          yield* sourceFrozen({
            operationId: input.operationId,
            environmentId: placement.environmentId,
            generation: placement.generation,
            nativeCheckpointOperationId: pause.nativeCheckpointOperationId,
          });
        }
        return (yield* get(input.operationId))!;
      }),
    );
  });
  /** The workflow source is already frozen and verified. Never wake it to save. */
  const beginWorkflow = Effect.fn("relay.thread_vm.final_save.begin_workflow")(function* (input: {
    operationId: string;
    threadId: string;
    allocationId: string;
    generation: number;
  }) {
    return yield* sql.withTransaction(
      Effect.gen(function* () {
        const [placement] = yield* sql<{ jobId: string; environmentId: string }>`
        SELECT workflow_job_id AS "jobId", environment_id AS "environmentId"
        FROM relay_thread_placements WHERE thread_id=${input.threadId}
          AND audience='repository' AND generation=${input.generation} AND operation_id IS NULL FOR UPDATE`;
        if (!placement) return false;
        const [source] = yield* sql<{
          sourceReceipt: ThreadVmCaptureSourceReceipt;
          hostId: string;
          idleSince: string;
          activityRevision: number;
        }>`SELECT x.source_receipt AS "sourceReceipt",c.host_id AS "hostId",
        to_char(v.idle_since AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "idleSince",
        v.revision AS "activityRevision"
        FROM relay_thread_vm_allocations a JOIN relay_thread_vm_pauses x USING(allocation_id)
        JOIN relay_thread_vm_activity v USING(allocation_id)
        JOIN relay_thread_vm_bindings b USING(allocation_id)
        JOIN relay_thread_vm_backups z ON z.operation_id=x.backup_operation_id
        JOIN LATERAL (SELECT host_id,state FROM relay_thread_vm_capacity
          WHERE allocation_id=a.allocation_id ORDER BY position DESC LIMIT 1) c ON c.state='released'
        WHERE a.allocation_id=${input.allocationId} AND a.thread_id=${input.threadId}
          AND a.resource_kind='organization_workflow' AND a.runtime_protocol='native-v1'
          AND a.state='paused' AND a.deleted_at IS NULL AND v.idle_since IS NOT NULL
          AND b.generation=${input.generation} AND b.environment_id=${placement.environmentId} AND b.revoked_at IS NULL
          AND x.generation=b.generation AND x.phase='completed' AND x.source_reopened_at IS NULL
          AND x.workflow_checkpoint->>'jobId'=${placement.jobId} AND x.source_frozen_at IS NOT NULL
          AND z.phase='verified' AND z.source_receipt=x.source_receipt AND z.native_capture_receipt IS NOT NULL
          AND NOT EXISTS(SELECT 1 FROM relay_thread_vm_resumes r
            WHERE r.allocation_id=a.allocation_id AND r.phase IN ('waiting','resuming'))
        FOR UPDATE OF a,x`;
        if (!source?.sourceReceipt.workflowCheckpoint) return false;
        const checkpoint = yield* readCurrentWorkflowCheckpoint(
          sql,
          source.sourceReceipt.workflowCheckpoint,
        );
        if (!checkpoint || checkpoint.pending) return false;
        yield* checkDeadline({ ...input, reason: "idle", idleSince: source.idleSince });
        const receipt = source.sourceReceipt;
        yield* sql`INSERT INTO relay_thread_vm_final_saves
        (operation_id,thread_id,allocation_id,actor_user_id,environment_id,generation,host_id,compute_ref,
          original_state,reason,activity_revision,idle_since,phase,source_receipt,source_sequence,
          native_checkpoint_operation_id,frozen_at)
        VALUES (${input.operationId},${input.threadId},${input.allocationId},NULL,${placement.environmentId},
          ${input.generation},${source.hostId},${receipt.computeRef},'paused','idle',${source.activityRevision},
          ${source.idleSince}::timestamptz,'frozen',${sql.json(receipt)},${receipt.sourceSequence},
          ${receipt.nativeCheckpointOperationId},clock_timestamp())`;
        yield* sql`UPDATE relay_thread_placements SET operation_id=${input.operationId} WHERE thread_id=${input.threadId}`;
        return true;
      }),
    );
  });

  /** Transfers recovery ownership after a non-waking native lookup confirms absence. */
  const reconcileMissingWorkflowSource = Effect.fn("relay.thread_vm.final_save.source_loss")(
    function* (input: MissingWorkflowVmSource) {
      return yield* sql.withTransaction(
        Effect.gen(function* () {
          const [placement] = yield* sql<{ jobId: string }>`SELECT workflow_job_id AS "jobId"
            FROM relay_thread_placements WHERE thread_id=${input.threadId} AND audience='repository'`;
          if (!placement) return false;
          const job = yield* lockWorkflowVmCheckpoint(sql, placement.jobId);
          const pending = job?.pendingControl;
          const retry =
            pending?.response.operation === "retry_action" && pending.checkpointDispatch
              ? { response: pending.response, dispatch: pending.checkpointDispatch }
              : pending?.supersededCheckpoint?.response.operation === "retry_action"
                ? pending.supersededCheckpoint
                : null;
          const publishing =
            job &&
            retry?.response.operation === "retry_action" &&
            retry.dispatch.allocationId === input.allocationId &&
            retry.dispatch.operationId === input.provisionOperationId &&
            retry.dispatch.generation === input.generation
              ? yield* readWorkflowVmPublishing(sql, job.jobId, retry.response.actionId)
              : null;
          const publishingDispatch =
            publishing?.binding.threadId === input.threadId &&
            publishing.stepId === job?.record.progress?.stepId &&
            publishing.stepGeneration === job?.record.progress?.generation;
          if (
            !job ||
            (!publishingDispatch &&
              (pending?.checkpointDispatch || pending?.supersededCheckpoint)) ||
            job.record.progress?.approvalPending ||
            job.record.progress?.resultSaving ||
            job.record.progress?.manualPause
          )
            return false;
          const [source] = yield* sql<{
            environmentId: string;
            state: "paused" | "running";
            placementOperationId: string | null;
          }>`
            SELECT t.environment_id AS "environmentId",a.state,t.operation_id AS "placementOperationId"
            FROM relay_thread_placements t
            JOIN relay_thread_vm_allocations a USING(thread_id)
            JOIN relay_thread_vm_provisions p USING(allocation_id)
            WHERE t.thread_id=${input.threadId} AND t.workflow_job_id=${job.jobId} AND t.audience='repository'
              AND t.generation=${input.generation} AND (t.operation_id IS NULL OR t.operation_id=p.operation_id)
              AND a.allocation_id=${input.allocationId} AND a.compute_ref=${input.computeRef}
              AND a.state IN ('running','paused') AND a.deleted_at IS NULL
              AND a.resource_kind='organization_workflow' AND a.runtime_protocol='native-v1'
              AND a.organization_id=t.organization_id AND p.operation_id=${input.provisionOperationId}
              AND p.generation=t.generation AND p.phase='created' AND p.workflow_snapshot IS NOT NULL
              AND p.claim_id IS NULL AND p.ingress_recovery_claim_id IS NULL
              AND (t.operation_id=p.operation_id OR EXISTS (SELECT 1 FROM relay_thread_vm_bindings b
                WHERE b.allocation_id=a.allocation_id AND b.environment_id=t.environment_id
                  AND b.generation=t.generation AND b.revoked_at IS NULL))
              AND NOT EXISTS (SELECT 1 FROM relay_thread_vm_restores r WHERE r.allocation_id=a.allocation_id
                AND (r.phase NOT IN ('completed','aborted') OR r.boot_ingress_recovery_claim_id IS NOT NULL
                  OR (r.boot_create_started_at IS NOT NULL AND
                    (r.boot_receipt IS NULL OR r.boot_receipt->>'kind' IS DISTINCT FROM 'native-restore-boot-v1'))))
              AND EXISTS(SELECT 1 FROM relay_thread_vm_capacity c WHERE c.allocation_id=a.allocation_id
                AND c.host_id=${input.hostId} AND c.compute_ref=a.compute_ref)
            FOR UPDATE OF a,p`;
          if (!source) return false;

          const [pause] = yield* sql<{
            operationId: string;
            claimId: string | null;
            nativeCheckpointOperationId: string | null;
            blocked: boolean;
          }>`SELECT operation_id AS "operationId",claim_id AS "claimId",
              native_checkpoint_operation_id AS "nativeCheckpointOperationId",
              (pause_dispatch_claim_id IS NOT NULL OR (pause_dispatched_at IS NOT NULL AND pause_acknowledged_at IS NULL)
                OR COALESCE(claim_until>clock_timestamp() AND claim_id IS DISTINCT FROM ${input.pauseClaim?.claimId ?? null},false)) AS blocked
            FROM relay_thread_vm_pauses WHERE allocation_id=${input.allocationId} AND generation=${input.generation} FOR UPDATE`;
          if (
            pause?.blocked ||
            (input.pauseClaim &&
              (pause?.operationId !== input.pauseClaim.operationId ||
                pause.claimId !== input.pauseClaim.claimId))
          )
            return false;
          const [resume] = yield* sql<{
            operationId: string;
            claimId: string | null;
            blocked: boolean;
          }>`SELECT r.operation_id AS "operationId",r.claim_id AS "claimId",
              (r.connect_claim_id IS NOT NULL OR (r.phase='resuming' AND r.claim_id IS DISTINCT FROM ${input.resumeClaim?.claimId ?? null})
                OR COALESCE(r.claim_until>clock_timestamp() AND r.claim_id IS DISTINCT FROM ${input.resumeClaim?.claimId ?? null},false)) AS blocked
            FROM relay_thread_vm_resumes r JOIN relay_thread_vm_capacity c ON c.operation_id=r.operation_id
            WHERE r.allocation_id=${input.allocationId} AND r.generation=${input.generation}
              AND c.allocation_id=r.allocation_id AND c.kind='resume' AND c.host_id=${input.hostId} FOR UPDATE OF r,c`;
          if (
            resume?.blocked ||
            (input.resumeClaim &&
              (resume?.operationId !== input.resumeClaim.operationId ||
                resume.claimId !== input.resumeClaim.claimId))
          )
            return false;
          const unresolved = yield* sql`SELECT 1 FROM relay_thread_vm_backups
            WHERE allocation_id=${input.allocationId} AND phase IN ('pending','creating','captured','verifying','cleanup')`;
          if (unresolved.length) return false;

          const [backup] = yield* sql<{
            operationId: string;
            sourceReceipt: ThreadVmCaptureSourceReceipt;
          }>`
            SELECT b.operation_id AS "operationId",b.source_receipt AS "sourceReceipt"
            FROM relay_thread_vm_backups b JOIN relay_workflow_recovery_heads h ON h.job_id=${job.jobId}
            WHERE b.allocation_id=${input.allocationId} AND b.compute_ref=${input.computeRef} AND b.generation=${input.generation}
              AND b.phase='verified' AND b.snapshot_id IS NOT NULL AND b.native_capture_receipt IS NOT NULL
              AND b.source_receipt#>>'{workflowCheckpoint,jobId}'=${job.jobId}
              AND ((b.source_receipt#>>'{workflowCheckpoint,finishedWorkspaceRevision}' IS NULL
                AND b.source_receipt#>>'{workflowCheckpoint,checkpointId}'=${job.record.progress?.checkpoint?.checkpointId ?? null}
                AND b.source_receipt#>>'{workflowCheckpoint,checkpointGeneration}'=${String(job.record.progress?.checkpoint?.generation ?? 0)}
                AND b.source_receipt#>>'{workflowCheckpoint,publicationId}'=h.publication_id
                AND b.source_receipt#>>'{workflowCheckpoint,publicationRevision}'=h.revision::text)
                OR b.source_receipt#>>'{workflowCheckpoint,finishedWorkspaceRevision}'=COALESCE(
                  (SELECT workspace_revision FROM relay_workflow_vm_follow_ups f WHERE f.job_id=${job.jobId}),0)::text)
            ORDER BY b.verified_at DESC,b.operation_id DESC LIMIT 1 FOR UPDATE OF b`;
          const receipt = backup?.sourceReceipt;
          const checkpoint = receipt?.workflowCheckpoint;
          const verified =
            source.placementOperationId === null &&
            receipt &&
            checkpoint &&
            receipt.allocationId === input.allocationId &&
            receipt.computeRef === input.computeRef &&
            receipt.generation === input.generation &&
            receipt.threadId === input.threadId &&
            receipt.environmentId === source.environmentId &&
            receipt.provisionOperationId === input.provisionOperationId &&
            (yield* readCurrentWorkflowCheckpoint(sql, checkpoint, true));
          const point =
            verified && receipt.nativeCheckpointOperationId
              ? yield* natives.get(receipt.nativeCheckpointOperationId)
              : null;
          const save =
            backup && verified && (!receipt.nativeCheckpointOperationId || point?.recoveryHistory)
              ? {
                  backupOperationId: backup.operationId,
                  receipt,
                  operationId: NodeCrypto.randomUUID(),
                }
              : null;
          if (save) {
            if (point)
              yield* natives.pinCompleteForOperation({
                threadId: input.threadId,
                operationId: save.operationId,
                checkpointOperationId: point.operationId,
                expected: point,
              });
            yield* backups.pin({
              threadId: input.threadId,
              backupOperationId: save.backupOperationId,
              operationId: `saved-${save.operationId}`,
            });
          }

          if (pause) {
            yield* sql`UPDATE relay_thread_vm_pauses SET phase='cancelled',claim_id=NULL,claim_until=NULL
              WHERE operation_id=${pause.operationId} AND phase IN ('pending','sealed','completed')`;
            if (pause.nativeCheckpointOperationId)
              yield* natives.releaseOperation({
                threadId: input.threadId,
                operationId: pause.operationId,
              });
          }
          if (resume)
            yield* sql`DELETE FROM relay_thread_vm_resumes WHERE operation_id=${resume.operationId}`;
          yield* sql`UPDATE relay_workflow_vm_follow_ups SET operation_id=NULL,requested_at=NULL,
            open_until=NULL,reclaim_operation_id=NULL,reclaim_fallback=false WHERE job_id=${job.jobId}
              AND (allocation_id=${input.allocationId} OR reclaim_operation_id=${pause?.operationId ?? null})`;
          const allocations = makeThreadVmAllocationStore(sql);
          yield* allocations.requestDeletion(input.allocationId, "organization_workflow");
          if (!save) {
            yield* allocations.confirmDeleted({ ...input, resourceKind: "organization_workflow" });
            yield* sql`UPDATE relay_thread_vm_allocations SET deletion_stop_receipt=${sql.json({
              kind: "native-workflow-source-lost",
              allocationId: input.allocationId,
              computeRef: input.computeRef,
              sourceOperationId: input.provisionOperationId,
              generation: input.generation,
              jobId: job.jobId,
              checkpointId: job.record.progress?.checkpoint?.checkpointId ?? null,
              checkpointGeneration: job.record.progress?.checkpoint?.generation ?? 0,
              confirmedAbsent: true,
            })} WHERE allocation_id=${input.allocationId}`;
            yield* retireWorkflowSource(input.allocationId, input.generation);
            return true;
          }

          yield* sql`INSERT INTO relay_thread_vm_final_saves
            (operation_id,thread_id,allocation_id,actor_user_id,environment_id,generation,host_id,compute_ref,
              original_state,reason,activity_revision,idle_since,phase,source_receipt,source_sequence,
              native_checkpoint_operation_id,frozen_at,backup_operation_id)
            VALUES (${save.operationId},${input.threadId},${input.allocationId},NULL,${source.environmentId},${input.generation},
              ${input.hostId},${input.computeRef},${source.state},'source_loss',0,NULL,'deleting',${sql.json(save.receipt)},
              ${save.receipt.sourceSequence},${save.receipt.nativeCheckpointOperationId},clock_timestamp(),${save.backupOperationId})`;
          if (save.receipt.workflowCheckpoint?.finishedWorkspaceRevision !== undefined)
            yield* makeThreadVmSavedDiskStore(sql).supersedeTerminalSave(input.threadId, job.jobId);
          yield* sql`INSERT INTO relay_thread_vm_saved_disks(operation_id,thread_id,backup_operation_id,generation,host_id,phase)
            VALUES(${save.operationId},${input.threadId},${save.backupOperationId},${input.generation},${input.hostId},'available')`;
          yield* sql`UPDATE relay_thread_placements SET operation_id=${save.operationId} WHERE thread_id=${input.threadId}`;
          return true;
        }),
      );
    },
  );

  const retireWorkflowSource = Effect.fnUntraced(function* (
    allocationId: string,
    generation: number,
  ) {
    yield* sql`UPDATE relay_environment_credentials SET revoked_at=COALESCE(revoked_at,
        to_char(clock_timestamp() AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))
      WHERE credential_id IN (SELECT credential_id FROM relay_thread_vm_bindings
        WHERE allocation_id=${allocationId} AND generation=${generation})`;
    yield* sql`UPDATE relay_thread_vm_bindings SET revoked_at=COALESCE(revoked_at,clock_timestamp())
      WHERE allocation_id=${allocationId} AND generation=${generation}`;
    // The retained response will reuse its operation ID for cold creation.
    yield* sql`DELETE FROM relay_thread_vm_capacity WHERE allocation_id=${allocationId} AND kind='resume' AND state='released'`;
  });

  /** A response that wins before the native DELETE keeps the same paused VM. */
  const abandonUnissuedWorkflowSave = Effect.fnUntraced(function* (operationId: string) {
    return yield* sql.withTransaction(
      Effect.gen(function* () {
        const row = yield* lock(operationId);
        if (
          !row.sourceReceipt?.workflowCheckpoint ||
          row.reason === "source_loss" ||
          row.physicalDeleteStartedAt ||
          !["frozen", "saving", "deleting"].includes(row.phase)
        )
          return false;
        if (row.phase === "deleting" && row.backupOperationId) {
          yield* sql`DELETE FROM relay_thread_vm_saved_disks WHERE operation_id=${operationId} AND phase='available'`;
          yield* backups.releasePin({
            operationId: `saved-${operationId}`,
            backupOperationId: row.backupOperationId,
          });
          yield* sql`UPDATE relay_thread_vm_allocations SET state='paused'
          WHERE allocation_id=${row.allocationId} AND state='deleting' AND deleted_at IS NULL`;
        }
        if (row.phase === "deleting" && row.nativeCheckpointOperationId)
          yield* natives.releaseOperation(row);
        yield* sql`UPDATE relay_thread_vm_final_saves SET phase='aborted',claim_id=NULL,claim_until=NULL
        WHERE operation_id=${operationId}`;
        yield* sql`UPDATE relay_thread_placements SET operation_id=NULL
        WHERE thread_id=${row.threadId} AND operation_id=${operationId}`;
        return true;
      }),
    );
  });

  const sourceFrozen = Effect.fn("relay.thread_vm.final_save.source_frozen")(function* (input: {
    readonly operationId: string;
    readonly environmentId: string;
    readonly generation: number;
    readonly nativeCheckpointOperationId: string;
    readonly bootId?: string;
    readonly sealEpoch?: number;
  }) {
    return yield* sql.withTransaction(
      Effect.gen(function* () {
        const operation = yield* lock(input.operationId);
        if (
          operation.environmentId !== input.environmentId ||
          operation.generation !== input.generation
        )
          return yield* conflict("Freeze acknowledgement belongs to a different source.");
        if (operation.phase !== "draining") {
          if (
            ["frozen", "saving", "deleting", "completed"].includes(operation.phase) &&
            operation.nativeCheckpointOperationId === input.nativeCheckpointOperationId
          )
            return operation;
          return yield* conflict("Final save no longer accepts a source acknowledgement.");
        }
        yield* requireStillIdle(operation);
        const [pause] =
          operation.originalState === "paused"
            ? yield* sql<{
                operationId: string;
                sourceSequence: number;
                sourceReceipt: ThreadVmCaptureSourceReceipt | null;
                backupOperationId: string | null;
              }>`
          SELECT x.operation_id AS "operationId",x.source_sequence AS "sourceSequence",x.source_receipt AS "sourceReceipt",x.backup_operation_id AS "backupOperationId" FROM relay_thread_vm_pauses x
          JOIN relay_thread_native_checkpoint_operations n ON n.operation_id=x.operation_id
          WHERE x.allocation_id=${operation.allocationId} AND x.generation=${operation.generation} AND x.phase='completed'
            AND x.native_checkpoint_operation_id=${input.nativeCheckpointOperationId} AND x.source_frozen_at IS NOT NULL AND x.source_reopened_at IS NULL
            AND n.phase='active' AND n.checkpoint_operation_id=x.native_checkpoint_operation_id FOR UPDATE OF x`
            : [];
        if (operation.originalState === "paused" && !pause)
          return yield* conflict("Paused source recovery is not certified.");
        const point = yield* natives.get(input.nativeCheckpointOperationId);
        if (
          !point ||
          !point.recoveryHistory ||
          point.threadId !== operation.threadId ||
          point.sourceEnvironmentId !== operation.environmentId ||
          point.generation !== operation.generation ||
          point.captureOperationId !== (pause?.operationId ?? operation.operationId) ||
          (pause && point.sourceSequence !== pause.sourceSequence)
        )
          return yield* conflict(
            "Final saving requires the exact independently retained frozen conversation and chat checkpoint.",
          );
        const [mirrored] =
          yield* sql`SELECT 1 FROM relay_thread_history_watermarks WHERE thread_id=${operation.threadId} AND environment_id=${operation.environmentId} AND generation=${operation.generation} AND source_sequence>=${point.sourceSequence}`;
        const later =
          yield* sql`SELECT 1 FROM relay_thread_history WHERE thread_id=${operation.threadId} AND environment_id=${operation.environmentId} AND source_sequence>${point.sourceSequence}`;
        const unfinished =
          yield* sql`SELECT 1 FROM relay_thread_execution_admissions WHERE thread_id=${operation.threadId} AND NOT completed`;
        if (!mirrored || later.length || unfinished.length)
          return yield* conflict("Final source history or execution has not settled.");
        const [provision] = yield* sql<{ operationId: string }>`SELECT operation_id AS "operationId"
          FROM relay_thread_vm_provisions WHERE allocation_id=${operation.allocationId} AND phase='created'`;
        const sourceReceipt =
          pause?.sourceReceipt ??
          (yield* decodeSource({
            allocationId: operation.allocationId,
            computeRef: operation.computeRef,
            threadId: operation.threadId,
            generation: operation.generation,
            environmentId: operation.environmentId,
            provisionOperationId: provision?.operationId,
            captureOperationId: operation.operationId,
            bootId: input.bootId,
            sealEpoch: input.sealEpoch,
            sourceSequence: point.sourceSequence,
            nativeCheckpointOperationId: point.operationId,
          }).pipe(Effect.mapError(() => conflict("The exact native source seal is required."))));
        if (pause && (!pause.sourceReceipt || !pause.backupOperationId))
          return yield* conflict("Paused source has no completed native backup.");
        yield* natives.pinCompleteForOperation({
          threadId: operation.threadId,
          operationId: operation.operationId,
          checkpointOperationId: point.operationId,
          expected: point,
        });
        yield* sql`UPDATE relay_thread_vm_final_saves SET phase='frozen',source_receipt=${sql.json(sourceReceipt)},source_sequence=${point.sourceSequence},native_checkpoint_operation_id=${point.operationId},frozen_at=clock_timestamp() WHERE operation_id=${operation.operationId}`;
        return (yield* get(operation.operationId))!;
      }),
    );
  });
  const reserveBackup = Effect.fn("relay.thread_vm.final_save.reserve_backup")(function* (
    operationId: string,
  ) {
    return yield* sql.withTransaction(
      Effect.gen(function* () {
        const operation = yield* lock(operationId);
        if (
          ["saving", "deleting", "completed"].includes(operation.phase) &&
          operation.backupOperationId
        )
          return operation;
        if (operation.phase !== "frozen")
          return yield* conflict("A final disk capture requires its frozen recovery certificate.");
        if (!operation.sourceReceipt) return yield* conflict("The native source seal is missing.");
        let backupOperationId: string;
        if (operation.originalState === "paused") {
          const [pause] = yield* sql<{
            backupOperationId: string;
          }>`SELECT p.backup_operation_id AS "backupOperationId"
            FROM relay_thread_vm_pauses p JOIN relay_thread_vm_backups b ON b.operation_id=p.backup_operation_id
            WHERE p.allocation_id=${operation.allocationId} AND p.generation=${operation.generation}
              AND p.phase='completed' AND p.source_receipt=${sql.json(operation.sourceReceipt)}
              AND b.phase='verified' AND b.native_capture_receipt IS NOT NULL`;
          if (!pause) return yield* conflict("Paused source has no completed native backup.");
          backupOperationId = pause.backupOperationId;
        } else {
          if (!operation.sourceReceipt.nativeCheckpointOperationId)
            return yield* conflict("The native source conversation is missing.");
          backupOperationId = yield* (yield* Crypto.Crypto).randomUUIDv4;
          yield* natives.pinCompleteForOperation({
            threadId: operation.threadId,
            operationId: backupOperationId,
            checkpointOperationId: operation.sourceReceipt.nativeCheckpointOperationId,
            expected: (yield* natives.get(operation.sourceReceipt.nativeCheckpointOperationId))!,
          });
          yield* sql`INSERT INTO relay_thread_vm_backups(operation_id,allocation_id,generation,compute_ref,snapshot_name,phase,source_receipt)
            VALUES(${backupOperationId},${operation.allocationId},${operation.generation},${operation.computeRef},${`launchpad-final-${backupOperationId}`},'pending',${sql.json(operation.sourceReceipt)})`;
        }
        yield* sql`UPDATE relay_thread_vm_final_saves SET phase='saving',backup_operation_id=${backupOperationId} WHERE operation_id=${operationId}`;
        return (yield* get(operationId))!;
      }),
    );
  });
  const recordSaved = Effect.fn("relay.thread_vm.final_save.record_saved")(function* (
    operationId: string,
  ) {
    return yield* sql.withTransaction(
      Effect.gen(function* () {
        const operation = yield* lock(operationId);
        if (operation.phase === "deleting" || operation.phase === "completed") return operation;
        if (
          operation.phase !== "saving" ||
          !operation.backupOperationId ||
          (!operation.nativeCheckpointOperationId && !operation.sourceReceipt?.workflowCheckpoint)
        )
          return yield* conflict("The final disk capture is incomplete.");
        yield* checkDeadline(operation);
        yield* requireStillIdle(operation);
        const workflow = operation.sourceReceipt?.workflowCheckpoint;
        if (workflow) {
          const current = yield* readCurrentWorkflowCheckpoint(sql, workflow);
          if (!current || current.pending)
            return yield* conflict("The workflow checkpoint is no longer idle.");
        }
        const point = operation.nativeCheckpointOperationId
          ? yield* natives.get(operation.nativeCheckpointOperationId)
          : null;
        if (operation.nativeCheckpointOperationId && !point?.recoveryHistory)
          return yield* conflict(
            "The independent conversation and history checkpoint is unavailable.",
          );
        if (point)
          yield* natives.pinCompleteForOperation({
            threadId: operation.threadId,
            operationId,
            checkpointOperationId: point.operationId,
            expected: point,
          });
        const [verified] = yield* sql<{
          receipt: unknown;
        }>`SELECT x.native_capture_receipt AS receipt
          FROM relay_thread_vm_backups x WHERE x.operation_id=${operation.backupOperationId} AND x.phase='verified'
            AND x.source_receipt=${sql.json(operation.sourceReceipt)} AND x.native_capture_receipt IS NOT NULL
            AND x.allocation_id=${operation.allocationId} AND x.generation=${operation.generation}
            AND x.compute_ref=${operation.computeRef} FOR UPDATE OF x`;
        if (!verified)
          return yield* conflict("A completed native snapshot is required before deletion.");
        const receipt = yield* decodeCapture(verified.receipt).pipe(
          Effect.mapError(() => conflict("The native snapshot receipt is invalid.")),
        );
        if (
          receipt.operationId !== operation.backupOperationId ||
          receipt.allocationId !== operation.allocationId ||
          receipt.computeRef !== operation.computeRef ||
          receipt.threadId !== operation.threadId ||
          receipt.generation !== operation.generation ||
          receipt.source.nativeCheckpointOperationId !== (point?.operationId ?? null) ||
          receipt.source.captureOperationId !== operation.sourceReceipt?.captureOperationId
        )
          return yield* conflict("The native snapshot belongs to another frozen source.");
        yield* backups.pin({
          threadId: operation.threadId,
          backupOperationId: operation.backupOperationId,
          operationId: `saved-${operationId}`,
        });
        if (workflow?.finishedWorkspaceRevision !== undefined)
          yield* makeThreadVmSavedDiskStore(sql).supersedeTerminalSave(
            operation.threadId,
            workflow.jobId,
          );
        yield* sql`INSERT INTO relay_thread_vm_saved_disks(operation_id,thread_id,backup_operation_id,generation,host_id,phase)
        VALUES(${operationId},${operation.threadId},${operation.backupOperationId},${operation.generation},${operation.hostId},'available')`;
        yield* makeThreadVmAllocationStore(sql).requestDeletion(
          operation.allocationId,
          workflow ? "organization_workflow" : "personal",
        );
        yield* sql`UPDATE relay_thread_vm_final_saves SET phase='deleting' WHERE operation_id=${operationId}`;
        return (yield* get(operationId))!;
      }),
    );
  });
  const claimPhase = Effect.fn("relay.thread_vm.final_save.claim")(function* (
    hostId: string,
    step: "save" | "delete" | "abort",
  ) {
    return yield* sql.withTransaction(
      Effect.gen(function* () {
        const [candidate] = yield* sql<{
          operationId: string;
        }>`SELECT f.operation_id AS "operationId" FROM relay_thread_vm_final_saves f
        JOIN relay_thread_placements t USING(thread_id) WHERE
          (t.audience='private' OR (t.audience='repository' AND
            f.source_receipt#>>'{workflowCheckpoint,jobId}'=t.workflow_job_id AND ${step}!='abort'))
          AND f.host_id=${hostId} AND (( ${step}='delete' AND f.phase='deleting') OR (${step}='save' AND f.phase IN ('frozen','saving')) OR (${step}='abort' AND f.phase='aborting'))
          AND t.operation_id=f.operation_id AND f.retry_at<=clock_timestamp()
          AND (${step}!='abort' OR NOT EXISTS(SELECT 1 FROM relay_thread_vm_backups x WHERE x.operation_id=f.backup_operation_id AND x.claim_until>clock_timestamp()))
          AND (f.claim_until IS NULL OR f.claim_until<=clock_timestamp())
        ORDER BY f.retry_at,f.created_at,f.operation_id LIMIT 1 FOR UPDATE OF t SKIP LOCKED`;
        if (!candidate) return null;
        const operation = yield* lock(candidate.operationId),
          claimId = yield* (yield* Crypto.Crypto).randomUUIDv4;
        if (step === "abort" && operation.backupOperationId) {
          const [backup] =
            yield* sql`SELECT 1 FROM relay_thread_vm_backups WHERE operation_id=${operation.backupOperationId} AND (claim_until IS NULL OR claim_until<=clock_timestamp()) FOR UPDATE`;
          if (!backup) return null;
          yield* sql`UPDATE relay_thread_vm_backups SET claim_id=${claimId},claim_until=clock_timestamp()+interval '3 minutes' WHERE operation_id=${operation.backupOperationId}`;
        }
        const rows =
          yield* sql`UPDATE relay_thread_vm_final_saves SET claim_id=${claimId},claim_until=clock_timestamp()+interval '3 minutes'
        WHERE operation_id=${operation.operationId} AND phase=${operation.phase} AND retry_at<=clock_timestamp()
          AND (claim_until IS NULL OR claim_until<=clock_timestamp()) RETURNING operation_id`;
        return rows.length ? { ...operation, claimId } : null;
      }),
    );
  });
  const claimDeletion = (hostId: string) => claimPhase(hostId, "delete");
  const claimSave = (hostId: string) => claimPhase(hostId, "save");
  const claimAbort = (hostId: string) => claimPhase(hostId, "abort");
  const deferSave = Effect.fn("relay.thread_vm.final_save.defer_save")(function* (
    input: { operationId: string; claimId: string },
    errorCode: string | null,
  ) {
    yield* sql`UPDATE relay_thread_vm_final_saves SET claim_id=NULL,claim_until=NULL,
      retry_at=CASE WHEN phase='deleting' THEN clock_timestamp() ELSE clock_timestamp()+interval '1 minute' END,error_code=${errorCode}
      WHERE operation_id=${input.operationId} AND claim_id=${input.claimId} AND phase IN ('frozen','saving','deleting')`;
  });
  const requireClaim = Effect.fnUntraced(function* (input: {
    operationId: string;
    claimId: string;
  }) {
    const [claimed] =
      yield* sql`SELECT 1 FROM relay_thread_vm_final_saves WHERE operation_id=${input.operationId}
      AND claim_id=${input.claimId} AND claim_until>clock_timestamp() AND phase='deleting'`;
    if (!claimed)
      return yield* conflict("The final deletion worker claim expired or was replaced.");
  });
  const deferDeletion = Effect.fn("relay.thread_vm.final_save.defer_deletion")(function* (
    input: { operationId: string; claimId: string },
    errorCode: string,
  ) {
    yield* sql`UPDATE relay_thread_vm_final_saves SET claim_id=NULL,claim_until=NULL,retry_at=clock_timestamp()+interval '1 minute',error_code=${errorCode}
      WHERE operation_id=${input.operationId} AND claim_id=${input.claimId} AND phase='deleting'`;
  });
  const authorizeDeletion = Effect.fn("relay.thread_vm.final_save.authorize_deletion")(
    function* (input: { operationId: string; claimId: string }) {
      const operationId = input.operationId;
      return yield* sql.withTransaction(
        Effect.gen(function* () {
          const operation = yield* lock(operationId);
          yield* requireClaim(input);
          if (!operation.physicalDeleteStartedAt) yield* checkDeadline(operation);
          if (
            operation.phase !== "deleting" ||
            (!operation.nativeCheckpointOperationId &&
              !operation.sourceReceipt?.workflowCheckpoint) ||
            !operation.backupOperationId
          )
            return yield* conflict("Final save has not authorized physical deletion.");
          const workflow = operation.sourceReceipt?.workflowCheckpoint;
          if (workflow && !operation.physicalDeleteStartedAt) {
            const missingSource = operation.reason === "source_loss";
            const current = yield* readCurrentWorkflowCheckpoint(sql, workflow, missingSource);
            if (!current || (!missingSource && current.pending))
              return yield* conflict("The workflow checkpoint is no longer idle.");
          }
          const point = operation.nativeCheckpointOperationId
            ? yield* natives.get(operation.nativeCheckpointOperationId)
            : null;
          if (operation.nativeCheckpointOperationId && !point)
            return yield* conflict("The independent conversation checkpoint is unavailable.");
          if (point)
            yield* natives.pinCompleteForOperation({
              threadId: operation.threadId,
              operationId,
              checkpointOperationId: point.operationId,
              expected: point,
            });
          const [saved] = yield* sql`SELECT 1 FROM relay_thread_vm_saved_disks s
        JOIN relay_thread_vm_backups b ON b.operation_id=s.backup_operation_id
        JOIN relay_thread_vm_backup_pins p ON p.backup_operation_id=b.operation_id
        WHERE s.operation_id=${operationId} AND s.thread_id=${operation.threadId} AND s.generation=${operation.generation}
          AND s.host_id=${operation.hostId} AND s.phase='available' AND b.operation_id=${operation.backupOperationId}
          AND b.phase='verified' AND b.native_capture_receipt IS NOT NULL AND p.operation_id=${`saved-${operationId}`}`;
          if (!saved) return yield* conflict("The final disk recovery pin is missing.");
          return operation;
        }),
      );
    },
  );
  // Policy can still win up to this durable boundary. After an uncertain stop
  // request, reconcile it even if the threshold changes; quota must not leak.
  const beginDeletion = Effect.fn("relay.thread_vm.final_save.begin_deletion")(function* (input: {
    operationId: string;
    claimId: string;
  }) {
    return yield* sql.withTransaction(
      Effect.gen(function* () {
        const operation = yield* authorizeDeletion(input);
        yield* sql`UPDATE relay_thread_vm_final_saves SET physical_delete_started_at=COALESCE(physical_delete_started_at,clock_timestamp()) WHERE operation_id=${operation.operationId}`;
        return (yield* get(operation.operationId))!;
      }),
    );
  });
  /** Invoke only after the exact known-ID native delete acknowledgement and non-waking absence inspection. */
  const confirmDeleted = Effect.fn("relay.thread_vm.final_save.confirm_deleted")(function* (input: {
    operationId: string;
    claimId: string;
  }) {
    const operationId = input.operationId;
    return yield* sql.withTransaction(
      Effect.gen(function* () {
        const operation = yield* lock(operationId);
        if (operation.phase === "completed") return operation;
        yield* authorizeDeletion(input);
        if (!operation.physicalDeleteStartedAt)
          return yield* conflict("Physical deletion has not begun.");
        const [saved] =
          yield* sql`SELECT 1 FROM relay_thread_vm_saved_disks s JOIN relay_thread_vm_backup_pins p ON p.backup_operation_id=s.backup_operation_id
        WHERE s.operation_id=${operationId} AND s.phase='available' AND p.operation_id=${`saved-${operationId}`}`;
        if (!saved) return yield* conflict("The final disk recovery pin is missing.");
        yield* makeThreadVmAllocationStore(sql).confirmDeleted({
          allocationId: operation.allocationId,
          computeRef: operation.computeRef,
          resourceKind: operation.sourceReceipt?.workflowCheckpoint
            ? "organization_workflow"
            : "personal",
        });
        if (operation.reason === "source_loss") {
          yield* retireWorkflowSource(operation.allocationId, operation.generation);
        } else {
          yield* sql`UPDATE relay_environment_credentials SET revoked_at=COALESCE(revoked_at,to_char(clock_timestamp() AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')) WHERE credential_id IN(SELECT credential_id FROM relay_thread_vm_bindings WHERE allocation_id=${operation.allocationId})`;
          yield* sql`UPDATE relay_thread_vm_bindings SET revoked_at=COALESCE(revoked_at,clock_timestamp()) WHERE allocation_id=${operation.allocationId}`;
        }
        // Start retention once, at confirmed compute absence, never on a read or retry.
        yield* sql`UPDATE relay_thread_vm_saved_disks SET saved_at=clock_timestamp() WHERE operation_id=${operationId}`;
        yield* sql`UPDATE relay_thread_vm_final_saves SET phase='completed',completed_at=clock_timestamp(),claim_id=NULL,claim_until=NULL,error_code=NULL WHERE operation_id=${operationId}`;
        yield* sql`UPDATE relay_thread_vm_replacements SET checked_at=NULL WHERE final_save_operation_id=${operationId} AND phase='waiting'`;
        yield* sql`UPDATE relay_thread_placements SET operation_id=NULL WHERE thread_id=${operation.threadId}`;
        if (operation.nativeCheckpointOperationId)
          yield* natives.releaseOperation({ threadId: operation.threadId, operationId });
        if (operation.reason !== "source_loss" && operation.originalState === "paused") {
          const [pause] = yield* sql<{ operationId: string }>`SELECT operation_id AS "operationId"
            FROM relay_thread_vm_pauses WHERE allocation_id=${operation.allocationId} AND generation=${operation.generation}
              AND native_checkpoint_operation_id IS NOT DISTINCT FROM ${operation.nativeCheckpointOperationId} AND phase='completed'`;
          if (!pause)
            return yield* conflict("The deleted paused source lost its recovery identity.");
          if (operation.nativeCheckpointOperationId)
            yield* natives.releaseOperation({
              threadId: operation.threadId,
              operationId: pause.operationId,
            });
        }
        return (yield* get(operationId))!;
      }),
    );
  });
  const requestAbort = Effect.fn("relay.thread_vm.final_save.request_abort")(function* (
    operationId: string,
  ) {
    return yield* sql.withTransaction(
      Effect.gen(function* () {
        const operation = yield* lock(operationId);
        if (operation.phase === "aborted" || operation.phase === "aborting") return operation;
        if (operation.phase === "deleting" || operation.phase === "completed")
          return yield* conflict("The saved-only transition already won; deletion must reconcile.");
        yield* sql`UPDATE relay_thread_vm_final_saves SET phase='aborting',claim_id=NULL,claim_until=NULL,retry_at=clock_timestamp(),error_code=NULL WHERE operation_id=${operationId}`;
        return (yield* get(operationId))!;
      }),
    );
  });
  const abortOverdueDrain = Effect.fn("relay.thread_vm.final_save.abort_overdue_drain")(function* (
    hostId: string,
  ) {
    return yield* sql.withTransaction(
      Effect.gen(function* () {
        const [overdue] = yield* sql<{ operationId: string; allocationId: string }>`
        SELECT f.operation_id AS "operationId",f.allocation_id AS "allocationId"
        FROM relay_thread_vm_final_saves f JOIN relay_thread_placements t ON t.thread_id=f.thread_id AND t.operation_id=f.operation_id
        WHERE f.host_id=${hostId} AND f.phase='draining' AND f.created_at<=clock_timestamp()-interval '30 minutes'
        ORDER BY f.created_at,f.operation_id LIMIT 1 FOR UPDATE OF t,f SKIP LOCKED`;
        if (!overdue) return false;
        yield* sql`SELECT allocation_id FROM relay_thread_vm_allocations WHERE allocation_id=${overdue.allocationId} FOR UPDATE`;
        yield* sql`UPDATE relay_thread_vm_activity
        SET revision=revision+1,activity='unknown',observed_at=NULL,idle_since=NULL
        WHERE allocation_id=${overdue.allocationId}`;
        yield* sql`UPDATE relay_thread_vm_final_saves SET phase='aborted',completed_at=clock_timestamp(),
          claim_id=NULL,claim_until=NULL,error_code='source_drain_timeout'
        WHERE operation_id=${overdue.operationId} AND phase='draining'`;
        return true;
      }),
    );
  });
  const cancelBeforeFreeze = Effect.fn("relay.thread_vm.final_save.cancel_before_freeze")(
    function* (input: {
      readonly threadId: string;
      readonly environmentId: string;
      readonly generation: number;
      readonly operationId: string;
    }) {
      return yield* sql.withTransaction(
        Effect.gen(function* () {
          const operation = yield* lock(input.operationId);
          if (
            operation.threadId !== input.threadId ||
            operation.environmentId !== input.environmentId ||
            operation.generation !== input.generation ||
            operation.nativeCheckpointOperationId !== null ||
            !["draining", "aborting", "aborted"].includes(operation.phase)
          )
            return yield* conflict("Certified final saving cannot be cancelled by its source.");
          if (operation.phase !== "aborted")
            yield* sql`UPDATE relay_thread_vm_activity
        SET revision=revision+1,activity='unknown',observed_at=NULL,idle_since=NULL
        WHERE allocation_id=${operation.allocationId}`;
          return yield* requestAbort(input.operationId);
        }),
      );
    },
  );
  const abortCandidate = Effect.fn("relay.thread_vm.final_save.abort_candidate")(function* (input: {
    operationId: string;
    claimId: string;
  }) {
    return yield* sql.withTransaction(
      Effect.gen(function* () {
        const operation = yield* lock(input.operationId);
        const [claim] =
          yield* sql`SELECT 1 FROM relay_thread_vm_final_saves WHERE operation_id=${input.operationId} AND phase='aborting' AND claim_id=${input.claimId} AND claim_until>clock_timestamp()`;
        if (!claim) return yield* conflict("Final save cancellation claim expired or changed.");
        if (!operation.backupOperationId || operation.originalState === "paused")
          return { operation, backup: null };
        const [backup] = yield* sql<{
          operationId: string;
          phase: string;
          snapshotId: string | null;
          snapshotName: string;
          sourceBuildId: string | null;
        }>`SELECT operation_id AS "operationId",phase,snapshot_id AS "snapshotId",snapshot_name AS "snapshotName",source_build_id AS "sourceBuildId" FROM relay_thread_vm_backups WHERE operation_id=${operation.backupOperationId} AND allocation_id=${operation.allocationId} AND generation=${operation.generation} AND compute_ref=${operation.computeRef} AND claim_id=${input.claimId} AND claim_until>clock_timestamp() FOR UPDATE`;
        if (!backup)
          return yield* conflict("Final capture identity or cancellation claim changed.");
        const pins =
          yield* sql`SELECT 1 FROM relay_thread_vm_backup_pins WHERE backup_operation_id=${backup.operationId}`;
        if (pins.length)
          return yield* conflict("The final capture is still pinned by a recovery operation.");
        return { operation, backup };
      }),
    );
  });
  const adoptAbortCapture = Effect.fn("relay.thread_vm.final_save.adopt_abort_capture")(function* (
    input: { operationId: string; claimId: string },
    snapshotId: string,
  ) {
    return yield* sql.withTransaction(
      Effect.gen(function* () {
        const { backup } = yield* abortCandidate(input);
        if (!backup || backup.phase !== "creating" || backup.snapshotId || !snapshotId)
          return yield* conflict("Cancellation cannot adopt a different capture.");
        // A positive native alias lookup settles the single write-ahead capture.
        yield* sql`UPDATE relay_thread_vm_backups SET snapshot_id=${snapshotId},phase='captured' WHERE operation_id=${backup.operationId}`;
        return yield* abortCandidate(input);
      }),
    );
  });
  const retireAbortCapture = Effect.fn("relay.thread_vm.final_save.retire_abort_capture")(
    function* (input: { operationId: string; claimId: string }) {
      return yield* sql.withTransaction(
        Effect.gen(function* () {
          const current = yield* abortCandidate(input),
            backup = current.backup;
          if (!backup) return current;
          if (
            backup.phase === "pending" ||
            (backup.phase === "failed" &&
              backup.snapshotId === null &&
              backup.sourceBuildId === null)
          ) {
            // Pending has no external capture; an explicitly rejected paused
            // capture has no snapshot or prepared source from which to boot a probe.
            yield* sql`UPDATE relay_thread_vm_backups SET phase='retired' WHERE operation_id=${backup.operationId}`;
          } else if (backup.phase !== "retired") {
            if (
              !backup.snapshotId ||
              (!["captured", "verified", "retiring"].includes(backup.phase) &&
                !(backup.phase === "failed" && backup.sourceBuildId))
            )
              return yield* conflict("An uncertain snapshot capture has not been reconciled.");
            yield* sql`UPDATE relay_thread_vm_backups SET phase='retiring' WHERE operation_id=${backup.operationId}`;
          }
          return yield* abortCandidate(input);
        }),
      );
    },
  );
  const completeAbortCapture = Effect.fn("relay.thread_vm.final_save.complete_abort_capture")(
    function* (input: { operationId: string; claimId: string }) {
      return yield* sql.withTransaction(
        Effect.gen(function* () {
          const { backup } = yield* abortCandidate(input);
          if (backup && backup.phase !== "retired") {
            if (backup.phase !== "retiring" || !backup.snapshotId)
              return yield* conflict("Final capture retirement is incomplete.");
          }
          if (backup) {
            yield* sql`UPDATE relay_thread_vm_backups SET phase='retired',claim_id=NULL,claim_until=NULL WHERE operation_id=${backup.operationId}`;
            if (
              (yield* sql`SELECT 1 FROM relay_thread_native_checkpoint_operations WHERE operation_id=${backup.operationId}`)
                .length
            )
              yield* natives.releaseOperation({
                threadId: (yield* get(input.operationId))!.threadId,
                operationId: backup.operationId,
              });
          }
          return yield* confirmAborted(input.operationId);
        }),
      );
    },
  );
  const deferAbort = Effect.fn("relay.thread_vm.final_save.defer_abort")(function* (
    input: { operationId: string; claimId: string },
    errorCode: string,
  ) {
    return yield* sql.withTransaction(
      Effect.gen(function* () {
        const [row] = yield* sql<{
          backupOperationId: string | null;
        }>`UPDATE relay_thread_vm_final_saves SET claim_id=NULL,claim_until=NULL,retry_at=clock_timestamp()+interval '1 minute',error_code=${errorCode} WHERE operation_id=${input.operationId} AND phase='aborting' AND claim_id=${input.claimId} RETURNING backup_operation_id AS "backupOperationId"`;
        if (row?.backupOperationId)
          yield* sql`UPDATE relay_thread_vm_backups SET claim_id=NULL,claim_until=NULL WHERE operation_id=${row.backupOperationId} AND claim_id=${input.claimId}`;
      }),
    );
  });
  /** Capture cleanup permits the guest to reopen; running sources keep their placement hold until acknowledgement. */
  const confirmAborted = Effect.fn("relay.thread_vm.final_save.confirm_aborted")(function* (
    operationId: string,
  ) {
    return yield* sql.withTransaction(
      Effect.gen(function* () {
        const operation = yield* lock(operationId);
        if (operation.phase === "aborted") return operation;
        if (operation.phase !== "aborting") return yield* conflict("Final save is not aborting.");
        if (operation.backupOperationId) {
          const [backup] = yield* sql<{
            phase: string;
            snapshotId: string | null;
          }>`SELECT phase,snapshot_id AS "snapshotId" FROM relay_thread_vm_backups WHERE operation_id=${operation.backupOperationId} FOR UPDATE`;
          if (!backup || (backup.phase !== "verified" && backup.phase !== "retired"))
            return yield* conflict(
              "The final capture or cold probe still needs cleanup before releasing the source.",
            );
        }
        if (operation.nativeCheckpointOperationId)
          yield* natives.releaseOperation({ threadId: operation.threadId, operationId });
        yield* sql`UPDATE relay_thread_vm_final_saves SET phase='aborted',completed_at=clock_timestamp(),claim_id=NULL,claim_until=NULL,error_code=NULL WHERE operation_id=${operationId}`;
        // A paused source retains its pause seal and must not wake just to cancel
        // final saving. A running source acknowledges its active local fence first.
        if (operation.originalState === "paused")
          yield* sql`UPDATE relay_thread_placements SET operation_id=NULL WHERE thread_id=${operation.threadId} AND operation_id=${operationId}`;
        return (yield* get(operationId))!;
      }),
    );
  });
  const confirmActivation = Effect.fn("relay.thread_vm.final_save.confirm_activation")(
    function* (input: {
      readonly threadId: string;
      readonly environmentId: string;
      readonly generation: number;
      readonly operationId: string;
    }) {
      return yield* sql.withTransaction(
        Effect.gen(function* () {
          const operation = yield* lock(input.operationId);
          if (
            operation.threadId !== input.threadId ||
            operation.environmentId !== input.environmentId ||
            operation.generation !== input.generation ||
            operation.phase !== "aborted" ||
            operation.originalState !== "running"
          )
            return yield* conflict("Final-save activation belongs to a different source.");
          const [owned] = yield* sql`SELECT 1 FROM relay_thread_placements t
            JOIN relay_thread_vm_allocations a ON a.allocation_id=${operation.allocationId} AND a.thread_id=t.thread_id
            JOIN relay_thread_vm_bindings b USING(allocation_id)
            JOIN relay_environment_credentials k USING(credential_id)
            WHERE a.runtime_protocol='native-v1' AND a.resource_kind='personal' AND a.state='running' AND a.deleted_at IS NULL
              AND a.compute_ref=${operation.computeRef} AND t.thread_id=${input.threadId}
              AND t.environment_id=${input.environmentId} AND t.generation=${input.generation}
              AND t.owner_user_id=a.owner_user_id AND b.environment_id=t.environment_id
              AND b.generation=t.generation AND b.revoked_at IS NULL AND k.revoked_at IS NULL
            FOR UPDATE OF a`;
          if (!owned) return yield* conflict("Final-save source ownership changed.");
          if (!operation.sourceActivationPending) return operation;
          // This also settles pre-existing aborted rows whose placement hold was
          // already released but whose exact final backup still blocks delivery.
          if (operation.backupOperationId)
            yield* sql`UPDATE relay_thread_vm_backups SET source_reopened_at=COALESCE(source_reopened_at,clock_timestamp())
              WHERE operation_id=${operation.backupOperationId} AND allocation_id=${operation.allocationId}
                AND generation=${operation.generation} AND phase IN ('verified','retired')`;
          yield* sql`UPDATE relay_thread_placements SET operation_id=NULL
            WHERE thread_id=${input.threadId} AND operation_id=${input.operationId}`;
          return (yield* get(input.operationId))!;
        }),
      );
    },
  );
  return {
    get,
    begin,
    beginWorkflow,
    reconcileMissingWorkflowSource: (input: MissingWorkflowVmSource) =>
      reconcileMissingWorkflowSource(input).pipe(
        Effect.catch((error) =>
          error._tag === "SqlError" ? Effect.fail(error) : Effect.succeed(false),
        ),
      ),
    abandonUnissuedWorkflowSave,
    sourceFrozen,
    reserveBackup,
    recordSaved,
    claimDeletion,
    claimSave,
    claimAbort,
    abortCandidate,
    adoptAbortCapture,
    retireAbortCapture,
    completeAbortCapture,
    deferAbort,
    deferSave,
    deferDeletion,
    authorizeDeletion,
    beginDeletion,
    confirmDeleted,
    requestAbort,
    abortOverdueDrain,
    cancelBeforeFreeze,
    confirmAborted,
    confirmActivation,
  };
}

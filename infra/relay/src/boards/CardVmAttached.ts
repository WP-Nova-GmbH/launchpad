import type { PgClient } from "@effect/sql-pg/PgClient";
import type { RepositoryWorkflowJob } from "@t3tools/contracts/workflows";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import { RelayDb } from "../db.ts";
import { Workflows, type WorkflowJobRecord } from "../jobs/Workflows.ts";
import { cardThreadId } from "./CardVmSql.ts";

type AttachedState = {
  readonly placementJobId: string | null;
  readonly placementOperationId: string | null;
  readonly previousJobId: string | null;
  readonly allocationState: string | null;
  readonly savedDisk: boolean;
};

const pausedDetail =
  "The workflow VM is paused. This run is waiting for the VM to come back online.";

const readAttachedState = Effect.fnUntraced(function* (sql: PgClient, cardId: string) {
  const [row] = yield* sql<AttachedState>`SELECT t.workflow_job_id AS "placementJobId",
    t.operation_id AS "placementOperationId",cv.previous_job_id AS "previousJobId",
    a.state AS "allocationState",
    EXISTS(SELECT 1 FROM relay_thread_vm_saved_disks s WHERE s.thread_id=cv.thread_id
      AND s.phase IN ('available','restoring')) AS "savedDisk"
    FROM relay_board_card_vms cv
    LEFT JOIN relay_thread_placements t ON t.thread_id=cv.thread_id
    LEFT JOIN relay_thread_vm_allocations a ON a.thread_id=cv.thread_id AND a.deleted_at IS NULL
      AND a.resource_kind='organization_workflow'
    WHERE cv.card_id=${cardId}`;
  return row ?? null;
});

const settle = Effect.fnUntraced(function* (
  row: WorkflowJobRecord,
  expectedLease: string,
  record: RepositoryWorkflowJob,
) {
  return (yield* (yield* Workflows).updateJob(row, record, null, false, expectedLease)).record;
});

const detachUnstartedJob = Effect.fnUntraced(function* (
  row: WorkflowJobRecord,
  expectedLease: string,
  cardId: string,
  previousJobId: string,
) {
  const sql = (yield* RelayDb).$client;
  const store = yield* Workflows;
  const job = row.record;
  const updatedAt = DateTime.formatIso(yield* DateTime.now);
  return yield* sql.withTransaction(
    Effect.gen(function* () {
      if (job.vmCancellationConfirmed !== true && !(yield* store.canSettleVmCancellation(row)))
        return yield* settle(row, expectedLease, {
          ...job,
          status: "preparing",
          detail: "Cancellation was withdrawn because the requester no longer has permission.",
          updatedAt,
        });
      const [detached] =
        yield* sql`UPDATE relay_thread_placements SET workflow_job_id=${previousJobId}
        WHERE thread_id=${cardThreadId(cardId)} AND workflow_job_id=${job.jobId} AND operation_id IS NULL
        RETURNING thread_id`;
      if (!detached) return job;
      return yield* settle(row, expectedLease, {
        ...job,
        status: job.vmStartRejection ? "failed" : "cancelled",
        queueReason: null,
        detail: job.vmStartRejection ?? "Cancelled before workflow execution.",
        updatedAt,
      });
    }),
  );
});

const failLostJob = Effect.fnUntraced(function* (row: WorkflowJobRecord, expectedLease: string) {
  const job = row.record;
  const operation = row.pendingControl?.response.operation;
  const cancelled =
    job.status === "cancelling" &&
    (operation === "cancel" || operation === "retry_cancellation") &&
    (yield* (yield* Workflows).canSettleVmCancellation(row));
  const status = cancelled ? "cancelled" : "failed";
  const detail = cancelled
    ? "Cancelled after the workflow VM stopped."
    : job.startAttempted === false
      ? "The workflow VM stopped before execution began. Start a new run to try again."
      : "The workflow VM was lost and its result could not be confirmed. Start a new run to try again.";
  return yield* settle(row, expectedLease, {
    ...job,
    status,
    detail,
    queueReason: null,
    pendingManualControl: null,
    progress: job.progress && {
      ...job.progress,
      status,
      underlyingStatus: status,
      detail,
      manualPause: null,
      approvalPending: false,
      retryableApproval: false,
      retryableCancellation: false,
      retryablePreparation: false,
    },
    updatedAt: DateTime.formatIso(yield* DateTime.now),
  });
});

export const advanceAttachedCardJob = Effect.fnUntraced(function* (
  row: WorkflowJobRecord,
  expectedLease: string,
  cardId: string,
) {
  const job = row.record;
  const sql = (yield* RelayDb).$client;
  const state = yield* readAttachedState(sql, cardId);
  if (!state || state.placementJobId !== job.jobId) return job;
  const operation = row.pendingControl?.response.operation;
  if (
    job.status === "cancelling" &&
    job.startAttempted === false &&
    (operation === "cancel" || job.vmCancellationConfirmed === true) &&
    state.previousJobId
  )
    return yield* detachUnstartedJob(row, expectedLease, cardId, state.previousJobId);
  if (!state.allocationState && !state.placementOperationId && !state.savedDisk)
    return yield* failLostJob(row, expectedLease);
  if (state.allocationState !== "paused" || job.status === "cancelling") return job;
  if (job.detail === pausedDetail && job.queueReason?.code === "environment_offline") return job;
  return (yield* (yield* Workflows).updateJob(
    row,
    {
      ...job,
      detail: pausedDetail,
      queueReason: { code: "environment_offline", retryAt: null },
      updatedAt: DateTime.formatIso(yield* DateTime.now),
    },
    row.pendingControl,
    false,
    expectedLease,
  )).record;
});

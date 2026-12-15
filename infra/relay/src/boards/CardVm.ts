import type { PgClient } from "@effect/sql-pg/PgClient";
import type { RepositoryWorkflowJob } from "@t3tools/contracts/workflows";
import * as Crypto from "effect/Crypto";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { RelayDb } from "../db.ts";
import { lockWorkflowVmCheckpoint } from "../jobs/WorkflowVmCheckpoint.ts";
import { Workflows, type WorkflowJobRecord } from "../jobs/Workflows.ts";
import { ThreadArtifactObjectStorage } from "../threads/ThreadArtifactObjects.ts";
import { makeThreadVmRestoreStore } from "../threads/ThreadVmRestoreStore.ts";
import { makeThreadVmResumeStore } from "../threads/ThreadVmResumeStore.ts";
import { ThreadVmRuntimeConfiguration } from "../threads/ThreadVmRuntimeConfiguration.ts";
import { CARD_VM_WAKE_ACTOR } from "../threads/WorkflowVmFollowUpState.ts";
import { attachToCardVm } from "./CardVmAttach.ts";
import { advanceAttachedCardJob } from "./CardVmAttached.ts";
import { reserveCardRebuild } from "./CardVmRebuild.ts";
import { cardVmEstablished, releaseCardAttach } from "./CardVmRecord.ts";
import { cardThreadId, cardVmPredatesReset, endedCardRebuild } from "./CardVmSql.ts";

class CardVmWaiting extends Schema.TaggedError<CardVmWaiting>()("CardVmWaiting", {}) {}

const restoreFailedDetail = "The card's saved workflow VM could not be restored.";

type AttachState = {
  readonly placementJobId: string | null;
  readonly placementOperationId: string | null;
  readonly rebuildEnded: boolean;
  readonly generation: number | null;
  readonly previousReleased: boolean;
  readonly previousSettled: boolean;
  readonly allocationId: string | null;
  readonly allocationState: string | null;
  readonly wakePending: boolean;
  readonly savedDiskOperationId: string | null;
  readonly heldByOtherJob: boolean;
  readonly deletionPhase: string | null;
  readonly predatesReset: boolean;
};

export const cardIsOpen = Effect.fnUntraced(function* (sql: PgClient, cardId: string) {
  const [row] =
    yield* sql`SELECT 1 FROM relay_board_cards WHERE card_id=${cardId} AND state='open'`;
  return row !== undefined;
});

const readAttachState = Effect.fnUntraced(function* (sql: PgClient, cardId: string, jobId: string) {
  const [row] = yield* sql<AttachState>`SELECT t.workflow_job_id AS "placementJobId",
    t.operation_id AS "placementOperationId",t.generation,
    COALESCE(${endedCardRebuild(sql)},false) AS "rebuildEnded",
    COALESCE(j.status IN ('done','failed','cancelled') AND j.pending_control IS NULL
      AND j.record#>>'{progress,executionReleased}'='true'
      AND COALESCE(j.record#>'{progress,resultSaving}','null'::jsonb)='null'::jsonb,false) AS "previousReleased",
    COALESCE(j.status IN ('done','failed','cancelled') AND j.pending_control IS NULL,true) AS "previousSettled",
    a.allocation_id AS "allocationId",a.state AS "allocationState",
    COALESCE(f.operation_id IS NOT NULL OR f.reclaim_operation_id IS NOT NULL,false) AS "wakePending",
    disk.operation_id AS "savedDiskOperationId",
    COALESCE(cv.attach_job_id<>${jobId} AND other.status NOT IN ('done','failed','cancelled'),false) AS "heldByOtherJob",
    (SELECT d.phase FROM relay_thread_deletions d WHERE d.thread_id=cv.thread_id) AS "deletionPhase",
    ${cardVmPredatesReset(sql)} AS "predatesReset"
    FROM relay_board_card_vms cv
    LEFT JOIN relay_thread_placements t ON t.thread_id=cv.thread_id
    LEFT JOIN relay_workflow_jobs j ON j.job_id=t.workflow_job_id
    LEFT JOIN relay_thread_vm_allocations a ON a.thread_id=cv.thread_id AND a.deleted_at IS NULL
      AND a.resource_kind='organization_workflow'
    LEFT JOIN relay_workflow_vm_follow_ups f ON f.job_id=t.workflow_job_id
    LEFT JOIN relay_workflow_jobs other ON other.job_id=cv.attach_job_id
    LEFT JOIN LATERAL (SELECT s.operation_id FROM relay_thread_vm_saved_disks s
      JOIN relay_thread_vm_backups b ON b.operation_id=s.backup_operation_id
      WHERE s.thread_id=cv.thread_id AND s.phase='available'
        AND b.source_receipt#>>'{workflowCheckpoint,jobId}'=t.workflow_job_id
      ORDER BY s.saved_at DESC,s.operation_id DESC LIMIT 1) disk ON true
    WHERE cv.card_id=${cardId}`;
  return row ?? null;
});

const attachStep = (state: AttachState, jobId: string) => {
  if (state.placementJobId === jobId && state.placementOperationId === jobId)
    return "rebuild" as const;
  if (state.deletionPhase !== null)
    return state.deletionPhase === "completed" ? ("gone" as const) : ("wait" as const);
  if (state.placementJobId === null) return "gone" as const;
  if (state.heldByOtherJob || (state.placementOperationId && !state.rebuildEnded))
    return "wait" as const;
  if (!state.allocationId && !state.savedDiskOperationId) return "gone" as const;
  if (state.predatesReset) return "wait" as const;
  if (!state.previousReleased) return "wait" as const;
  if (state.allocationState === "running") return "attach" as const;
  if (state.wakePending) return "wait" as const;
  if (state.allocationState === "paused") return "wake" as const;
  return state.allocationId ? ("wait" as const) : ("restore" as const);
};

const cardVmWaitDetail = (state: AttachState, step: ReturnType<typeof attachStep>) => {
  if (step === "wake" || (step === "wait" && state.wakePending))
    return "Waking this card's paused workflow VM.";
  if (step === "restore") return "Restoring this card's saved workflow VM.";
  if (step === "wait") return "Waiting for this card's workflow VM to become free.";
  if (step === "gone" && (!state.previousSettled || state.heldByOtherJob))
    return "Waiting for this card's previous run to finish.";
  return null;
};

export const queuedCardVmDetail = Effect.fnUntraced(function* (cardId: string, jobId: string) {
  const db = yield* Effect.serviceOption(RelayDb);
  if (Option.isNone(db)) return null;
  const sql = db.value.$client;
  if (!(yield* cardVmEstablished(sql, cardId, jobId))) return null;
  const state = yield* readAttachState(sql, cardId, jobId);
  return state ? cardVmWaitDetail(state, attachStep(state, jobId)) : null;
});

const claimWake = Effect.fnUntraced(function* (
  sql: PgClient,
  input: {
    readonly cardId: string;
    readonly jobId: string;
    readonly previousJobId: string;
    readonly operationId: string;
    readonly allocationId: string;
    readonly generation: number;
  },
) {
  if (!(yield* lockWorkflowVmCheckpoint(sql, input.previousJobId)))
    return yield* new CardVmWaiting();
  const [claimed] = yield* sql`UPDATE relay_board_card_vms
    SET attach_job_id=${input.jobId},wake_operation_id=${input.operationId}
    WHERE card_id=${input.cardId} AND (attach_job_id IS NULL OR attach_job_id=${input.jobId})
    RETURNING card_id`;
  const [followUp] = claimed
    ? yield* sql`INSERT INTO relay_workflow_vm_follow_ups
      (job_id,operation_id,actor_user_id,allocation_id,generation,requested_at)
      VALUES (${input.previousJobId},${input.operationId},NULL,${input.allocationId},${input.generation},clock_timestamp())
      ON CONFLICT(job_id) DO UPDATE SET operation_id=excluded.operation_id,actor_user_id=NULL,
        allocation_id=excluded.allocation_id,generation=excluded.generation,
        requested_at=excluded.requested_at,open_until=NULL
      WHERE relay_workflow_vm_follow_ups.operation_id IS NULL
        AND relay_workflow_vm_follow_ups.reclaim_operation_id IS NULL
      RETURNING job_id`
    : [];
  if (!followUp) return yield* new CardVmWaiting();
});

const requestWake = Effect.fnUntraced(function* (
  sql: PgClient,
  state: AttachState,
  cardId: string,
  jobId: string,
) {
  const operationId = yield* (yield* Crypto.Crypto).randomUUIDv4;
  const previousJobId = state.placementJobId!;
  yield* sql.withTransaction(
    Effect.gen(function* () {
      yield* claimWake(sql, {
        cardId,
        jobId,
        previousJobId,
        operationId,
        allocationId: state.allocationId!,
        generation: state.generation!,
      });
      yield* makeThreadVmResumeStore(sql).requestWorkflowFollowUp(
        cardThreadId(cardId),
        previousJobId,
      );
    }),
  );
});

const requestRestore = Effect.fnUntraced(function* (
  sql: PgClient,
  state: AttachState,
  cardId: string,
  jobId: string,
) {
  const objects = yield* Effect.serviceOption(ThreadArtifactObjectStorage);
  if (Option.isNone(objects)) return yield* new CardVmWaiting();
  const crypto = yield* Crypto.Crypto;
  const operationId = yield* crypto.randomUUIDv4;
  const allocationId = yield* crypto.randomUUIDv4;
  const previousJobId = state.placementJobId!;
  yield* sql.withTransaction(
    Effect.gen(function* () {
      yield* claimWake(sql, {
        cardId,
        jobId,
        previousJobId,
        operationId,
        allocationId,
        generation: state.generation!,
      });
      yield* makeThreadVmRestoreStore(sql, objects.value).begin({
        threadId: cardThreadId(cardId),
        savedDiskOperationId: state.savedDiskOperationId!,
        operationId,
        allocationId,
        actorUserId: CARD_VM_WAKE_ACTOR,
        expectedGeneration: state.generation!,
        workflowJobId: previousJobId,
        serving: true,
      });
    }),
  );
});

const failQueuedCardJob = Effect.fnUntraced(function* (
  row: WorkflowJobRecord,
  expectedLease: string,
  detail: string,
) {
  const sql = (yield* RelayDb).$client;
  return yield* sql.withTransaction(
    Effect.gen(function* () {
      const failed = yield* (yield* Workflows).updateJob(
        row,
        {
          ...row.record,
          status: "failed",
          queueReason: null,
          detail,
          updatedAt: DateTime.formatIso(yield* DateTime.now),
        },
        null,
        false,
        expectedLease,
      );
      yield* releaseCardAttach(sql, row.jobId);
      return failed.record;
    }),
  );
});

const isSqlError = (error: { readonly _tag: string }) => error._tag === "SqlError";

const advanceQueuedCardJob = Effect.fnUntraced(function* (
  row: WorkflowJobRecord,
  expectedLease: string,
  cardId: string,
) {
  const job: RepositoryWorkflowJob = row.record;
  const { settings } = yield* ThreadVmRuntimeConfiguration;
  const sql = (yield* RelayDb).$client;
  const state = yield* readAttachState(sql, cardId, job.jobId);
  if (!state) return job;
  const step = attachStep(state, job.jobId);
  if (step === "rebuild") return step;
  if (
    settings?.workflowExecutionEnabled !== true ||
    job.queueReason?.code !== "vm_waiting_capacity"
  )
    return job;
  if (step === "gone")
    return state.previousSettled &&
      !state.heldByOtherJob &&
      (yield* reserveCardRebuild(sql, cardId, job.jobId, state))
      ? ("rebuild" as const)
      : job;
  if (step === "attach")
    return yield* attachToCardVm(row, expectedLease, cardId, state.placementJobId!);
  if (step === "wake")
    yield* requestWake(sql, state, cardId, job.jobId).pipe(
      Effect.catchIf(
        (error) => !isSqlError(error),
        () => Effect.void,
      ),
    );
  if (step === "restore") {
    const restored = yield* requestRestore(sql, state, cardId, job.jobId).pipe(
      Effect.as(true),
      Effect.catchIf(
        (error) => !isSqlError(error),
        (error) => Effect.succeed(error._tag === "CardVmWaiting"),
      ),
    );
    if (!restored) return yield* failQueuedCardJob(row, expectedLease, restoreFailedDetail);
  }
  return job;
});

export const advanceCardVmJob = Effect.fnUntraced(function* (
  row: WorkflowJobRecord,
  expectedLease: string,
  cardId: string,
) {
  if (row.record.status === "queued" && row.record.runtime === null)
    return yield* advanceQueuedCardJob(row, expectedLease, cardId);
  return yield* advanceAttachedCardJob(row, expectedLease, cardId);
});

import type { PgClient } from "@effect/sql-pg/PgClient";
import * as Effect from "effect/Effect";
import { makeThreadVmResumeStore } from "../threads/ThreadVmResumeStore.ts";
import { cardThreadId, cardVmPredatesReset, clearCardAttach } from "./CardVmSql.ts";

export type CardVm = {
  readonly cardId: string;
  readonly threadId: string;
  readonly baseCommit: string;
  readonly previousJobId: string | null;
  readonly attachJobId: string | null;
  readonly wakeOperationId: string | null;
  readonly latestResultJobId: string | null;
  readonly latestResultId: string | null;
  readonly predatesReset: boolean;
};

export const readCardVm = Effect.fnUntraced(function* (sql: PgClient, cardId: string) {
  const [row] = yield* sql<CardVm>`SELECT card_id AS "cardId",thread_id AS "threadId",
    base_commit AS "baseCommit",previous_job_id AS "previousJobId",attach_job_id AS "attachJobId",
    wake_operation_id AS "wakeOperationId",latest_result_job_id AS "latestResultJobId",
    latest_result_id AS "latestResultId",${cardVmPredatesReset(sql)} AS "predatesReset"
    FROM relay_board_card_vms cv WHERE card_id=${cardId}`;
  return row ?? null;
});

export const cardVmEstablished = Effect.fnUntraced(function* (
  sql: PgClient,
  cardId: string,
  jobId: string,
) {
  const threadId = cardThreadId(cardId);
  const [row] = yield* sql<{ established: boolean }>`SELECT
    EXISTS (SELECT 1 FROM relay_thread_vm_allocations a
      WHERE a.thread_id=${threadId} AND a.deleted_at IS NULL AND a.allocation_id<>${jobId})
    OR EXISTS (SELECT 1 FROM relay_thread_vm_saved_disks s WHERE s.thread_id=${threadId})
    OR EXISTS (SELECT 1 FROM relay_thread_deletions d WHERE d.thread_id=${threadId})
    OR EXISTS (SELECT 1 FROM relay_board_stage_visits sv
      CROSS JOIN LATERAL jsonb_array_elements_text(sv.job_ids) AS card_job(job_id)
      JOIN relay_workflow_jobs j ON j.job_id=card_job.job_id
      WHERE sv.card_id=${cardId} AND j.record->>'startAttempted'='true'
        AND j.record#>>'{runtime,threadId}'=${threadId}) AS established`;
  return row?.established === true;
});

export const resetUnusedCardPlacement = Effect.fnUntraced(function* (
  sql: PgClient,
  cardId: string,
  jobId: string,
) {
  if (yield* cardVmEstablished(sql, cardId, jobId)) return;
  yield* sql`UPDATE relay_thread_placements SET workflow_job_id=${jobId},operation_id=${jobId},
    environment_id=NULL,project_id=NULL,generation=1
    WHERE thread_id=${cardThreadId(cardId)} AND workflow_job_id IS DISTINCT FROM ${jobId}`;
});

export type CardRebuild = {
  readonly allocationId: string;
  readonly resultId: string | null;
  readonly patch: string | null;
};

export const saveCardVm = Effect.fnUntraced(function* (
  sql: PgClient,
  input: {
    readonly cardId: string;
    readonly baseCommit: string;
    readonly createdAt: string;
    readonly rebuild: CardRebuild | null;
  },
) {
  const { rebuild } = input;
  yield* sql`INSERT INTO relay_board_card_vms(card_id,thread_id,base_commit,created_at,
      rebuild_allocation_id,rebuild_result_id,rebuild_patch)
    VALUES (${input.cardId},${cardThreadId(input.cardId)},${input.baseCommit},${input.createdAt},
      ${rebuild?.allocationId ?? null},${rebuild?.resultId ?? null},${rebuild?.patch ?? null})
    ON CONFLICT(card_id) DO UPDATE SET base_commit=excluded.base_commit,previous_job_id=NULL,
      attach_job_id=NULL,wake_operation_id=NULL,rebuild_allocation_id=excluded.rebuild_allocation_id,
      rebuild_result_id=excluded.rebuild_result_id,rebuild_patch=excluded.rebuild_patch,
      latest_result_job_id=CASE WHEN excluded.rebuild_allocation_id IS NULL THEN NULL
        ELSE relay_board_card_vms.latest_result_job_id END,
      latest_result_id=CASE WHEN excluded.rebuild_allocation_id IS NULL THEN NULL
        ELSE relay_board_card_vms.latest_result_id END`;
});

export const recordCardResult = Effect.fnUntraced(function* (
  sql: PgClient,
  cardId: string,
  threadId: string,
  latest: { readonly jobId: string; readonly resultId: string },
) {
  yield* sql`UPDATE relay_board_card_vms
    SET latest_result_job_id=${latest.jobId},latest_result_id=${latest.resultId}
    WHERE card_id=${cardId} AND thread_id=${threadId}`;
});

export const releaseCardAttach = Effect.fnUntraced(function* (sql: PgClient, jobId: string) {
  const [released] = yield* clearCardAttach(sql, jobId);
  if (!released?.placementJobId || released.placementJobId === jobId) return;
  yield* makeThreadVmResumeStore(sql).cancelWorkflow(released.threadId, released.placementJobId);
});

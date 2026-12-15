import type { PgClient } from "@effect/sql-pg/PgClient";
import * as Effect from "effect/Effect";
import { latestResetSequence } from "./StageContext.ts";

export const cardThreadId = (cardId: string) => `workflow:${cardId}`;

export const cardVmPredatesReset = (sql: PgClient) => {
  const reset = latestResetSequence(sql, sql.literal("cv.card_id"));
  return sql`${reset} > COALESCE((SELECT max(ran.sequence) FROM relay_board_stage_visits ran
    CROSS JOIN LATERAL jsonb_array_elements_text(ran.job_ids) AS ran_job(job_id)
    JOIN relay_workflow_jobs vm_job ON vm_job.job_id=ran_job.job_id
    WHERE ran.card_id=cv.card_id AND vm_job.record#>>'{runtime,threadId}'=cv.thread_id), 0)`;
};

export const cardVmKeepsRunning = (sql: PgClient) => sql`EXISTS (
  SELECT 1 FROM relay_board_card_vms cv JOIN relay_board_cards card ON card.card_id=cv.card_id
  WHERE cv.thread_id=t.thread_id AND (card.state<>'open' OR ${cardVmPredatesReset(sql)}
    OR EXISTS (SELECT 1 FROM relay_board_stage_visits sv WHERE sv.card_id=cv.card_id
      AND sv.left_at IS NULL AND (sv.run_requested OR sv.settled_job_id IS DISTINCT FROM sv.job_ids->>-1))
    OR EXISTS (SELECT 1 FROM relay_board_stage_visits sv
      CROSS JOIN LATERAL jsonb_array_elements_text(sv.job_ids) AS card_job(job_id)
      JOIN relay_workflow_jobs other ON other.job_id=card_job.job_id
      WHERE sv.card_id=cv.card_id AND other.job_id<>t.workflow_job_id
        AND other.status NOT IN ('done','failed','cancelled'))))`;

export const retiredCardThread = (sql: PgClient) => sql`EXISTS (
  SELECT 1 FROM relay_board_card_vms cv JOIN relay_board_cards card ON card.card_id=cv.card_id
  WHERE cv.thread_id=t.thread_id AND (card.state='closed' OR ${cardVmPredatesReset(sql)})
    AND NOT EXISTS (SELECT 1 FROM relay_board_stage_visits sv
      CROSS JOIN LATERAL jsonb_array_elements_text(sv.job_ids) AS card_job(job_id)
      JOIN relay_workflow_jobs other ON other.job_id=card_job.job_id
      WHERE sv.card_id=cv.card_id AND ((other.status NOT IN ('done','failed','cancelled')
          AND NOT (card.state='open' AND other.status='queued'
            AND jsonb_typeof(other.record->'runtime') IS DISTINCT FROM 'object'))
        OR other.pending_control IS NOT NULL
        OR COALESCE(other.record#>'{progress,resultSaving}','null'::jsonb)<>'null'::jsonb)))`;

export const endedCardRebuild = (sql: PgClient) => sql`t.operation_id=t.workflow_job_id
  AND EXISTS (SELECT 1 FROM relay_workflow_jobs ended WHERE ended.job_id=t.workflow_job_id
    AND ended.status IN ('done','failed','cancelled') AND ended.pending_control IS NULL)
  AND NOT EXISTS (SELECT 1 FROM relay_thread_vm_allocations unset
    WHERE unset.allocation_id=t.workflow_job_id AND unset.deleted_at IS NULL)`;

export const releaseClosedCardRebuilds = (sql: PgClient) =>
  sql`UPDATE relay_thread_placements t SET operation_id=NULL,environment_id=last.environment_id,
      project_id='vm:'||t.thread_id,generation=last.generation
    FROM relay_board_card_vms cv JOIN relay_board_cards card ON card.card_id=cv.card_id
    CROSS JOIN LATERAL (SELECT b.environment_id,b.generation FROM relay_thread_vm_bindings b
      JOIN relay_thread_vm_allocations a USING(allocation_id)
      WHERE b.thread_id=cv.thread_id ORDER BY a.deleted_at DESC NULLS FIRST LIMIT 1) last
    WHERE t.thread_id=cv.thread_id AND card.state='closed' AND ${endedCardRebuild(sql)}`;

export const isCardThread = (sql: PgClient, threadId: string) =>
  sql`SELECT 1 FROM relay_board_card_vms WHERE thread_id=${threadId}`;

export const clearCardAttach = (sql: PgClient, jobId: string) =>
  sql<{ threadId: string; placementJobId: string | null }>`UPDATE relay_board_card_vms cv
    SET attach_job_id=NULL,wake_operation_id=NULL FROM relay_thread_placements t
    WHERE cv.attach_job_id=${jobId} AND t.thread_id=cv.thread_id
    RETURNING cv.thread_id AS "threadId",t.workflow_job_id AS "placementJobId"`;

export const cardConversationOpen = (sql: PgClient) => sql`card.state='open'
  AND NOT EXISTS (SELECT 1 FROM relay_board_card_vms cv
    WHERE cv.card_id=card.card_id AND ${cardVmPredatesReset(sql)})
  AND NOT EXISTS (SELECT 1 FROM relay_board_stage_visits sv
    CROSS JOIN LATERAL jsonb_array_elements_text(sv.job_ids) AS card_job(job_id)
    JOIN relay_workflow_jobs other ON other.job_id=card_job.job_id
    WHERE sv.card_id=card.card_id AND other.status NOT IN ('done','failed','cancelled'))`;

export const lockOpenCardConversation = Effect.fnUntraced(function* (
  sql: PgClient,
  cardId: string,
) {
  yield* sql`SELECT 1 FROM relay_board_cards WHERE card_id=${cardId} FOR SHARE`;
  return yield* sql`SELECT 1 FROM relay_board_cards card
    WHERE card.card_id=${cardId} AND ${cardConversationOpen(sql)}`;
});

export const readCardRebuildInput = (sql: PgClient, cardId: string, allocationId: string) =>
  sql<{ resultId: string | null; patch: string | null; patchSha256: string | null }>`
    SELECT coalesce(cv.rebuild_result_id, cv.latest_result_id) AS "resultId",
      cv.rebuild_patch AS patch, r.result#>>'{patch,sha256}' AS "patchSha256"
    FROM relay_board_card_vms cv
    LEFT JOIN relay_workflow_saved_results r ON r.thread_id=cv.thread_id
      AND r.job_id=cv.latest_result_job_id AND r.result_id=cv.rebuild_result_id
      AND r.result_id=cv.latest_result_id
    WHERE cv.card_id=${cardId} AND cv.rebuild_allocation_id=${allocationId}`;

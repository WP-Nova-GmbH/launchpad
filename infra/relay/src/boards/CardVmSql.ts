import type { PgClient } from "@effect/sql-pg/PgClient";

export const cardThreadId = (cardId: string) => `workflow:${cardId}`;

export const cardVmKeepsRunning = (sql: PgClient) => sql`EXISTS (
  SELECT 1 FROM relay_board_card_vms cv JOIN relay_board_cards card ON card.card_id=cv.card_id
  WHERE cv.thread_id=t.thread_id AND (card.state<>'open'
    OR EXISTS (SELECT 1 FROM relay_board_stage_visits sv WHERE sv.card_id=cv.card_id
      AND sv.left_at IS NULL AND (sv.run_requested OR sv.settled_job_id IS DISTINCT FROM sv.job_ids->>-1))
    OR EXISTS (SELECT 1 FROM relay_board_stage_visits sv
      CROSS JOIN LATERAL jsonb_array_elements_text(sv.job_ids) AS card_job(job_id)
      JOIN relay_workflow_jobs other ON other.job_id=card_job.job_id
      WHERE sv.card_id=cv.card_id AND other.job_id<>t.workflow_job_id
        AND other.status NOT IN ('done','failed','cancelled'))))`;

export const closedCardThread = (sql: PgClient) => sql`EXISTS (
  SELECT 1 FROM relay_board_card_vms cv JOIN relay_board_cards card ON card.card_id=cv.card_id
  WHERE cv.thread_id=t.thread_id AND card.state='closed'
    AND NOT EXISTS (SELECT 1 FROM relay_board_stage_visits sv
      CROSS JOIN LATERAL jsonb_array_elements_text(sv.job_ids) AS card_job(job_id)
      JOIN relay_workflow_jobs other ON other.job_id=card_job.job_id
      WHERE sv.card_id=cv.card_id AND (other.status NOT IN ('done','failed','cancelled')
        OR other.pending_control IS NOT NULL
        OR COALESCE(other.record#>'{progress,resultSaving}','null'::jsonb)<>'null'::jsonb)))`;

export const isCardThread = (sql: PgClient, threadId: string) =>
  sql`SELECT 1 FROM relay_board_card_vms WHERE thread_id=${threadId}`;

export const clearCardAttach = (sql: PgClient, jobId: string) =>
  sql<{ threadId: string; placementJobId: string | null }>`UPDATE relay_board_card_vms cv
    SET attach_job_id=NULL,wake_operation_id=NULL FROM relay_thread_placements t
    WHERE cv.attach_job_id=${jobId} AND t.thread_id=cv.thread_id
    RETURNING cv.thread_id AS "threadId",t.workflow_job_id AS "placementJobId"`;

export const cardConversationOpen = (sql: PgClient) => sql`card.state='open'
  AND NOT EXISTS (SELECT 1 FROM relay_board_stage_visits sv
    CROSS JOIN LATERAL jsonb_array_elements_text(sv.job_ids) AS card_job(job_id)
    JOIN relay_workflow_jobs other ON other.job_id=card_job.job_id
    WHERE sv.card_id=card.card_id AND other.status NOT IN ('done','failed','cancelled'))`;

export const lockOpenCardConversation = (sql: PgClient, cardId: string) =>
  sql`SELECT 1 FROM relay_board_cards card
    WHERE card.card_id=${cardId} AND ${cardConversationOpen(sql)} FOR SHARE OF card`;

export const readCardRebuildInput = (sql: PgClient, cardId: string, allocationId: string) =>
  sql<{ resultId: string | null; patch: string | null }>`SELECT rebuild_result_id AS "resultId",
    rebuild_patch AS patch FROM relay_board_card_vms
    WHERE card_id=${cardId} AND rebuild_allocation_id=${allocationId}`;

import {
  BOARD_ATTENTION_LIMIT,
  type BoardAttentionCard,
  type BoardAttentionList,
} from "@t3tools/contracts/boards";
import { sql } from "drizzle-orm";
import * as Effect from "effect/Effect";
import { RelayDb } from "../db.ts";
import { summaryNeedsAttention } from "../jobs/WorkflowRunStatus.ts";
import { WorkflowPersistenceError } from "../jobs/Workflows.ts";
import { relayWorkflowJobs as jobs } from "../persistence/schema.ts";

export const listAttention = Effect.fn("BoardAttention.list")(function* (
  userId: string,
): Effect.fn.Return<BoardAttentionList, WorkflowPersistenceError, RelayDb> {
  const db = yield* RelayDb;
  const [result] = yield* db
    .execute<{ organizationId: string | null; cards: BoardAttentionCard[] }>(
      sql`
    WITH member AS (
      SELECT m.organization_id, m.role FROM relay_organization_members m
      JOIN relay_organizations o ON o.organization_id=m.organization_id
      WHERE m.user_id=${userId}
    ), visible AS (
      SELECT r.repository_id, r.organization_id, r.name FROM member m
      JOIN relay_repositories r ON r.organization_id=m.organization_id
      WHERE m.role='admin' OR EXISTS (
        SELECT 1 FROM relay_repository_access a WHERE a.repository_id=r.repository_id
          AND a.organization_id=m.organization_id AND a.user_id=${userId})
    ), open_cards AS (
      SELECT c.card_id, c.repository_id, r.name AS repository_name, c.record,
        c.stage_id, s.position AS stage_position,
        coalesce(s.record->>'name', v.stage_name) AS stage_name, v.entered_at,
        v.job_ids ->> -1 AS job_id
      FROM visible r
      JOIN relay_board_cards c ON c.repository_id=r.repository_id
        AND c.organization_id=r.organization_id AND c.state='open'
      JOIN relay_board_stage_visits v ON v.card_id=c.card_id AND v.left_at IS NULL
      JOIN relay_board_stages s ON s.stage_id=c.stage_id
    ), waiting AS (
      SELECT k.card_id AS "cardId", k.repository_id AS "repositoryId",
        k.repository_name AS "repositoryName",
        coalesce(k.record#>>'{issue,identifier}', '') AS "issueIdentifier",
        coalesce(k.record#>>'{issue,title}', '') AS title, k.stage_id AS "stageId",
        k.stage_name AS "stageName", k.stage_position AS "stagePosition",
        k.record#>>'{stop,reason}' AS "stopReason", ${jobs.status} AS "jobStatus",
        coalesce(k.record#>>'{stop,at}', k.entered_at) AS since
      FROM open_cards k LEFT JOIN ${jobs} ON ${jobs.jobId}=k.job_id
      WHERE k.record->>'stop' IS NOT NULL
        OR (${jobs.status} NOT IN ('done','failed','cancelled') AND ${summaryNeedsAttention})
      ORDER BY since, k.card_id
      LIMIT ${BOARD_ATTENTION_LIMIT + 1}
    )
    SELECT (SELECT organization_id FROM member) AS "organizationId",
      coalesce((SELECT jsonb_agg(to_jsonb(w) ORDER BY w.since, w."cardId") FROM waiting w),
        '[]'::jsonb) AS cards
  `,
      "objects",
    )
    .pipe(Effect.mapError((cause) => new WorkflowPersistenceError({ cause })));
  const cards = result?.cards ?? [];
  return {
    organizationId: result?.organizationId ?? null,
    cards: cards.slice(0, BOARD_ATTENTION_LIMIT),
    truncated: cards.length > BOARD_ATTENTION_LIMIT,
  };
});

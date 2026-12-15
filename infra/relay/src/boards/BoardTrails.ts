import type { PgClient } from "@effect/sql-pg/PgClient";
import {
  BOARD_TRAIL_VISIT_LIMIT,
  type BoardCardTrail,
  type BoardTrailVisit,
} from "@t3tools/contracts/boards";
import * as Effect from "effect/Effect";

type TrailRow = Omit<BoardTrailVisit, "reset"> & {
  readonly cardId: string;
  readonly visitCount: number;
  readonly reset: boolean;
};

export const cardTrails = Effect.fnUntraced(function* (
  sql: PgClient,
  cardIds: ReadonlyArray<string>,
) {
  const trails: Record<string, { visitCount: number; visits: Array<BoardTrailVisit> }> = {};
  if (cardIds.length === 0) return trails as Record<string, BoardCardTrail>;
  const rows = yield* sql<TrailRow>`
    SELECT "cardId", "stageId", "stageName", by, reset, stopped, "visitCount" FROM (
      SELECT v.card_id AS "cardId", v.stage_id AS "stageId", v.stage_name AS "stageName",
        v.entry->>'by' AS by, COALESCE(v.entry->>'reset' = 'true', false) AS reset, v.sequence,
        CASE WHEN v.left_at IS NULL THEN c.record->>'stop' IS NOT NULL
          ELSE v.settled_job_id IS NOT NULL AND v.settled_job_id = v.job_ids ->> -1
            AND (lead(v.entry->>'by') OVER visits) IS DISTINCT FROM 'agent'
        END AS stopped,
        (count(*) OVER (PARTITION BY v.card_id))::int AS "visitCount",
        row_number() OVER (PARTITION BY v.card_id ORDER BY v.sequence DESC) AS recency
      FROM relay_board_stage_visits v
      JOIN relay_board_cards c ON c.card_id=v.card_id
      WHERE v.card_id IN ${sql.in([...cardIds])}
      WINDOW visits AS (PARTITION BY v.card_id ORDER BY v.sequence)
    ) recent
    WHERE recency <= ${BOARD_TRAIL_VISIT_LIMIT}
    ORDER BY "cardId", sequence`;
  for (const { cardId, visitCount, reset, ...visit } of rows) {
    const trail = (trails[cardId] ??= { visitCount, visits: [] });
    trail.visits.push(reset ? { ...visit, reset } : visit);
  }
  return trails as Record<string, BoardCardTrail>;
});

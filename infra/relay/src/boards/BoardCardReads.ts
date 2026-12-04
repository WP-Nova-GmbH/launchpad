import type { PgClient } from "@effect/sql-pg/PgClient";
import {
  BOARD_CLOSED_CARD_PAGE_SIZE,
  BOARD_SNAPSHOT_CARD_LIMIT,
  BoardCardJob,
  type BoardCard,
  type StageVisit,
} from "@t3tools/contracts/boards";
import { WorkflowInvalidError, type WorkflowQueueReason } from "@t3tools/contracts/workflows";
import { inArray, sql as drizzleSql } from "drizzle-orm";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { RelayDb } from "../db.ts";
import { summaryNeedsAttention } from "../jobs/WorkflowRunStatus.ts";
import type { BoardCardRecord } from "../persistence/boardSchema.ts";
import { relayWorkflowJobs as jobs } from "../persistence/schema.ts";
import { inSnapshot, toPersistenceError, withSql } from "./BoardStore.ts";

type CardRow = Omit<BoardCard, keyof BoardCardRecord> & { record: BoardCardRecord };

const selectCards = (sql: PgClient, extraColumns = sql``) => sql`SELECT c.card_id AS "cardId",
    c.board_id AS "boardId", c.repository_id AS "repositoryId", c.stage_id AS "stageId",
    c.state, c.revision, c.record, c.opened_at AS "openedAt", c.closed_at AS "closedAt",
    v.visit_id AS "activeVisitId" ${extraColumns}
  FROM relay_board_cards c
  LEFT JOIN relay_board_stage_visits v ON v.card_id=c.card_id AND v.left_at IS NULL`;

const toCard = ({ record, ...row }: CardRow): BoardCard => ({ ...row, ...record });

export const selectCard = Effect.fnUntraced(function* (sql: PgClient, cardId: string) {
  const [row] = yield* sql<CardRow>`${selectCards(sql)} WHERE c.card_id=${cardId}`;
  return row ? toCard(row) : null;
});

export const visitColumns = (sql: PgClient) => sql`visit_id AS "visitId", card_id AS "cardId",
  stage_id AS "stageId", stage_name AS "stageName", entry, job_ids AS "jobIds",
  handoff_note AS "handoffNote", entered_at AS "enteredAt", left_at AS "leftAt"`;

const currentJobs = Effect.fnUntraced(function* (jobIds: ReadonlyArray<string>) {
  if (jobIds.length === 0) return new Map<string, BoardCardJob>();
  const db = yield* RelayDb;
  const rows = yield* db
    .select({
      jobId: jobs.jobId,
      status: jobs.status,
      queueReason: drizzleSql<WorkflowQueueReason | null>`${jobs.summary}->'queueReason'`,
      needsAttention: summaryNeedsAttention,
    })
    .from(jobs)
    .where(inArray(jobs.jobId, [...jobIds]))
    .pipe(Effect.mapError(toPersistenceError));
  return new Map(rows.map((job): [string, BoardCardJob] => [job.jobId, job]));
});

export const openCards = Effect.fn("BoardCardReads.openCards")(function* (boardId: string) {
  const rows = yield* withSql(
    (sql) =>
      sql<CardRow & { currentJobId: string | null }>`
      ${selectCards(sql, sql`, v.job_ids ->> -1 AS "currentJobId"`)}
      WHERE c.board_id=${boardId} AND c.state='open'
      ORDER BY v.entered_at, c.card_id
      LIMIT ${BOARD_SNAPSHOT_CARD_LIMIT + 1}`,
  );
  const shown = rows.slice(0, BOARD_SNAPSHOT_CARD_LIMIT);
  const jobsById = yield* currentJobs(shown.flatMap(({ currentJobId }) => currentJobId ?? []));
  return {
    cards: shown.map(({ currentJobId, ...row }) => ({
      ...toCard(row),
      job: (currentJobId === null ? undefined : jobsById.get(currentJobId)) ?? null,
    })),
    truncated: rows.length > BOARD_SNAPSHOT_CARD_LIMIT,
  };
});

export const readCard = Effect.fn("BoardCardReads.readCard")(function* (
  repositoryId: string,
  cardId: string,
) {
  return yield* inSnapshot((sql) =>
    Effect.gen(function* () {
      const card = yield* selectCard(sql, cardId);
      if (!card || card.repositoryId !== repositoryId) return null;
      const visits = yield* sql<StageVisit>`SELECT ${visitColumns(sql)}
        FROM relay_board_stage_visits WHERE card_id=${cardId} ORDER BY sequence`;
      return { card, visits };
    }),
  );
});

const ClosedCardCursor = Schema.Struct({
  version: Schema.Literal(1),
  repositoryId: Schema.String,
  closedAt: Schema.String.check(Schema.isMaxLength(64)),
  cardId: Schema.String.check(Schema.isMaxLength(64)),
});
const decodeCursor = Schema.decodeEffect(Schema.fromJsonString(ClosedCardCursor));
const encodeCursor = Schema.encodeSync(Schema.fromJsonString(ClosedCardCursor));
const staleCursor = () =>
  new WorkflowInvalidError({ message: "This list of closed cards is out of date. Reload it." });

export const pageClosedCards = Effect.fn("BoardCardReads.pageClosedCards")(function* (
  repositoryId: string,
  cursorText: string | undefined,
) {
  const cursor =
    cursorText === undefined
      ? null
      : yield* decodeCursor(cursorText).pipe(Effect.mapError(staleCursor));
  if (cursor && cursor.repositoryId !== repositoryId) return yield* staleCursor();
  const rows = yield* withSql(
    (sql) =>
      sql<CardRow>`${selectCards(sql)}
      WHERE c.board_id=(SELECT board_id FROM relay_boards WHERE repository_id=${repositoryId})
        AND c.state='closed'
        ${cursor ? sql`AND (c.closed_at, c.card_id) < (${cursor.closedAt}, ${cursor.cardId})` : sql``}
      ORDER BY c.closed_at DESC, c.card_id DESC
      LIMIT ${BOARD_CLOSED_CARD_PAGE_SIZE + 1}`,
  );
  const cards = rows.slice(0, BOARD_CLOSED_CARD_PAGE_SIZE).map(toCard);
  const last = cards.at(-1);
  return {
    cards,
    nextCursor:
      rows.length > BOARD_CLOSED_CARD_PAGE_SIZE && last?.closedAt
        ? encodeCursor({ version: 1, repositoryId, closedAt: last.closedAt, cardId: last.cardId })
        : null,
  };
});

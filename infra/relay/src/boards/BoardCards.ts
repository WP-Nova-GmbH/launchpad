import type { PgClient } from "@effect/sql-pg/PgClient";
import {
  BOARD_HANDOFF_NOTE_LIMIT,
  type BoardCard,
  type BoardIssue,
  type CardStop,
  type StageVisit,
  type VisitEntry,
} from "@t3tools/contracts/boards";
import { WorkflowConflictError, WorkflowInvalidError } from "@t3tools/contracts/workflows";
import * as Effect from "effect/Effect";
import { RelayDb } from "../db.ts";
import type { BoardCardRecord } from "../persistence/boardSchema.ts";
import { type BoardScope, newId, now, toPersistenceError } from "./BoardStore.ts";

export type CardMove = {
  readonly cardId: string;
  readonly expectedRevision: number;
  readonly stageId: string;
  readonly entry: VisitEntry;
};

export type CardRow = Omit<BoardCard, keyof BoardCardRecord> & { record: BoardCardRecord };

const missingCard = () =>
  new WorkflowConflictError({ message: "This card no longer exists. Reload the board." });
const missingVisit = () =>
  new WorkflowConflictError({ message: "This stage visit no longer exists. Reload the board." });
const closedCard = () =>
  new WorkflowConflictError({ message: "This card is closed. Reload the board." });
const movedOn = () =>
  new WorkflowConflictError({ message: "This card has moved on from that stage." });

export const cardColumns = (sql: PgClient) => sql`c.card_id AS "cardId", c.board_id AS "boardId",
  c.repository_id AS "repositoryId", c.stage_id AS "stageId", c.state, c.revision, c.record,
  c.opened_at AS "openedAt", c.closed_at AS "closedAt", v.visit_id AS "activeVisitId"`;

export const toCard = ({ record, ...row }: CardRow): BoardCard => ({ ...row, ...record });

export const selectCard = Effect.fnUntraced(function* (
  sql: PgClient,
  cardId: string,
  lock = false,
) {
  const [row] = yield* sql<CardRow>`SELECT ${cardColumns(sql)} FROM relay_board_cards c
    LEFT JOIN relay_board_stage_visits v ON v.card_id=c.card_id AND v.left_at IS NULL
    WHERE c.card_id=${cardId} ${lock ? sql`FOR UPDATE OF c` : sql``}`;
  return row ? toCard(row) : null;
});

const requireCard = Effect.fnUntraced(function* (sql: PgClient, cardId: string) {
  const card = yield* selectCard(sql, cardId);
  if (!card) return yield* missingCard();
  return card;
});

const lockCard = Effect.fnUntraced(function* (sql: PgClient, cardId: string) {
  const [owner] = yield* sql<{ boardId: string }>`
    SELECT board_id AS "boardId" FROM relay_board_cards WHERE card_id=${cardId}`;
  if (!owner) return yield* missingCard();
  yield* sql`SELECT 1 FROM relay_boards WHERE board_id=${owner.boardId} FOR SHARE`;
  const card = yield* selectCard(sql, cardId, true);
  if (!card) return yield* missingCard();
  return card;
});

const lockActiveVisitCard = Effect.fnUntraced(function* (sql: PgClient, visitId: string) {
  const [visit] = yield* sql<{ cardId: string }>`
    SELECT card_id AS "cardId" FROM relay_board_stage_visits WHERE visit_id=${visitId}`;
  if (!visit) return yield* missingVisit();
  const card = yield* lockCard(sql, visit.cardId);
  if (card.activeVisitId !== visitId) return yield* movedOn();
  return card;
});

const writeCard = Effect.fnUntraced(function* (sql: PgClient, card: BoardCard) {
  const { issue, stop, firstAgentStartedAt } = card;
  const record: BoardCardRecord = { issue, stop, firstAgentStartedAt };
  yield* sql`UPDATE relay_board_cards SET stage_id=${card.stageId}, state=${card.state},
    revision=revision + 1, record=${sql.json(record)}, opened_at=${card.openedAt},
    closed_at=${card.closedAt}
    WHERE card_id=${card.cardId}`;
  return yield* requireCard(sql, card.cardId);
});

const liveStage = Effect.fnUntraced(function* (sql: PgClient, boardId: string, stageId: string) {
  const [stage] = yield* sql<{ stageId: string; name: string }>`
    SELECT stage_id AS "stageId", record->>'name' AS name FROM relay_board_stages
    WHERE stage_id=${stageId} AND board_id=${boardId} AND removed_at IS NULL`;
  return stage ?? null;
});

const landingStage = Effect.fnUntraced(function* (sql: PgClient, boardId: string) {
  const [board] = yield* sql<{ landingStageId: string }>`
    SELECT landing_stage_id AS "landingStageId" FROM relay_boards WHERE board_id=${boardId}`;
  const stage = board ? yield* liveStage(sql, boardId, board.landingStageId) : null;
  if (!stage) return yield* Effect.die(new Error("A board's landing stage is always live."));
  return stage;
});

const startVisit = Effect.fnUntraced(function* (
  sql: PgClient,
  cardId: string,
  stage: { readonly stageId: string; readonly name: string },
  entry: VisitEntry,
  timestamp: string,
) {
  const visitId = yield* newId;
  yield* sql`INSERT INTO relay_board_stage_visits
      (visit_id, card_id, stage_id, sequence, stage_name, entry, entered_at)
    SELECT ${visitId}, ${cardId}, ${stage.stageId}, COALESCE(max(sequence), 0) + 1,
      ${stage.name}, ${sql.json(entry)}, ${timestamp}
    FROM relay_board_stage_visits WHERE card_id=${cardId}`;
});

const endVisit = (sql: PgClient, cardId: string, timestamp: string) =>
  sql`UPDATE relay_board_stage_visits SET left_at=${timestamp}
    WHERE card_id=${cardId} AND left_at IS NULL`;

export const visitColumns = (sql: PgClient) => sql`visit_id AS "visitId", card_id AS "cardId",
  stage_id AS "stageId", stage_name AS "stageName", entry, job_ids AS "jobIds",
  handoff_note AS "handoffNote", entered_at AS "enteredAt", left_at AS "leftAt"`;

const requireVisit = Effect.fnUntraced(function* (sql: PgClient, visitId: string) {
  const [visit] = yield* sql<StageVisit>`SELECT ${visitColumns(sql)}
    FROM relay_board_stage_visits WHERE visit_id=${visitId}`;
  if (!visit) return yield* missingVisit();
  return visit;
});

export const createCard = Effect.fn("BoardCards.create")(function* (
  scope: BoardScope,
  issue: BoardIssue,
) {
  const sql = (yield* RelayDb).$client;
  const cardId = yield* newId;
  const timestamp = yield* now;
  const record: BoardCardRecord = { issue, stop: null, firstAgentStartedAt: null };
  return yield* sql
    .withTransaction(
      Effect.gen(function* () {
        const [board] = yield* sql<{ boardId: string }>`
          SELECT board_id AS "boardId" FROM relay_boards
          WHERE repository_id=${scope.repositoryId} AND organization_id=${scope.organizationId}
          FOR SHARE`;
        if (!board)
          return yield* new WorkflowConflictError({ message: "This repository has no board." });
        const landing = yield* landingStage(sql, board.boardId);
        const inserted = yield* sql`INSERT INTO relay_board_cards (card_id, board_id,
            organization_id, repository_id, issue_workspace_id, issue_id, stage_id, state,
            revision, record, opened_at)
          VALUES (${cardId}, ${board.boardId}, ${scope.organizationId}, ${scope.repositoryId},
            ${issue.workspaceId}, ${issue.issueId}, ${landing.stageId}, 'open', 1,
            ${sql.json(record)}, ${timestamp})
          ON CONFLICT (board_id, issue_workspace_id, issue_id) DO NOTHING RETURNING card_id`;
        const created = inserted.length > 0;
        if (created) {
          yield* startVisit(sql, cardId, landing, { by: "linear" }, timestamp);
          return { card: yield* requireCard(sql, cardId), created };
        }
        const [existing] = yield* sql<{ cardId: string }>`
          SELECT card_id AS "cardId" FROM relay_board_cards WHERE board_id=${board.boardId}
            AND issue_workspace_id=${issue.workspaceId} AND issue_id=${issue.issueId}`;
        if (!existing) return yield* missingCard();
        return { card: yield* requireCard(sql, existing.cardId), created };
      }),
    )
    .pipe(Effect.catchTag("SqlError", toPersistenceError));
});

export const moveCard = Effect.fn("BoardCards.move")(function* (move: CardMove) {
  const sql = (yield* RelayDb).$client;
  const timestamp = yield* now;
  return yield* sql
    .withTransaction(
      Effect.gen(function* () {
        const card = yield* lockCard(sql, move.cardId);
        if (card.state === "closed") return yield* closedCard();
        if (card.revision !== move.expectedRevision)
          return yield* new WorkflowConflictError({
            message: "This card changed. Reload the board before moving it.",
          });
        if (move.entry.by === "agent" && move.entry.fromVisitId !== card.activeVisitId)
          return yield* movedOn();
        const stage = yield* liveStage(sql, card.boardId, move.stageId);
        if (!stage)
          return yield* new WorkflowInvalidError({ message: "That stage is not on this board." });
        yield* endVisit(sql, card.cardId, timestamp);
        yield* startVisit(sql, card.cardId, stage, move.entry, timestamp);
        return yield* writeCard(sql, { ...card, stageId: stage.stageId, stop: null });
      }),
    )
    .pipe(Effect.catchTag("SqlError", toPersistenceError));
});

export const setStop = Effect.fn("BoardCards.setStop")(function* (
  visitId: string,
  stop: CardStop | null,
) {
  const sql = (yield* RelayDb).$client;
  return yield* sql
    .withTransaction(
      Effect.gen(function* () {
        const card = yield* lockActiveVisitCard(sql, visitId);
        if (card.stop === null && stop === null) return card;
        return yield* writeCard(sql, { ...card, stop });
      }),
    )
    .pipe(Effect.catchTag("SqlError", toPersistenceError));
});

export const closeCard = Effect.fn("BoardCards.close")(function* (cardId: string) {
  const sql = (yield* RelayDb).$client;
  const timestamp = yield* now;
  return yield* sql
    .withTransaction(
      Effect.gen(function* () {
        const card = yield* lockCard(sql, cardId);
        if (card.state === "closed") return card;
        yield* endVisit(sql, card.cardId, timestamp);
        return yield* writeCard(sql, { ...card, state: "closed", closedAt: timestamp });
      }),
    )
    .pipe(Effect.catchTag("SqlError", toPersistenceError));
});

export const reopenCard = Effect.fn("BoardCards.reopen")(function* (cardId: string) {
  const sql = (yield* RelayDb).$client;
  const timestamp = yield* now;
  return yield* sql
    .withTransaction(
      Effect.gen(function* () {
        const card = yield* lockCard(sql, cardId);
        if (card.state === "open") return card;
        const landing = yield* landingStage(sql, card.boardId);
        yield* startVisit(sql, card.cardId, landing, { by: "linear" }, timestamp);
        return yield* writeCard(sql, {
          ...card,
          state: "open",
          stageId: landing.stageId,
          stop: null,
          firstAgentStartedAt: null,
          openedAt: timestamp,
          closedAt: null,
        });
      }),
    )
    .pipe(Effect.catchTag("SqlError", toPersistenceError));
});

export const markAgentStarted = Effect.fn("BoardCards.markAgentStarted")(function* (
  cardId: string,
) {
  const sql = (yield* RelayDb).$client;
  const timestamp = yield* now;
  return yield* sql
    .withTransaction(
      Effect.gen(function* () {
        const card = yield* lockCard(sql, cardId);
        if (card.state === "closed") return yield* closedCard();
        if (card.firstAgentStartedAt !== null) return { card, first: false };
        return {
          card: yield* writeCard(sql, { ...card, firstAgentStartedAt: timestamp }),
          first: true,
        };
      }),
    )
    .pipe(Effect.catchTag("SqlError", toPersistenceError));
});

export const recordVisitJob = Effect.fn("BoardCards.recordVisitJob")(function* (
  visitId: string,
  jobId: string,
) {
  const sql = (yield* RelayDb).$client;
  return yield* sql
    .withTransaction(
      Effect.gen(function* () {
        yield* lockActiveVisitCard(sql, visitId);
        yield* sql`UPDATE relay_board_stage_visits SET job_ids=job_ids || ${sql.json([jobId])}
          WHERE visit_id=${visitId} AND NOT (job_ids @> ${sql.json([jobId])})`;
        return yield* requireVisit(sql, visitId);
      }),
    )
    .pipe(Effect.catchTag("SqlError", toPersistenceError));
});

export const setHandoffNote = Effect.fn("BoardCards.setHandoffNote")(function* (
  visitId: string,
  note: string,
) {
  const text = note.trim();
  if (!text) return yield* new WorkflowInvalidError({ message: "A handoff note cannot be empty." });
  if (text.length > BOARD_HANDOFF_NOTE_LIMIT)
    return yield* new WorkflowInvalidError({
      message: `A handoff note can be at most ${BOARD_HANDOFF_NOTE_LIMIT.toLocaleString("en-US")} characters.`,
    });
  const sql = (yield* RelayDb).$client;
  return yield* sql
    .withTransaction(
      Effect.gen(function* () {
        const updated = yield* sql`UPDATE relay_board_stage_visits SET handoff_note=${text}
          WHERE visit_id=${visitId} RETURNING visit_id`;
        if (updated.length === 0) return yield* missingVisit();
        return yield* requireVisit(sql, visitId);
      }),
    )
    .pipe(Effect.catchTag("SqlError", toPersistenceError));
});

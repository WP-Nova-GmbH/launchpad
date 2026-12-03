import type { PgClient } from "@effect/sql-pg/PgClient";
import {
  BOARD_CLOSED_CARD_PAGE_SIZE,
  BOARD_HANDOFF_NOTE_LIMIT,
  BOARD_SNAPSHOT_CARD_LIMIT,
  BoardCardJob,
  BoardIssue,
  CardStop,
  VisitEntry,
  type BoardCard,
  type StageVisit,
} from "@t3tools/contracts/boards";
import {
  WorkflowConflictError,
  WorkflowInvalidError,
  type WorkflowQueueReason,
} from "@t3tools/contracts/workflows";
import { inArray, sql as drizzleSql } from "drizzle-orm";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { RelayDb } from "../db.ts";
import { summaryNeedsAttention } from "../jobs/WorkflowRunStatus.ts";
import type { BoardCardRecord } from "../persistence/boardSchema.ts";
import { relayWorkflowJobs as jobs } from "../persistence/schema.ts";
import {
  type BoardScope,
  inSnapshot,
  inTransaction,
  newId,
  now,
  toPersistenceError,
  withSql,
} from "./BoardStore.ts";

export type CardMove = {
  readonly cardId: string;
  readonly expectedRevision: number;
  readonly stageId: string;
  readonly entry: VisitEntry;
};

type CardRow = Omit<BoardCard, keyof BoardCardRecord> & { record: BoardCardRecord };

const missingCard = () =>
  new WorkflowConflictError({ message: "This card no longer exists. Reload the board." });
const missingVisit = () =>
  new WorkflowConflictError({ message: "This stage visit no longer exists. Reload the board." });
const closedCard = () =>
  new WorkflowConflictError({ message: "This card is closed. Reload the board." });
const movedOn = () =>
  new WorkflowConflictError({ message: "This card has moved on from that stage." });
const invalid = (message: string) => () => new WorkflowInvalidError({ message });

const decodeIssue = Schema.decodeUnknownEffect(BoardIssue);
const decodeStop = Schema.decodeUnknownEffect(Schema.NullOr(CardStop));
const decodeEntry = Schema.decodeUnknownEffect(VisitEntry);
const decodeJobId = Schema.decodeUnknownEffect(BoardCardJob.fields.jobId);

const selectCards = (sql: PgClient, extraColumns = sql``) => sql`SELECT c.card_id AS "cardId",
    c.board_id AS "boardId", c.repository_id AS "repositoryId", c.stage_id AS "stageId",
    c.state, c.revision, c.record, c.opened_at AS "openedAt", c.closed_at AS "closedAt",
    v.visit_id AS "activeVisitId" ${extraColumns}
  FROM relay_board_cards c
  LEFT JOIN relay_board_stage_visits v ON v.card_id=c.card_id AND v.left_at IS NULL`;

const toCard = ({ record, ...row }: CardRow): BoardCard => ({ ...row, ...record });

const selectCard = Effect.fnUntraced(function* (sql: PgClient, cardId: string) {
  const [row] = yield* sql<CardRow>`${selectCards(sql)} WHERE c.card_id=${cardId}`;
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
  yield* sql`SELECT 1 FROM relay_board_cards WHERE card_id=${cardId} FOR UPDATE`;
  return yield* requireCard(sql, cardId);
});

const lockActiveVisitCard = Effect.fnUntraced(function* (sql: PgClient, visitId: string) {
  const [visit] = yield* sql<{ cardId: string }>`
    SELECT card_id AS "cardId" FROM relay_board_stage_visits WHERE visit_id=${visitId}`;
  if (!visit) return yield* missingVisit();
  const card = yield* lockCard(sql, visit.cardId);
  if (card.activeVisitId !== visitId) return yield* movedOn();
  return card;
});

const recordOf = ({ issue, stop, firstAgentStartedAt }: BoardCard): BoardCardRecord => ({
  issue,
  stop,
  firstAgentStartedAt,
});

const writeCard = Effect.fnUntraced(function* (sql: PgClient, card: BoardCard) {
  yield* sql`UPDATE relay_board_cards SET stage_id=${card.stageId}, state=${card.state},
    revision=revision + 1, record=${sql.json(recordOf(card))}, opened_at=${card.openedAt},
    closed_at=${card.closedAt}
    WHERE card_id=${card.cardId}`;
  return yield* requireCard(sql, card.cardId);
});

const annotateCard = Effect.fnUntraced(function* (sql: PgClient, card: BoardCard) {
  yield* sql`UPDATE relay_board_cards SET record=${sql.json(recordOf(card))}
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

const visitColumns = (sql: PgClient) => sql`visit_id AS "visitId", card_id AS "cardId",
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
  input: BoardIssue,
) {
  const issue = yield* decodeIssue(input).pipe(
    Effect.mapError(
      invalid("A card's issue needs its IDs, and a short enough identifier, title and link."),
    ),
  );
  const cardId = yield* newId;
  const timestamp = yield* now;
  const record: BoardCardRecord = { issue, stop: null, firstAgentStartedAt: null };
  return yield* inTransaction((sql) =>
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
  );
});

export const moveCard = Effect.fn("BoardCards.move")(function* (move: CardMove) {
  const entry = yield* decodeEntry(move.entry).pipe(
    Effect.mapError(
      invalid(
        "A move needs to say who moved the card, and an agent's reason must be short enough.",
      ),
    ),
  );
  const timestamp = yield* now;
  return yield* inTransaction((sql) =>
    Effect.gen(function* () {
      const card = yield* lockCard(sql, move.cardId);
      if (card.state === "closed") return yield* closedCard();
      if (card.revision !== move.expectedRevision)
        return yield* new WorkflowConflictError({
          message: "This card changed. Reload the board before moving it.",
        });
      if (entry.by === "agent" && entry.fromVisitId !== card.activeVisitId) return yield* movedOn();
      const stage = yield* liveStage(sql, card.boardId, move.stageId);
      if (!stage)
        return yield* new WorkflowInvalidError({ message: "That stage is not on this board." });
      yield* endVisit(sql, card.cardId, timestamp);
      yield* startVisit(sql, card.cardId, stage, entry, timestamp);
      return yield* writeCard(sql, { ...card, stageId: stage.stageId, stop: null });
    }),
  );
});

export const setStop = Effect.fn("BoardCards.setStop")(function* (
  visitId: string,
  input: CardStop | null,
) {
  const stop = yield* decodeStop(input).pipe(
    Effect.mapError(
      invalid("A card stop needs a known reason and a detail of at most 2,000 characters."),
    ),
  );
  return yield* inTransaction((sql) =>
    Effect.gen(function* () {
      const card = yield* lockActiveVisitCard(sql, visitId);
      if (card.stop === null && stop === null) return card;
      return yield* annotateCard(sql, { ...card, stop });
    }),
  );
});

export const closeCard = Effect.fn("BoardCards.close")(function* (cardId: string) {
  const timestamp = yield* now;
  return yield* inTransaction((sql) =>
    Effect.gen(function* () {
      const card = yield* lockCard(sql, cardId);
      if (card.state === "closed") return card;
      yield* endVisit(sql, card.cardId, timestamp);
      return yield* writeCard(sql, { ...card, state: "closed", closedAt: timestamp });
    }),
  );
});

export const reopenCard = Effect.fn("BoardCards.reopen")(function* (cardId: string) {
  const timestamp = yield* now;
  return yield* inTransaction((sql) =>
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
  );
});

export const markAgentStarted = Effect.fn("BoardCards.markAgentStarted")(function* (
  cardId: string,
) {
  const timestamp = yield* now;
  return yield* inTransaction((sql) =>
    Effect.gen(function* () {
      const card = yield* lockCard(sql, cardId);
      if (card.state === "closed") return yield* closedCard();
      if (card.firstAgentStartedAt !== null) return { card, first: false };
      return {
        card: yield* annotateCard(sql, { ...card, firstAgentStartedAt: timestamp }),
        first: true,
      };
    }),
  );
});

export const recordVisitJob = Effect.fn("BoardCards.recordVisitJob")(function* (
  visitId: string,
  input: string,
) {
  const jobId = yield* decodeJobId(input).pipe(
    Effect.mapError(invalid("A job ID cannot be empty.")),
  );
  return yield* inTransaction((sql) =>
    Effect.gen(function* () {
      yield* lockActiveVisitCard(sql, visitId);
      yield* sql`UPDATE relay_board_stage_visits SET job_ids=job_ids || ${sql.json([jobId])}
        WHERE visit_id=${visitId} AND NOT (job_ids @> ${sql.json([jobId])})`;
      return yield* requireVisit(sql, visitId);
    }),
  );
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
  return yield* inTransaction((sql) =>
    Effect.gen(function* () {
      const updated = yield* sql`UPDATE relay_board_stage_visits SET handoff_note=${text}
        WHERE visit_id=${visitId} RETURNING visit_id`;
      if (updated.length === 0) return yield* missingVisit();
      return yield* requireVisit(sql, visitId);
    }),
  );
});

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

export const openCards = Effect.fn("BoardCards.openCards")(function* (boardId: string) {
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

export const readCard = Effect.fn("BoardCards.readCard")(function* (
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
const staleCursor = invalid("This list of closed cards is out of date. Reload it.");

export const pageClosedCards = Effect.fn("BoardCards.pageClosedCards")(function* (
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

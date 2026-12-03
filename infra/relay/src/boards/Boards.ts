import type { PgClient } from "@effect/sql-pg/PgClient";
import {
  BOARD_CLOSED_CARD_PAGE_SIZE,
  BOARD_SNAPSHOT_CARD_LIMIT,
  type BoardCardJob,
  type BoardDefinition,
  type BoardStage,
  type CreateBoard,
  type StageVisit,
} from "@t3tools/contracts/boards";
import { WorkflowConflictError, WorkflowInvalidError } from "@t3tools/contracts/workflows";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { RelayDb } from "../db.ts";
import { type CardRow, cardColumns, selectCard, toCard, visitColumns } from "./BoardCards.ts";
import {
  type BoardScope,
  insertStages,
  loadBoard,
  newId,
  now,
  syncStageWorkflows,
  toPersistenceError,
} from "./BoardStore.ts";

const holdingStage = (stageId: string, name: string, description: string): BoardStage => ({
  stageId,
  name,
  description,
  steps: [],
  routes: [],
  defaultRoute: null,
});

const emptyDefinition = Effect.gen(function* () {
  const todo = holdingStage(yield* newId, "Todo", "New issues from intake wait here.");
  const done = holdingStage(yield* newId, "Done", "Work that is finished.");
  return {
    baseBranch: null,
    landingStageId: todo.stageId,
    stages: [todo, done],
  } satisfies BoardDefinition;
});

const copiedDefinition = Effect.fnUntraced(function* (
  sql: PgClient,
  organizationId: string,
  sourceRepositoryId: string,
) {
  const source = yield* loadBoard(sql, sourceRepositoryId, "share");
  if (!source || source.organizationId !== organizationId)
    return yield* new WorkflowInvalidError({ message: "That repository has no board to copy." });
  const ids = new Map<string, string>();
  for (const { stageId } of source.stages) ids.set(stageId, yield* newId);
  const remap = (stageId: string) => ids.get(stageId) ?? stageId;
  return {
    baseBranch: null,
    landingStageId: remap(source.landingStageId),
    stages: source.stages.map((stage) => ({
      ...stage,
      stageId: remap(stage.stageId),
      routes: stage.routes.map(remap),
      defaultRoute: stage.defaultRoute === null ? null : remap(stage.defaultRoute),
    })),
  } satisfies BoardDefinition;
});

export const read = Effect.fn("Boards.read")(function* (repositoryId: string) {
  const sql = (yield* RelayDb).$client;
  return yield* loadBoard(sql, repositoryId).pipe(Effect.catchTag("SqlError", toPersistenceError));
});

export const create = Effect.fn("Boards.create")(function* (
  scope: BoardScope,
  request: CreateBoard,
) {
  const sql = (yield* RelayDb).$client;
  const boardId = yield* newId;
  const timestamp = yield* now;
  const copiedFrom = request.kind === "copy" ? request.repositoryId : null;
  return yield* sql
    .withTransaction(
      Effect.gen(function* () {
        const definition: BoardDefinition =
          copiedFrom === null
            ? yield* emptyDefinition
            : yield* copiedDefinition(sql, scope.organizationId, copiedFrom);
        const inserted = yield* sql`
          INSERT INTO relay_boards (board_id, organization_id, repository_id, revision,
            base_branch, landing_stage_id, copied_from_repository_id, created_at, updated_at)
          VALUES (${boardId}, ${scope.organizationId}, ${scope.repositoryId}, 1, NULL,
            ${definition.landingStageId}, ${copiedFrom}, ${timestamp}, ${timestamp})
          ON CONFLICT (repository_id) DO NOTHING RETURNING board_id`;
        if (inserted.length === 0)
          return yield* new WorkflowConflictError({
            message: "This repository already has a board. Reload to see it.",
          });
        yield* insertStages(sql, boardId, definition.stages);
        yield* syncStageWorkflows(sql, { boardId, ...scope }, definition, timestamp);
        const board = yield* loadBoard(sql, scope.repositoryId);
        if (!board) return yield* Effect.die(new Error("Created board is missing."));
        return board;
      }),
    )
    .pipe(Effect.catchTag("SqlError", toPersistenceError));
});

export const listSources = Effect.fn("Boards.listSources")(function* (organizationId: string) {
  const sql = (yield* RelayDb).$client;
  return yield* sql<{ repositoryId: string; stageCount: number }>`
    SELECT b.repository_id AS "repositoryId", count(s.stage_id)::int AS "stageCount"
    FROM relay_boards b
    LEFT JOIN relay_board_stages s ON s.board_id=b.board_id AND s.removed_at IS NULL
    WHERE b.organization_id=${organizationId}
    GROUP BY b.repository_id`.pipe(Effect.catchTag("SqlError", toPersistenceError));
});

export const openCards = Effect.fn("Boards.openCards")(function* (boardId: string) {
  const sql = (yield* RelayDb).$client;
  const rows = yield* sql<CardRow & { job: BoardCardJob | null }>`
    SELECT ${cardColumns(sql)},
      CASE WHEN j.job_id IS NULL THEN NULL ELSE jsonb_build_object('jobId', j.job_id,
        'status', j.status, 'queueReason', j.summary->'queueReason',
        'needsAttention', (j.summary->>'needsAttention')::boolean) END AS job
    FROM relay_board_cards c
    JOIN relay_board_stage_visits v ON v.card_id=c.card_id AND v.left_at IS NULL
    LEFT JOIN relay_workflow_jobs j ON j.job_id=v.job_ids ->> -1
    WHERE c.board_id=${boardId} AND c.state='open'
    ORDER BY v.entered_at, c.card_id
    LIMIT ${BOARD_SNAPSHOT_CARD_LIMIT + 1}`.pipe(Effect.catchTag("SqlError", toPersistenceError));
  return {
    cards: rows
      .slice(0, BOARD_SNAPSHOT_CARD_LIMIT)
      .map(({ job, ...row }) => ({ ...toCard(row), job })),
    truncated: rows.length > BOARD_SNAPSHOT_CARD_LIMIT,
  };
});

export const readCard = Effect.fn("Boards.readCard")(function* (
  repositoryId: string,
  cardId: string,
) {
  const sql = (yield* RelayDb).$client;
  return yield* Effect.gen(function* () {
    const card = yield* selectCard(sql, cardId);
    if (!card || card.repositoryId !== repositoryId) return null;
    const visits = yield* sql<StageVisit>`SELECT ${visitColumns(sql)}
      FROM relay_board_stage_visits WHERE card_id=${cardId} ORDER BY sequence`;
    return { card, visits };
  }).pipe(Effect.catchTag("SqlError", toPersistenceError));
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

export const pageClosedCards = Effect.fn("Boards.pageClosedCards")(function* (
  repositoryId: string,
  cursorText: string | undefined,
) {
  const cursor =
    cursorText === undefined
      ? null
      : yield* decodeCursor(cursorText).pipe(Effect.mapError(staleCursor));
  if (cursor && cursor.repositoryId !== repositoryId) return yield* staleCursor();
  const sql = (yield* RelayDb).$client;
  const rows = yield* sql<CardRow>`SELECT ${cardColumns(sql)} FROM relay_board_cards c
    LEFT JOIN relay_board_stage_visits v ON v.card_id=c.card_id AND v.left_at IS NULL
    WHERE c.board_id=(SELECT board_id FROM relay_boards WHERE repository_id=${repositoryId})
      AND c.state='closed'
      ${cursor ? sql`AND (c.closed_at, c.card_id) < (${cursor.closedAt}, ${cursor.cardId})` : sql``}
    ORDER BY c.closed_at DESC, c.card_id DESC
    LIMIT ${BOARD_CLOSED_CARD_PAGE_SIZE + 1}`.pipe(Effect.catchTag("SqlError", toPersistenceError));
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

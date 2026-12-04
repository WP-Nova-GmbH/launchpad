import type { PgClient } from "@effect/sql-pg/PgClient";
import type { BoardDefinition, BoardStage, CreateBoard } from "@t3tools/contracts/boards";
import {
  WorkflowConflictError,
  WorkflowInvalidError,
  type WorkflowVmModelCatalog,
} from "@t3tools/contracts/workflows";
import * as Effect from "effect/Effect";
import { openCards } from "./BoardCardReads.ts";
import { boardVmDefinitionIssue } from "./BoardSave.ts";
import { cardTrails } from "./BoardTrails.ts";
import {
  type BoardScope,
  inSnapshot,
  inTransaction,
  insertStages,
  loadBoard,
  newId,
  now,
  syncStageWorkflows,
  withSql,
} from "./BoardStore.ts";

const holdingStage = (stageId: string, name: string, description: string): BoardStage => ({
  stageId,
  name,
  description,
  steps: [],
  routes: [],
  defaultRoute: null,
});

export const emptyDefinition = Effect.gen(function* () {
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
  catalog: WorkflowVmModelCatalog | null,
) {
  const source = yield* loadBoard(sql, sourceRepositoryId, "share");
  if (!source || source.organizationId !== organizationId)
    return yield* new WorkflowInvalidError({ message: "That repository has no board to copy." });
  const issue = boardVmDefinitionIssue({ ...source, baseBranch: null }, catalog);
  if (issue)
    return yield* new WorkflowInvalidError({
      message: `That board cannot be copied until it is fixed. ${issue}`,
    });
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
  return yield* withSql((sql) => loadBoard(sql, repositoryId));
});

export const snapshot = Effect.fn("Boards.snapshot")(function* (repositoryId: string) {
  return yield* inSnapshot((sql) =>
    Effect.gen(function* () {
      const board = yield* loadBoard(sql, repositoryId);
      if (!board) return { board, cards: [], truncated: false };
      const open = yield* openCards(board.boardId);
      const trails = yield* cardTrails(
        sql,
        open.cards.map(({ cardId }) => cardId),
      );
      return { board, ...open, trails };
    }),
  );
});

export const create = Effect.fn("Boards.create")(function* (
  scope: BoardScope,
  request: CreateBoard,
  catalog: WorkflowVmModelCatalog | null,
) {
  const boardId = yield* newId;
  const timestamp = yield* now;
  const copiedFrom = request.kind === "copy" ? request.repositoryId : null;
  return yield* inTransaction((sql) =>
    Effect.gen(function* () {
      const definition: BoardDefinition =
        copiedFrom === null
          ? yield* emptyDefinition
          : yield* copiedDefinition(sql, scope.organizationId, copiedFrom, catalog);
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
  );
});

export const listSources = Effect.fn("Boards.listSources")(function* (organizationId: string) {
  return yield* withSql(
    (sql) => sql<{ repositoryId: string; stageCount: number }>`
      SELECT b.repository_id AS "repositoryId", count(s.stage_id)::int AS "stageCount"
      FROM relay_boards b
      LEFT JOIN relay_board_stages s ON s.board_id=b.board_id AND s.removed_at IS NULL
      WHERE b.organization_id=${organizationId}
      GROUP BY b.repository_id`,
  );
});

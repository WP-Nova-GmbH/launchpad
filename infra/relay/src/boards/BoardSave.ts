import type { PgClient } from "@effect/sql-pg/PgClient";
import {
  boardDefinitionError,
  type BoardDefinition,
  type SaveBoard,
} from "@t3tools/contracts/boards";
import {
  WorkflowConflictError,
  WorkflowInvalidError,
  type WorkflowVmModelCatalog,
} from "@t3tools/contracts/workflows";
import * as Effect from "effect/Effect";
import { RelayDb } from "../db.ts";
import { vmWorkflowDefinitionIssue } from "../jobs/WorkflowTarget.ts";
import {
  type BoardScope,
  loadBoard,
  now,
  syncStageWorkflows,
  toPersistenceError,
} from "./BoardStore.ts";

export function boardVmDefinitionIssue(
  definition: BoardDefinition,
  catalog: WorkflowVmModelCatalog | null,
): string | null {
  const branchIssue = vmWorkflowDefinitionIssue(definition.baseBranch, [], catalog);
  if (branchIssue) return branchIssue;
  for (const stage of definition.stages) {
    const issue = vmWorkflowDefinitionIssue(null, stage.steps, catalog);
    if (issue) return `"${stage.name}": ${issue}`;
  }
  return null;
}

const upsertStages = Effect.fnUntraced(function* (
  sql: PgClient,
  boardId: string,
  definition: BoardDefinition,
) {
  for (const [position, { stageId, ...record }] of definition.stages.entries()) {
    const kept = yield* sql`
      INSERT INTO relay_board_stages (stage_id, board_id, position, record)
      VALUES (${stageId}, ${boardId}, ${position}, ${sql.json(record)})
      ON CONFLICT (stage_id) DO UPDATE
        SET position=EXCLUDED.position, record=EXCLUDED.record, removed_at=NULL
        WHERE relay_board_stages.board_id=EXCLUDED.board_id
      RETURNING stage_id`;
    if (kept.length === 0)
      return yield* new WorkflowInvalidError({
        message: `"${record.name}" uses a stage ID that belongs to another board.`,
      });
  }
});

export const save = Effect.fn("BoardSave.save")(function* (scope: BoardScope, request: SaveBoard) {
  const { definition } = request;
  const definitionError = boardDefinitionError(definition);
  if (definitionError) return yield* new WorkflowInvalidError({ message: definitionError });
  const sql = (yield* RelayDb).$client;
  const timestamp = yield* now;
  return yield* sql
    .withTransaction(
      Effect.gen(function* () {
        const board = yield* loadBoard(sql, scope.repositoryId, "update");
        if (!board || board.organizationId !== scope.organizationId)
          return yield* new WorkflowConflictError({
            message: "This repository has no board. Reload to see it.",
          });
        if (board.revision !== request.expectedRevision)
          return yield* new WorkflowConflictError({
            message: "This board changed. Reload it before saving; your draft has been retained.",
          });
        const kept = definition.stages.map(({ stageId }) => stageId);
        const [occupied] = yield* sql<{ name: string }>`
          SELECT s.record->>'name' AS name FROM relay_board_cards c
          JOIN relay_board_stages s ON s.stage_id=c.stage_id
          WHERE c.board_id=${board.boardId} AND c.state='open'
            AND c.stage_id NOT IN ${sql.in(kept)}
          LIMIT 1`;
        if (occupied)
          return yield* new WorkflowInvalidError({
            message: `"${occupied.name}" still holds open cards. Move them to another stage before removing it.`,
          });
        yield* upsertStages(sql, board.boardId, definition);
        yield* syncStageWorkflows(sql, board, definition, timestamp);
        yield* sql`UPDATE relay_board_stages SET removed_at=${timestamp}
          WHERE board_id=${board.boardId} AND removed_at IS NULL
            AND stage_id NOT IN ${sql.in(kept)}`;
        yield* sql`UPDATE relay_boards SET revision=revision + 1,
            base_branch=${definition.baseBranch}, landing_stage_id=${definition.landingStageId},
            updated_at=${timestamp}
          WHERE board_id=${board.boardId}`;
        const saved = yield* loadBoard(sql, scope.repositoryId);
        if (!saved) return yield* Effect.die(new Error("Saved board is missing."));
        return saved;
      }),
    )
    .pipe(Effect.catchTag("SqlError", toPersistenceError));
});

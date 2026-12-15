import type { BoardIntakeBackfill, SaveBoardIntake } from "@t3tools/contracts/boards";
import type { WorkflowSourceError } from "@t3tools/contracts/relay";
import { WorkflowConflictError, WorkflowInvalidError } from "@t3tools/contracts/workflows";
import * as Effect from "effect/Effect";
import { RelayDb } from "../db.ts";
import type { BoardIntakeRecord } from "../persistence/boardSchema.ts";
import * as Fence from "../workflowEvents/Fence.ts";
import * as Sources from "../workflowSources/Sources.ts";
import * as Store from "../workflowSources/Store.ts";
import * as Boards from "./Boards.ts";
import {
  type BoardScope,
  inTransaction,
  loadBoard,
  now,
  toPersistenceError,
  withSql,
} from "./BoardStore.ts";
import { applyBackfill } from "./CardIntake.ts";
import { searchIntakeIssues } from "./LinearIssues.ts";

type Intake = SaveBoardIntake["intake"];

const selection = (intake: Intake, stateId: string, labels: boolean) => ({
  grantId: intake.grantId,
  teamId: intake.teamId,
  labelIds: labels ? intake.labelIds : [],
  stateId,
});

const keepsSelection = (stored: BoardIntakeRecord, intake: Intake) =>
  stored.grantId === intake.grantId &&
  stored.teamId === intake.teamId &&
  stored.stateId === intake.stateId &&
  stored.inProgressStateId === intake.inProgressStateId &&
  stored.labelIds.join() === intake.labelIds.join();

const validate = Effect.fnUntraced(function* (connection: Store.Connection, intake: Intake) {
  yield* Sources.validateTrigger(connection, selection(intake, intake.stateId, true));
  if (intake.inProgressStateId === null) return;
  if (!connection.can_update_issue_status || !connection.viewer_id)
    return yield* Store.fail(
      "forbidden",
      "An organization admin must enable Linear issue status updates before intake can move issues to In Progress.",
    );
  yield* Sources.validateTrigger(connection, selection(intake, intake.inProgressStateId, false));
});

const store = Effect.fnUntraced(function* (
  scope: BoardScope,
  userId: string,
  request: SaveBoardIntake,
  connection: Store.Connection | null,
  workspaceId: string,
) {
  const timestamp = yield* now;
  return yield* inTransaction((sql) =>
    Effect.gen(function* () {
      if (connection) {
        const current = yield* Store.authority(scope.repositoryId, request.intake.grantId, userId);
        if (current.connection.authorization_epoch !== connection.authorization_epoch)
          return yield* Store.fail(
            "conflict",
            "The Linear source changed while saving. Try again.",
          );
      }
      const board = yield* loadBoard(sql, scope.repositoryId, "update");
      if (!board || board.organizationId !== scope.organizationId)
        return yield* new WorkflowConflictError({
          message: "This repository has no board. Reload to see it.",
        });
      if (board.revision !== request.expectedRevision)
        return yield* new WorkflowConflictError({
          message: "This board changed. Reload it before saving intake.",
        });
      const { intake } = request;
      const turnedOn = intake.enabled && board.intake?.enabled !== true;
      const record: BoardIntakeRecord = {
        ...intake,
        workspaceId,
        effectiveAfter: !intake.enabled
          ? null
          : turnedOn
            ? timestamp
            : (board.intake?.effectiveAfter ?? timestamp),
        backfill: turnedOn ? null : (board.intake?.backfill ?? null),
      };
      yield* sql`UPDATE relay_boards SET intake=${sql.json(record)}, revision=revision + 1,
        updated_at=${timestamp}
        WHERE board_id=${board.boardId}`;
      return { turnedOn, record };
    }),
  );
});

const backfill = Effect.fnUntraced(function* (
  scope: BoardScope,
  connection: Store.Connection,
  intake: BoardIntakeRecord,
) {
  const config = yield* Fence.configuration;
  const source = {
    organizationId: scope.organizationId,
    connection,
    admissionEnabled: config?.admissionEnabled === true,
  };
  const result = yield* searchIntakeIssues(connection, intake).pipe(
    Effect.flatMap((issues) => applyBackfill(source, scope.repositoryId, issues)),
    Effect.map((cards): Omit<BoardIntakeBackfill, "at"> => ({
      outcome: "done",
      cards,
      detail: `Added ${cards} ${cards === 1 ? "card" : "cards"} for issues already in Linear.`,
    })),
    Effect.catch(() =>
      Effect.succeed<Omit<BoardIntakeBackfill, "at">>({
        outcome: "failed",
        cards: 0,
        detail:
          "Couldn’t add cards for issues already in Linear. New matching issues still become cards.",
      }),
    ),
  );
  const outcome: BoardIntakeBackfill = { ...result, at: yield* now };
  yield* withSql(
    (
      sql,
    ) => sql`UPDATE relay_boards SET intake=jsonb_set(intake, '{backfill}', ${sql.json(outcome)})
      WHERE repository_id=${scope.repositoryId} AND intake->>'effectiveAfter'=${intake.effectiveAfter}`,
  );
});

const sourceRefusal = (error: WorkflowSourceError) =>
  error.code === "conflict" || error.code === "refresh_in_progress"
    ? new WorkflowConflictError({ message: error.message })
    : new WorkflowInvalidError({ message: error.message });

export const saveIntake = Effect.fn("BoardIntakeSave.save")(function* (
  scope: BoardScope,
  userId: string,
  request: SaveBoardIntake,
) {
  const sql = (yield* RelayDb).$client;
  const saved = yield* Effect.gen(function* () {
    const stored = request.intake.enabled
      ? null
      : (yield* loadBoard(sql, scope.repositoryId))?.intake;
    if (stored && keepsSelection(stored, request.intake))
      return {
        connection: null,
        ...(yield* store(scope, userId, request, null, stored.workspaceId)),
      };
    const { connection } = yield* sql.withTransaction(
      Store.authority(scope.repositoryId, request.intake.grantId, userId),
    );
    yield* validate(connection, request.intake);
    return {
      connection,
      ...(yield* store(scope, userId, request, connection, connection.workspace_id)),
    };
  }).pipe(
    Effect.catchTag("WorkflowSourceError", (error) => Effect.fail(sourceRefusal(error))),
    Effect.catchTag(["SqlError", "SecretBoxError"], (error) =>
      Effect.fail(toPersistenceError(error)),
    ),
    Effect.catchTag("SchemaError", () =>
      Effect.fail(
        new WorkflowInvalidError({
          message: "Couldn’t read the Linear team, statuses or labels. Try again.",
        }),
      ),
    ),
  );
  if (saved.turnedOn && saved.connection) yield* backfill(scope, saved.connection, saved.record);
  return yield* Boards.snapshot(scope.repositoryId);
});

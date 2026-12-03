import { describe, expect, it } from "@effect/vitest";
import type { Board, BoardStage } from "@t3tools/contracts/boards";
import type { WorkflowStep, WorkflowVmModelCatalog } from "@t3tools/contracts/workflows";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import { RelayDb } from "../db.ts";
import * as Boards from "./Boards.ts";
import * as BoardSave from "./BoardSave.ts";
import { databaseUrl, withDatabase } from "./test-fixture.ts";

const scope = { organizationId: "org", repositoryId: "repo" };
const createEmpty = Boards.create(scope, { kind: "empty" }, null);
const copyInto = (
  repositoryId: string,
  organizationId = "org",
  catalog: WorkflowVmModelCatalog | null = null,
) =>
  Boards.create({ organizationId, repositoryId }, { kind: "copy", repositoryId: "repo" }, catalog);
const agent: WorkflowStep = {
  id: "work",
  kind: "agent",
  title: "Work",
  instruction: "Do the work",
  modelSelection: null,
};
const working = (stageId: string, name: string, routes: ReadonlyArray<string>): BoardStage => ({
  stageId,
  name,
  description: `Send cards here to ${name.toLowerCase()}.`,
  steps: [agent],
  routes,
  defaultRoute: routes[0] ?? null,
});
const stagesOf = (board: Board) => {
  const [todo, done] = board.stages;
  if (!todo || !done) throw new Error("An empty board has Todo and Done.");
  return { todo, done };
};
const save = (board: Board, stages: ReadonlyArray<BoardStage>, baseBranch: string | null = null) =>
  BoardSave.save(
    { organizationId: board.organizationId, repositoryId: board.repositoryId },
    {
      expectedRevision: board.revision,
      definition: { baseBranch, landingStageId: board.landingStageId, stages },
    },
  ).pipe(Effect.map((saved) => saved.board));

describe.skipIf(!databaseUrl)("boards (PostgreSQL)", () => {
  it.effect("starts an empty board with a Todo landing stage and a Done stage", () =>
    withDatabase(
      Effect.gen(function* () {
        expect(yield* Boards.read("repo")).toBeNull();
        const board = yield* createEmpty;
        expect(board.stages.map(({ name, steps, routes }) => [name, steps, routes])).toEqual([
          ["Todo", [], []],
          ["Done", [], []],
        ]);
        expect(board).toMatchObject({
          organizationId: "org",
          repositoryId: "repo",
          revision: 1,
          baseBranch: null,
          landingStageId: board.stages[0]?.stageId,
          copiedFromRepositoryId: null,
        });
        expect(yield* Boards.read("repo")).toEqual(board);
      }),
    ),
  );

  it.effect("keeps one board per repository, even when two creates race", () =>
    withDatabase(
      Effect.gen(function* () {
        const outcomes = yield* Effect.all([Effect.exit(createEmpty), Effect.exit(createEmpty)], {
          concurrency: "unbounded",
        });
        expect(outcomes.filter(Exit.isSuccess)).toHaveLength(1);
        const winner = yield* Boards.read("repo");
        expect(winner?.stages).toHaveLength(2);
        const again = yield* Effect.flip(createEmpty);
        expect(again._tag).toBe("WorkflowConflictError");
        expect(yield* Boards.read("repo")).toEqual(winner);
        expect(outcomes.filter(Exit.isFailure).map((outcome) => outcome.cause.toString())).toEqual([
          expect.stringContaining("already has a board"),
        ]);
      }),
    ),
  );

  it.effect("saves stages, routes and order and bumps the revision", () =>
    withDatabase(
      Effect.gen(function* () {
        const board = yield* createEmpty;
        const { todo, done } = stagesOf(board);
        const implement = working("implement", "Implement", ["review"]);
        const review = working("review", "Review", [done.stageId, "implement"]);
        const saved = yield* save(board, [todo, implement, review, done], "main");
        expect(saved).toMatchObject({
          revision: 2,
          baseBranch: "main",
          landingStageId: todo.stageId,
        });
        expect(saved.stages).toEqual([todo, implement, review, done]);
        expect(yield* Boards.read("repo")).toEqual(saved);
      }),
    ),
  );

  it.effect("rejects a stale revision and leaves the board unchanged", () =>
    withDatabase(
      Effect.gen(function* () {
        const board = yield* createEmpty;
        const { todo, done } = stagesOf(board);
        const saved = yield* save(board, [done, todo]);
        const stale = yield* Effect.flip(save(board, [todo]));
        expect(stale._tag).toBe("WorkflowConflictError");
        expect(yield* Boards.read("repo")).toEqual(saved);
      }),
    ),
  );

  it.effect("rejects an invalid definition with its reason", () =>
    withDatabase(
      Effect.gen(function* () {
        const board = yield* createEmpty;
        const { todo } = stagesOf(board);
        const invalid = yield* Effect.flip(save(board, [todo, working("plan", "Plan", ["plan"])]));
        expect(invalid).toMatchObject({
          _tag: "WorkflowInvalidError",
          message: '"Plan" cannot route to itself.',
        });
        expect(yield* Boards.read("repo")).toEqual(board);
      }),
    ),
  );

  it.effect("hides stages left out of a save but keeps their rows", () =>
    withDatabase(
      Effect.gen(function* () {
        const board = yield* createEmpty;
        const { todo, done } = stagesOf(board);
        const saved = yield* save(board, [todo]);
        expect(saved.stages).toEqual([todo]);
        const sql = (yield* RelayDb).$client;
        const rows = yield* sql<{ removed: boolean }>`SELECT removed_at IS NOT NULL AS removed
          FROM relay_board_stages WHERE stage_id=${done.stageId}`;
        expect(rows).toEqual([{ removed: true }]);
      }),
    ),
  );

  it.effect("refuses to remove the landing stage", () =>
    withDatabase(
      Effect.gen(function* () {
        const board = yield* createEmpty;
        const { done } = stagesOf(board);
        expect(yield* Effect.flip(save(board, [done]))).toMatchObject({
          _tag: "WorkflowInvalidError",
          message: "The landing stage is not on this board.",
        });
        expect(yield* Boards.read("repo")).toEqual(board);
      }),
    ),
  );

  it.effect("refuses a stage id that already belongs to another board", () =>
    withDatabase(
      Effect.gen(function* () {
        const board = yield* createEmpty;
        const other = yield* Boards.create(
          { organizationId: "org", repositoryId: "repo-2" },
          { kind: "empty" },
          null,
        );
        const { todo } = stagesOf(board);
        const borrowed = stagesOf(other).done;
        const refused = yield* Effect.flip(save(board, [todo, borrowed]));
        expect(refused._tag).toBe("WorkflowInvalidError");
        expect(yield* Boards.read("repo")).toEqual(board);
        expect(yield* Boards.read("repo-2")).toEqual(other);
      }),
    ),
  );

  it.effect("copies stages with new ids and their own workflows, and nothing else", () =>
    withDatabase(
      Effect.gen(function* () {
        const board = yield* createEmpty;
        const { todo, done } = stagesOf(board);
        const implement = working("implement", "Implement", ["review"]);
        const review = working("review", "Review", [done.stageId, "implement"]);
        const source = yield* save(board, [todo, implement, review, done], "main");
        const copy = yield* copyInto("repo-2");

        const ids = new Map(
          source.stages.map((stage, index) => [stage.stageId, copy.stages[index]?.stageId]),
        );
        const remap = (stageId: string) => ids.get(stageId);
        expect(copy.stages.filter(({ stageId }) => ids.has(stageId))).toEqual([]);
        expect(copy.stages).toEqual(
          source.stages.map((stage) => ({
            ...stage,
            stageId: remap(stage.stageId),
            routes: stage.routes.map(remap),
            defaultRoute: stage.defaultRoute === null ? null : remap(stage.defaultRoute),
          })),
        );
        expect(copy).toMatchObject({
          repositoryId: "repo-2",
          revision: 1,
          baseBranch: null,
          landingStageId: remap(todo.stageId),
          copiedFromRepositoryId: "repo",
        });

        const sql = (yield* RelayDb).$client;
        const workflows = yield* sql<{ stageId: string; baseBranch: string | null }>`
          SELECT board_stage_id AS "stageId", record->'definition'->'target'->>'baseBranch' AS "baseBranch"
          FROM relay_repository_workflows WHERE repository_id='repo-2' ORDER BY record->'definition'->>'name'`;
        expect(workflows).toEqual([
          { stageId: remap("implement"), baseBranch: null },
          { stageId: remap("review"), baseBranch: null },
        ]);

        yield* save(source, [todo, { ...implement, name: "Build" }, review, done]);
        expect(yield* Boards.read("repo-2")).toEqual(copy);
      }),
    ),
  );

  it.effect("copies only a board from the same organization into a repository without one", () =>
    withDatabase(
      Effect.gen(function* () {
        const missing = yield* Effect.flip(copyInto("repo-2"));
        expect(missing).toMatchObject({
          _tag: "WorkflowInvalidError",
          message: "That repository has no board to copy.",
        });
        yield* createEmpty;
        expect((yield* Effect.flip(copyInto("foreign", "other-org")))._tag).toBe(
          "WorkflowInvalidError",
        );
        expect((yield* Effect.flip(copyInto("repo")))._tag).toBe("WorkflowConflictError");
        expect(yield* Boards.read("repo-2")).toBeNull();
        expect(yield* Boards.read("foreign")).toBeNull();
      }),
    ),
  );

  it.effect("refuses to copy a board whose steps the VM model catalog no longer offers", () =>
    withDatabase(
      Effect.gen(function* () {
        const board = yield* createEmpty;
        const { todo, done } = stagesOf(board);
        yield* save(board, [todo, working("implement", "Implement", [done.stageId]), done]);
        const catalog = {
          defaultModel: "other-model",
          models: [{ slug: "other-model", name: "Other", isCustom: false, capabilities: null }],
        };
        expect(yield* Effect.flip(copyInto("repo-2", "org", catalog))).toMatchObject({
          _tag: "WorkflowInvalidError",
          message:
            'That board cannot be copied until it is fixed. "Implement": The workflow VM build does not support the managed default Codex model.',
        });
        expect(yield* Boards.read("repo-2")).toBeNull();
      }),
    ),
  );
});

import { describe, expect, it } from "@effect/vitest";
import type { Board, BoardStage } from "@t3tools/contracts/boards";
import type { RepositoryWorkflow, WorkflowStep } from "@t3tools/contracts/workflows";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { EnvironmentConnector } from "../environments/EnvironmentConnector.ts";
import { Machines } from "../machines/Machines.ts";
import { OrganizationProjectCatalog } from "../projects/OrganizationProjectCatalog.ts";
import { RelayDb } from "../db.ts";
import * as Workflows from "../jobs/Workflows.ts";
import { runRepositoryWorkflow, saveRepositoryWorkflow } from "../http/WorkflowsApi.ts";
import { summaries } from "../workflowEvents/Summaries.ts";
import * as Boards from "./Boards.ts";
import * as BoardSave from "./BoardSave.ts";
import { asUser, databaseUrl, withDatabase } from "./test-fixture.ts";

const agent: WorkflowStep = {
  id: "work",
  kind: "agent",
  title: "Work",
  instruction: "Do the work",
  modelSelection: null,
};
const scope = { organizationId: "org", repositoryId: "repo" };

const stageRecord = (stageId: string) =>
  Effect.gen(function* () {
    const sql = (yield* RelayDb).$client;
    const rows = yield* sql<{ revision: number; automation: boolean; record: RepositoryWorkflow }>`
      SELECT revision, automation_enabled AS automation, record FROM relay_repository_workflows
      WHERE board_stage_id=${stageId}`;
    return rows;
  });

const saver = (initial: Board) => {
  let board = initial;
  const [todo] = initial.stages;
  if (!todo) throw new Error("An empty board has a Todo stage.");
  return {
    todo,
    save: (stages: ReadonlyArray<BoardStage>, baseBranch: string | null = null) =>
      BoardSave.save(scope, {
        expectedRevision: board.revision,
        definition: { baseBranch, landingStageId: todo.stageId, stages: [todo, ...stages] },
      }).pipe(
        Effect.map((saved) => saved.board),
        Effect.tap((saved) => Effect.sync(() => (board = saved))),
      ),
  };
};

describe.skipIf(!databaseUrl)("board stage workflows (PostgreSQL)", () => {
  it.effect("keeps each stage's private workflow record in step with the stage", () =>
    withDatabase(
      Effect.gen(function* () {
        const { todo, save } = saver(yield* Boards.create(scope, { kind: "empty" }, null));
        const implement: BoardStage = {
          stageId: "implement",
          name: "Implement",
          description: "",
          steps: [agent],
          routes: [todo.stageId],
          defaultRoute: todo.stageId,
        };
        const holding: BoardStage = { ...implement, steps: [], routes: [], defaultRoute: null };

        yield* save([implement]);
        const [created] = yield* stageRecord("implement");
        expect(created).toMatchObject({
          revision: 1,
          automation: false,
          record: {
            organizationId: "org",
            repositoryId: "repo",
            revision: 1,
            archived: false,
            definition: {
              name: "Implement",
              target: { kind: "vm", baseBranch: null },
              steps: [agent],
            },
          },
        });

        yield* save([implement]);
        expect((yield* stageRecord("implement"))[0]?.revision).toBe(1);

        yield* save([implement], "main");
        expect((yield* stageRecord("implement"))[0]).toMatchObject({
          revision: 2,
          record: { archived: false, definition: { target: { kind: "vm", baseBranch: "main" } } },
        });

        yield* save([holding], "main");
        expect((yield* stageRecord("implement"))[0]).toMatchObject({
          revision: 3,
          record: { archived: true },
        });

        yield* save([implement], "main");
        expect((yield* stageRecord("implement"))[0]).toMatchObject({
          revision: 4,
          record: { archived: false },
        });

        yield* save([], "main");
        expect((yield* stageRecord("implement"))[0]).toMatchObject({
          revision: 5,
          record: { archived: true },
        });
        expect(yield* stageRecord("implement")).toHaveLength(1);
      }),
    ),
  );

  it.effect("keeps private records out of the workflow catalog", () =>
    withDatabase(
      Effect.gen(function* () {
        const { todo, save } = saver(yield* Boards.create(scope, { kind: "empty" }, null));
        yield* save([
          {
            stageId: "implement",
            name: "Implement",
            description: "",
            steps: [agent],
            routes: [todo.stageId],
            defaultRoute: todo.stageId,
          },
        ]);
        const workflows = yield* Workflows.make;
        const [stage] = yield* stageRecord("implement");
        expect(stage).toBeDefined();
        expect(yield* workflows.list("repo")).toEqual([]);
        expect(yield* summaries("repo")).toEqual([]);
        expect(yield* workflows.ownedByBoard(stage?.record.workflowId ?? "")).toBe(true);
        expect(yield* workflows.ownedByBoard("plain")).toBe(false);
      }),
    ),
  );

  it.effect("refuses to save or run a stage's workflow outside the board", () =>
    withDatabase(
      Effect.gen(function* () {
        const { todo, save } = saver(yield* Boards.create(scope, { kind: "empty" }, null));
        yield* save([
          {
            stageId: "implement",
            name: "Implement",
            description: "",
            steps: [agent],
            routes: [todo.stageId],
            defaultRoute: todo.stageId,
          },
        ]);
        const [stage] = yield* stageRecord("implement");
        if (!stage) throw new Error("The stage has a private workflow.");
        const { workflowId, revision, definition } = stage.record;
        const refusal = {
          _tag: "WorkflowInvalidError",
          message: "This workflow belongs to a board stage. Change it on the board.",
        };
        const unused = Layer.mergeAll(
          Layer.mock(EnvironmentConnector)({}),
          Layer.mock(Machines)({}),
          Layer.mock(OrganizationProjectCatalog)({}),
        );
        const refused = <A, E, R>(attempt: Effect.Effect<A, E, R>) =>
          Effect.flip(
            asUser("maintainer")(attempt.pipe(Effect.provide([Workflows.layer, unused]))),
          );
        expect(
          yield* refused(
            saveRepositoryWorkflow("repo", {
              workflowId,
              expectedRevision: revision,
              definition,
              archived: false,
            }),
          ),
        ).toMatchObject(refusal);
        expect(
          yield* refused(
            runRepositoryWorkflow("repo", {
              workflowId,
              expectedTargetKind: "vm",
              instruction: "Run it anyway",
              requestId: "request",
            }),
          ),
        ).toMatchObject(refusal);
        expect((yield* stageRecord("implement"))[0]).toEqual(stage);
      }),
    ),
  );
});

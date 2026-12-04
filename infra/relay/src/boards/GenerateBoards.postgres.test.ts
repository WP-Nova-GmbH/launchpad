import { describe, expect, it } from "@effect/vitest";
import { EnvironmentId, ProjectId, ProviderInstanceId } from "@t3tools/contracts";
import type { Board } from "@t3tools/contracts/boards";
import type {
  RepositoryWorkflow,
  WorkflowStep,
  WorkflowTarget,
} from "@t3tools/contracts/workflows";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import { RelayDb } from "../db.ts";
import {
  ThreadVmRuntimeConfiguration,
  type ThreadVmRuntimeSettings,
} from "../threads/ThreadVmRuntimeConfiguration.ts";
import { createConnection } from "../workflowSources/test-fixture.ts";
import * as Boards from "./Boards.ts";
import { generateBoards } from "./GenerateBoards.ts";
import { awaitUntil } from "./test-board.ts";
import { databaseUrl, withDatabase } from "./test-fixture.ts";
import { vmSettings } from "./test-stage.ts";

const agent = (
  instruction = "Do the work",
  modelSelection: Extract<WorkflowStep, { kind: "agent" }>["modelSelection"] = null,
): WorkflowStep => ({ id: "work", kind: "agent", title: "Work", instruction, modelSelection });
const vm = (baseBranch: string | null = null): WorkflowTarget => ({ kind: "vm", baseBranch });
const machine: WorkflowTarget = {
  kind: "machine",
  environmentId: EnvironmentId.make("environment"),
  projectId: ProjectId.make("project"),
};
const trigger = {
  provider: "linear",
  connectionId: "connection",
  grantId: "grant",
  teamId: "team",
  labelIds: ["agent"],
} as const;
type ClassicAutomation = {
  readonly enabled: boolean;
  readonly trigger:
    | (typeof trigger & { readonly event: "issue_created" })
    | (typeof trigger & { readonly event: "entered_status"; readonly stateId: string })
    | null;
  readonly statusUpdates?: {
    readonly inProgressStateId: string;
    readonly readyForReviewStateId: string;
  };
};
type ClassicRecord = RepositoryWorkflow & { readonly automation?: ClassicAutomation };
const enteredStatus = (stateId: string, enabled = true): ClassicAutomation => ({
  enabled,
  trigger: { ...trigger, event: "entered_status", stateId },
  statusUpdates: { inProgressStateId: "doing", readyForReviewStateId: "in-review" },
});

type Classic = {
  readonly workflowId: string;
  readonly name: string;
  readonly createdAt: string;
  readonly repositoryId?: string;
  readonly target?: WorkflowTarget;
  readonly steps?: ReadonlyArray<WorkflowStep>;
  readonly automation?: ClassicAutomation;
  readonly archived?: boolean;
};

const insertClassic = Effect.fnUntraced(function* (input: Classic) {
  const sql = (yield* RelayDb).$client;
  const { workflowId, createdAt, automation } = input;
  const repositoryId = input.repositoryId ?? "repo";
  const record: ClassicRecord = {
    workflowId,
    organizationId: "org",
    repositoryId,
    revision: 1,
    definition: { name: input.name, target: input.target ?? vm(), steps: input.steps ?? [agent()] },
    archived: input.archived ?? false,
    ...(automation ? { automation } : {}),
    createdAt,
    updatedAt: createdAt,
  };
  const on = automation?.enabled === true;
  const selected = automation?.trigger ?? null;
  yield* sql`INSERT INTO relay_repository_workflows (workflow_id, repository_id, revision, record,
      automation_enabled, source_application_id, source_workspace_id, trigger_team_id,
      trigger_event, trigger_grant_id, routing_generation, effective_after, target_capability)
    VALUES (${workflowId}, ${repositoryId}, 1, ${sql.json(record)}, ${on},
      ${on ? "native-app" : null}, ${on ? "workspace" : null}, ${selected?.teamId ?? null},
      ${selected?.event ?? null}, ${selected?.grantId ?? null}, ${on ? 1 : 0},
      ${on ? createdAt : null}, ${on ? sql.json({ proven: true }) : null})`;
});

const classicRows = Effect.gen(function* () {
  const sql = (yield* RelayDb).$client;
  return yield* sql<{
    workflowId: string;
    revision: number;
    automationEnabled: boolean;
    record: ClassicRecord;
  }>`SELECT workflow_id AS "workflowId", revision, automation_enabled AS "automationEnabled",
      record FROM relay_repository_workflows WHERE board_stage_id IS NULL ORDER BY workflow_id`;
});

const stageWorkflowCount = Effect.gen(function* () {
  const sql = (yield* RelayDb).$client;
  const [row] = yield* sql<{ count: number }>`SELECT count(*)::int AS count
    FROM relay_repository_workflows WHERE board_stage_id IS NOT NULL`;
  return row?.count ?? 0;
});

const generateWith = (settings: ThreadVmRuntimeSettings | undefined) =>
  generateBoards().pipe(Effect.provideService(ThreadVmRuntimeConfiguration, { settings }));
const generate = generateWith(undefined);

const readBoard = (repositoryId: string) =>
  Boards.read(repositoryId).pipe(
    Effect.flatMap((board) =>
      board ? Effect.succeed(board) : Effect.die(new Error(`${repositoryId} has no board.`)),
    ),
  );

const stageNames = (board: Board) => board.stages.map(({ name }) => name);

const bothRunsWaiting = `(WITH RECURSIVE waiting(pid) AS (
    SELECT l.pid FROM pg_locks l
    WHERE NOT l.granted AND pg_backend_pid() = ANY(pg_blocking_pids(l.pid))
    UNION SELECT l.pid FROM pg_locks l JOIN waiting w ON w.pid = ANY(pg_blocking_pids(l.pid))
    WHERE NOT l.granted
  ) SELECT count(DISTINCT pid) FROM waiting) >= 2`;

describe.skipIf(!databaseUrl)("generated boards (PostgreSQL)", () => {
  it.effect("builds one board per repository with stages in catalog order", () =>
    withDatabase(
      Effect.gen(function* () {
        yield* insertClassic({ workflowId: "w-a", name: "Review", createdAt: "2026-01-02" });
        yield* insertClassic({
          workflowId: "w-b",
          name: "Implement",
          createdAt: "2026-01-01",
          target: vm("main"),
          steps: [agent("Implement it")],
        });
        yield* insertClassic({
          workflowId: "w-c",
          name: "review",
          createdAt: "2026-01-03",
          target: vm("main"),
        });
        yield* insertClassic({ workflowId: "w-d", name: "Done", createdAt: "2026-01-04" });
        yield* insertClassic({
          workflowId: "w-e",
          name: "Ship",
          createdAt: "2026-01-01",
          repositoryId: "repo-2",
        });

        expect(yield* generate).toEqual({ created: ["repo", "repo-2"] });

        const board = yield* readBoard("repo");
        expect(stageNames(board)).toEqual([
          "Todo",
          "Implement",
          "Review",
          "review 2",
          "Done 2",
          "Done",
        ]);
        const [todo, implement, review, reviewAgain, doneAgain, done] = board.stages;
        expect(board).toMatchObject({ baseBranch: "main", landingStageId: todo?.stageId });
        expect(implement).toMatchObject({
          description: "",
          steps: [agent("Implement it")],
          routes: [review?.stageId, done?.stageId],
          defaultRoute: review?.stageId,
        });
        expect(reviewAgain?.defaultRoute).toBe(doneAgain?.stageId);
        expect(doneAgain).toMatchObject({ routes: [done?.stageId], defaultRoute: done?.stageId });
        expect([todo?.routes, done?.routes]).toEqual([[], []]);
        expect(board.intake).toBeNull();
        expect(board.leftOutWorkflows).toBeUndefined();
        expect(stageNames(yield* readBoard("repo-2"))).toEqual(["Todo", "Ship", "Done"]);
        expect(yield* stageWorkflowCount).toBe(5);
      }),
    ),
  );

  it.effect("waits for a model catalog before generating a board with a pinned model", () =>
    withDatabase(
      Effect.gen(function* () {
        yield* insertClassic({ workflowId: "w-a", name: "Implement", createdAt: "2026-01-01" });
        yield* insertClassic({
          workflowId: "w-b",
          name: "Pinned model",
          createdAt: "2026-01-02",
          steps: [
            agent("Do the work", { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5" }),
          ],
        });
        yield* insertClassic({
          workflowId: "w-c",
          name: "Ship",
          createdAt: "2026-01-01",
          repositoryId: "repo-2",
        });

        expect(yield* generate).toEqual({ created: ["repo-2"] });

        expect(yield* Boards.read("repo")).toBeNull();
        expect((yield* classicRows).map(({ record }) => record.archived)).toEqual([
          false,
          false,
          true,
        ]);

        expect(yield* generateWith(vmSettings)).toEqual({ created: ["repo"] });

        const { board } = yield* Boards.snapshot("repo");
        expect(board && stageNames(board)).toEqual(["Todo", "Implement", "Done"]);
        expect(board?.leftOutWorkflows).toEqual([
          { name: "Pinned model", reason: "Choose a model supported by this VM build." },
        ]);
        expect((yield* classicRows).map(({ record }) => record.archived)).toEqual([
          true,
          true,
          true,
        ]);
      }),
    ),
  );

  it.effect("leaves out workflows past the board's stage limit", () =>
    withDatabase(
      Effect.gen(function* () {
        for (let day = 10; day < 29; day++)
          yield* insertClassic({
            workflowId: `w-${day}`,
            name: `Stage ${day}`,
            createdAt: `2026-01-${day}`,
          });

        yield* generate;

        const board = yield* readBoard("repo");
        expect(board.stages).toHaveLength(20);
        expect(board.stages.at(-2)?.name).toBe("Stage 27");
        expect(board.leftOutWorkflows).toEqual([
          { name: "Stage 28", reason: "A board can have at most 20 stages." },
        ]);
      }),
    ),
  );

  it.effect("gives a repository with only Machine workflows no board and archives them", () =>
    withDatabase(
      Effect.gen(function* () {
        yield* insertClassic({
          workflowId: "w-machine",
          name: "On my machine",
          createdAt: "2026-01-01",
          target: machine,
          automation: { enabled: true, trigger: { ...trigger, event: "issue_created" } },
        });

        expect(yield* generate).toEqual({ created: [] });

        expect(yield* Boards.read("repo")).toBeNull();
        const [row] = yield* classicRows;
        expect(row).toMatchObject({ revision: 2, automationEnabled: false });
        expect(row?.record).toMatchObject({ archived: true, automation: { enabled: false } });
      }),
    ),
  );

  it.effect("leaves an existing board alone apart from archiving classic workflows", () =>
    withDatabase(
      Effect.gen(function* () {
        const existing = yield* Boards.create(
          { organizationId: "org", repositoryId: "repo" },
          { kind: "empty" },
          null,
        );
        yield* insertClassic({ workflowId: "w-a", name: "Implement", createdAt: "2026-01-01" });

        expect(yield* generate).toEqual({ created: [] });

        expect(yield* Boards.read("repo")).toEqual(existing);
        expect((yield* classicRows).map(({ record }) => record.archived)).toEqual([true]);
        expect(yield* stageWorkflowCount).toBe(0);
      }),
    ),
  );

  it.effect("creates nothing new when it runs again", () =>
    withDatabase(
      Effect.gen(function* () {
        yield* insertClassic({ workflowId: "w-a", name: "Implement", createdAt: "2026-01-01" });
        yield* generate;
        const first = yield* readBoard("repo");

        expect(yield* generate).toEqual({ created: [] });

        expect(yield* readBoard("repo")).toEqual(first);
        expect((yield* classicRows).map(({ revision }) => revision)).toEqual([2]);
        expect(yield* stageWorkflowCount).toBe(1);
      }),
    ),
  );

  it.effect("creates one board when two runs race", () =>
    withDatabase(
      Effect.gen(function* () {
        yield* insertClassic({ workflowId: "w-a", name: "Implement", createdAt: "2026-01-01" });
        const sql = (yield* RelayDb).$client;
        const locked = yield* Deferred.make<void>();
        const holder = yield* Effect.forkChild(
          sql.withTransaction(
            Effect.gen(function* () {
              yield* sql`SELECT 1 FROM relay_repository_workflows FOR UPDATE`;
              yield* Deferred.succeed(locked, undefined);
              yield* awaitUntil(sql, bothRunsWaiting);
            }),
          ),
        );
        yield* Deferred.await(locked);

        const runs = yield* Effect.all([generate, generate], { concurrency: "unbounded" });
        yield* Fiber.join(holder);

        expect(runs.flatMap(({ created }) => created)).toEqual(["repo"]);
        expect((yield* readBoard("repo")).stages).toHaveLength(3);
        expect(yield* stageWorkflowCount).toBe(1);
        expect((yield* classicRows).map(({ revision }) => revision)).toEqual([2]);
      }),
    ),
  );

  it.effect("prefills intake from the first entered-status trigger and leaves it off", () =>
    withDatabase(
      Effect.gen(function* () {
        yield* createConnection();
        const sql = (yield* RelayDb).$client;
        yield* sql`INSERT INTO relay_workflow_repository_grants
          (grant_id, connection_id, organization_id, repository_id, generation, created_at)
          VALUES ('grant', 'connection', 'org', 'repo', 1, '2026')`;
        yield* insertClassic({
          workflowId: "w-a",
          name: "Triage",
          createdAt: "2026-01-01",
          automation: { enabled: true, trigger: { ...trigger, event: "issue_created" } },
        });
        yield* insertClassic({
          workflowId: "w-b",
          name: "Implement",
          createdAt: "2026-01-02",
          automation: enteredStatus("ready"),
        });
        yield* insertClassic({
          workflowId: "w-c",
          name: "Release",
          createdAt: "2026-01-03",
          automation: enteredStatus("shipping", false),
        });

        yield* generate;

        expect((yield* readBoard("repo")).intake).toEqual({
          enabled: false,
          grantId: "grant",
          teamId: "team",
          stateId: "ready",
          labelIds: ["agent"],
          inProgressStateId: "doing",
          workspaceId: "workspace",
          effectiveAfter: null,
          backfill: null,
          needsGrant: false,
        });
      }),
    ),
  );

  it.effect("archives every classic workflow with its automation off", () =>
    withDatabase(
      Effect.gen(function* () {
        yield* insertClassic({
          workflowId: "w-a",
          name: "Implement",
          createdAt: "2026-01-01",
          automation: enteredStatus("ready"),
        });
        yield* insertClassic({
          workflowId: "w-b",
          name: "Local",
          createdAt: "2026-01-02",
          target: machine,
          automation: enteredStatus("local"),
        });
        yield* insertClassic({
          workflowId: "w-c",
          name: "Retired",
          createdAt: "2026-01-03",
          archived: true,
        });

        yield* generate;

        const rows = yield* classicRows;
        expect(rows).toMatchObject([
          { workflowId: "w-a", revision: 2, automationEnabled: false },
          { workflowId: "w-b", revision: 2, automationEnabled: false },
          { workflowId: "w-c", revision: 1, automationEnabled: false },
        ]);
        expect(rows.map(({ record }) => [record.archived, record.automation?.enabled])).toEqual([
          [true, false],
          [true, false],
          [true, undefined],
        ]);
        expect(rows[0]?.record).toMatchObject({ revision: 2, definition: { name: "Implement" } });
        expect(stageNames(yield* readBoard("repo"))).toEqual(["Todo", "Implement", "Done"]);
      }),
    ),
  );
});

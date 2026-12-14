import { describe, expect, it } from "@effect/vitest";
import { ProviderInstanceId, type WorkflowOrigin } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import type { SqlError } from "effect/unstable/sql/SqlError";
import { RelayDb } from "../db.ts";
import { make as makeWorkflows, type WorkflowJobRecord } from "../jobs/Workflows.ts";
import { insertStageJob, prepareStageJob, type StageJobRequest } from "./StageJobs.ts";
import { activeVisit, issue, openCard, resave, setupBoard } from "./test-board.ts";
import { databaseUrl, withDatabase } from "./test-fixture.ts";
import { vmSettings, withStages } from "./test-stage.ts";

const timestamp = "2026-12-03T10:00:00.000Z";
const databaseMessage = (error: SqlError) =>
  error.reason.cause instanceof Error ? error.reason.cause.message : "";
const row = (
  jobId: string,
  origin: WorkflowOrigin,
  requiredProtocol: 8 | 9 | 10,
): WorkflowJobRecord => ({
  jobId,
  repositoryId: "repo",
  organizationId: "org",
  submitterUserId: origin.kind === "manual" ? origin.userId : null,
  repositoryCanonicalKey: null,
  status: "queued",
  revision: 0,
  leaseUntil: null,
  pendingControl: null,
  checkedAt: timestamp,
  createdAt: timestamp,
  record: {
    jobId,
    repositoryId: "repo",
    workflowId: "workflow",
    runtime: null,
    instruction: "Work the card",
    status: "queued",
    detail: null,
    workflow: null,
    progress: null,
    origin,
    requiredProtocol,
    ...(origin.kind === "board"
      ? {
          board: {
            issueKey: "ENG-1",
            routes: [{ stageId: "done", name: "Done", description: "", isDefault: true }],
          },
        }
      : {}),
    createdAt: timestamp,
    updatedAt: timestamp,
  },
});
const ids = { organizationId: "org", repositoryId: "repo", workflowId: "workflow" };
const automation: WorkflowOrigin = {
  kind: "automation",
  ...ids,
  source: {
    provider: "linear",
    applicationId: "app",
    workspaceId: "workspace",
    connectionId: "connection",
    grantId: "grant",
  },
  occurrenceId: "occurrence",
};
const board: WorkflowOrigin = {
  kind: "board",
  ...ids,
  boardId: "board",
  cardId: "card",
  visitId: "visit",
};

const stageRequest = Effect.gen(function* () {
  const { board, implement, done } = yield* setupBoard;
  const card = yield* openCard("1");
  const request: StageJobRequest = {
    organizationId: "org",
    repositoryId: "repo",
    boardId: board.boardId,
    cardId: card.cardId,
    visitId: activeVisit(card),
    stageId: implement.stageId,
    issue: issue("1"),
    routes: [{ stageId: done.stageId, name: "Done", description: "Finished.", isDefault: true }],
    instruction: "ENG-1: Issue 1",
  };
  return { board, implement, done, request };
});

const admit = Effect.fnUntraced(function* (request: StageJobRequest) {
  const prepared = yield* prepareStageJob(request);
  if (prepared.kind !== "prepared") return prepared;
  const sql = (yield* RelayDb).$client;
  return yield* sql.withTransaction(insertStageJob(sql, request, prepared));
});

const claudeModel = {
  slug: "claude-fable-5-2",
  name: "Fable",
  isCustom: false,
  capabilities: null,
};
const claudeSettings = {
  ...vmSettings,
  workflowModelCatalog: {
    ...vmSettings.workflowModelCatalog!,
    claude: { defaultModel: claudeModel.slug, models: [claudeModel] },
  },
};
const claudeStep = {
  id: "work",
  kind: "agent",
  title: "Work",
  instruction: "Do the work",
  modelSelection: { instanceId: ProviderInstanceId.make("claudeAgent"), model: claudeModel.slug },
} as const;

const jobCount = Effect.gen(function* () {
  const sql = (yield* RelayDb).$client;
  const [row] = yield* sql<{
    count: number;
  }>`SELECT count(*)::int AS count FROM relay_workflow_jobs`;
  return row?.count;
});

describe.skipIf(!databaseUrl)("stage jobs (PostgreSQL)", () => {
  it.effect("admits a queued board job for the stage's private workflow without a user", () =>
    withStages(
      Effect.gen(function* () {
        const { board, implement, request } = yield* stageRequest;
        const admitted = yield* admit(request);
        if (admitted.kind !== "admitted")
          throw new Error(`Expected admission, got ${admitted.kind}`);
        const sql = (yield* RelayDb).$client;
        const [stored] = yield* sql<{
          submitter: string | null;
          record: WorkflowJobRecord["record"];
        }>`
          SELECT submitter_user_id AS submitter, record FROM relay_workflow_jobs
          WHERE job_id=${admitted.job.jobId}`;
        const [privateWorkflow] = yield* sql<{ workflowId: string }>`
          SELECT workflow_id AS "workflowId" FROM relay_repository_workflows
          WHERE board_stage_id=${implement.stageId}`;
        expect(stored?.submitter).toBeNull();
        expect(stored?.record).toMatchObject({
          workflowId: privateWorkflow?.workflowId,
          status: "queued",
          queueReason: { code: "vm_waiting_capacity", retryAt: null },
          requiredProtocol: 10,
          vmAdmission: { codexConnectionId: "codex" },
          instruction: "ENG-1: Issue 1",
          board: { issueKey: "ENG-1", routes: request.routes },
          origin: {
            kind: "board",
            organizationId: "org",
            repositoryId: "repo",
            workflowId: privateWorkflow?.workflowId,
            boardId: board.boardId,
            cardId: request.cardId,
            visitId: request.visitId,
          },
        });
      }),
    ),
  );

  it.effect("refuses a board job it cannot run and leaves no job behind", () =>
    withStages(
      Effect.gen(function* () {
        const { request, done } = yield* stageRequest;
        const sql = (yield* RelayDb).$client;
        const refusal = (effect = admit(request)) =>
          effect.pipe(
            Effect.map((outcome) => (outcome.kind === "refused" ? outcome.reason : outcome.kind)),
          );
        expect(yield* refusal(admit({ ...request, stageId: done.stageId }))).toBe(
          "This stage has no steps to run.",
        );
        yield* sql`INSERT INTO relay_thread_vm_policies (organization_id, max_running_workflow_vms)
          VALUES ('org', 0)`;
        expect(yield* refusal()).toContain("Workflow VMs are disabled.");
        yield* sql`DELETE FROM relay_thread_vm_policies`;
        yield* sql`UPDATE relay_codex_vm_connections SET status='disconnected'`;
        expect(yield* refusal()).toBe("Connect Codex for this organization before stages can run.");
        yield* sql`UPDATE relay_codex_vm_connections SET status='connected'`;
        yield* sql`DELETE FROM relay_repository_aliases`;
        expect(yield* refusal()).toBe(
          "Set one GitHub repository URL owned by the connected GitHub account.",
        );
        expect(yield* jobCount).toBe(0);
      }),
    ),
  );

  it.effect("refuses when VMs are off or the build lacks the stage's model", () =>
    Effect.gen(function* () {
      const refusal = Effect.gen(function* () {
        const { request } = yield* stageRequest;
        const outcome = yield* admit(request);
        expect(yield* jobCount).toBe(0);
        return outcome.kind === "refused" ? outcome.reason : outcome.kind;
      });
      expect(yield* withStages(refusal, { ...vmSettings, workflowExecutionEnabled: false })).toBe(
        "Workflow VMs are not available on this relay yet.",
      );
      expect(yield* withStages(refusal, null)).toBe(
        "Workflow VMs are not available on this relay yet.",
      );
      expect(
        yield* withStages(refusal, {
          ...vmSettings,
          workflowModelCatalog: { defaultModel: "other", models: [] },
        }),
      ).toBe("The workflow VM build does not support the managed default Codex model.");
    }),
  );

  it.effect("a Claude stage waits for Claude for VMs and pins it on the job", () =>
    withStages(
      Effect.gen(function* () {
        const { board, implement, done, request } = yield* stageRequest;
        const [todo] = board.stages;
        if (!todo) throw new Error("The board has a landing stage.");
        yield* resave(board, [todo, { ...implement, steps: [claudeStep] }, done], todo.stageId);
        const sql = (yield* RelayDb).$client;
        const outcome = yield* admit(request);
        expect(outcome.kind === "refused" && outcome.reason).toBe(
          "Connect Claude for VMs for this organization before Claude stages can run.",
        );
        yield* sql`INSERT INTO relay_claude_vm_gateways
            (organization_id,status,error_code,base_url,token_sealed,token_hint,updated_at)
          VALUES ('org','failing','unreachable','https://gateway.test','sealed','hint','2026')`;
        const prepared = yield* prepareStageJob(request);
        if (prepared.kind !== "prepared") throw new Error("A failing gateway still admits.");
        yield* sql`UPDATE relay_claude_vm_gateways SET status='disconnected',error_code=NULL,
          base_url=NULL,token_sealed=NULL,token_hint=NULL`;
        expect((yield* sql.withTransaction(insertStageJob(sql, request, prepared))).kind).toBe(
          "retry",
        );
        expect(yield* jobCount).toBe(0);
        yield* sql`UPDATE relay_claude_vm_gateways SET status='connected',
          base_url='https://gateway.test',token_sealed='sealed',token_hint='hint'`;
        const admitted = yield* admit(request);
        if (admitted.kind !== "admitted")
          throw new Error(`Expected admission, got ${admitted.kind}`);
        expect(admitted.job.record.vmAdmission).toEqual({
          codexConnectionId: "codex",
          claude: true,
        });
      }),
      claudeSettings,
    ),
  );

  it.effect("retries later when the stage changed meanwhile", () =>
    withStages(
      Effect.gen(function* () {
        const { board, implement, done, request } = yield* stageRequest;
        const prepared = yield* prepareStageJob(request);
        if (prepared.kind !== "prepared") throw new Error("The stage can be prepared.");
        const [todo] = board.stages;
        if (!todo) throw new Error("The board has a landing stage.");
        yield* resave(
          board,
          [
            todo,
            { ...implement, steps: implement.steps.map((step) => ({ ...step, title: "Rework" })) },
            done,
          ],
          todo.stageId,
        );
        const sql = (yield* RelayDb).$client;
        expect((yield* sql.withTransaction(insertStageJob(sql, request, prepared))).kind).toBe(
          "retry",
        );
        expect(yield* jobCount).toBe(0);
      }),
    ),
  );

  it.effect("the job origin check accepts board jobs and keeps refusing malformed ones", () =>
    withDatabase(
      Effect.gen(function* () {
        const workflows = yield* makeWorkflows;
        const sql = (yield* RelayDb).$client;
        yield* workflows.createJob(row("manual", { kind: "manual", userId: "author" }, 9));
        yield* workflows.createJob(row("automation", automation, 9));
        yield* workflows.createJob(row("automation-next", automation, 10));
        yield* workflows.createJob(row("board", board, 10));
        const refused = (submitter: string, record: string) =>
          sql
            .unsafe(`INSERT INTO relay_workflow_jobs (job_id, repository_id, organization_id,
                submitter_user_id, repository_canonical_key, status, record, revision, created_at,
                checked_at)
              SELECT 'copy', repository_id, organization_id, ${submitter}, repository_canonical_key,
                status, ${record}, revision, created_at, checked_at
              FROM relay_workflow_jobs WHERE job_id='board'`)
            .pipe(Effect.flip);
        for (const [submitter, record] of [
          ["NULL", `jsonb_set(record,'{origin,cardId}','"  "')`],
          ["NULL", `jsonb_set(record,'{origin,visitId}','null')`],
          ["NULL", `jsonb_set(record,'{origin,repositoryId}','"repo-2"')`],
          ["NULL", `jsonb_set(record,'{requiredProtocol}','9')`],
          ["'author'", "record"],
        ] as const)
          expect(databaseMessage(yield* refused(submitter, record))).toContain(
            '"workflow_job_origin"',
          );
        const kinds = yield* sql<{ jobId: string }>`
          SELECT job_id AS "jobId" FROM relay_workflow_jobs ORDER BY job_id`;
        expect(kinds.map(({ jobId }) => jobId)).toEqual([
          "automation",
          "automation-next",
          "board",
          "manual",
        ]);
      }),
    ),
  );
});

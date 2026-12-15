import type { PgClient } from "@effect/sql-pg/PgClient";
import type { BoardIssue } from "@t3tools/contracts/boards";
import {
  type RepositoryWorkflow,
  type RespondToWorkflowJob,
  type WorkflowStageRoute,
  WorkflowInvalidError,
  isTerminalWorkflowJob,
  workflowCommitSubjectStartIssue,
} from "@t3tools/contracts/workflows";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Struct from "effect/Struct";
import { RelayDb } from "../db.ts";
import { lockWorkflowVmCheckpoint } from "../jobs/WorkflowVmCheckpoint.ts";
import { type WorkflowJobRecord, Workflows } from "../jobs/Workflows.ts";
import { vmWorkflowDefinitionIssue } from "../jobs/WorkflowTarget.ts";
import { workflowStepsUseClaude } from "../jobs/WorkflowVmClaude.ts";
import {
  recheckWorkflowVmGitHub,
  selectWorkflowVmGitHubBinding,
} from "../jobs/WorkflowVmGithub.ts";
import { GithubApp } from "../tenancy/GithubApp.ts";
import { ThreadVmRuntimeConfiguration } from "../threads/ThreadVmRuntimeConfiguration.ts";
import { lockWorkflowVmOrganization } from "../threads/WorkflowVmPolicyLock.ts";
import { newId, now } from "./BoardStore.ts";

export const BOARD_JOB_PROTOCOL = 10;

export type StageJobRequest = {
  readonly organizationId: string;
  readonly repositoryId: string;
  readonly boardId: string;
  readonly cardId: string;
  readonly visitId: string;
  readonly stageId: string;
  readonly issue: BoardIssue;
  readonly routes: ReadonlyArray<WorkflowStageRoute>;
  readonly instruction: string;
};

type PreparedStageJob = {
  readonly kind: "prepared";
  readonly workflow: RepositoryWorkflow;
  readonly codexConnectionId: string;
  readonly claude: boolean;
  readonly github: Effect.Success<ReturnType<typeof selectWorkflowVmGitHubBinding>>;
};
type Refused = { readonly kind: "refused"; readonly reason: string };
type Retry = { readonly kind: "retry" };
type Admitted = { readonly kind: "admitted"; readonly job: WorkflowJobRecord };

const refused = (reason: string): Refused => ({ kind: "refused", reason });
const retry: Retry = { kind: "retry" };

const stageWorkflow = Effect.fnUntraced(function* (sql: PgClient, stageId: string, lock: boolean) {
  const [row] = yield* sql<{ record: RepositoryWorkflow }>`
    SELECT record FROM relay_repository_workflows WHERE board_stage_id=${stageId}
    ${lock ? sql`FOR SHARE` : sql``}`;
  return row && !row.record.archived ? row.record : null;
});

const definitionIssue = Effect.fnUntraced(function* (
  workflow: RepositoryWorkflow,
  issueKey: string,
) {
  const { settings } = yield* ThreadVmRuntimeConfiguration;
  if (settings?.workflowExecutionEnabled !== true)
    return "Workflow VMs are not available on this relay yet.";
  if (!settings.workflowModelCatalog)
    return "Verify the workflow VM build and its models before stages can run.";
  const { target, steps } = workflow.definition;
  if (target.kind !== "vm") return "This stage's workflow does not run on a VM.";
  return (
    vmWorkflowDefinitionIssue(target.baseBranch, steps, settings.workflowModelCatalog) ??
    workflowCommitSubjectStartIssue(workflow.definition, issueKey)
  );
});

export const prepareStageJob = Effect.fn("StageJobs.prepare")(
  function* (request: StageJobRequest) {
    const sql = (yield* RelayDb).$client;
    const workflow = yield* stageWorkflow(sql, request.stageId, false);
    if (!workflow) return refused("This stage has no steps to run.");
    const issue = yield* definitionIssue(workflow, request.issue.identifier);
    if (issue) return refused(issue);
    const store = yield* Workflows;
    yield* store.requireWorkflowVmLimit(request.organizationId);
    const codex = yield* store.getWorkflowVmCodexConnection(request.organizationId);
    if (codex?.status !== "connected")
      return refused("Connect Codex for this organization before stages can run.");
    const claude = workflowStepsUseClaude(workflow.definition.steps);
    if (claude && !(yield* store.getClaudeVmGatewayReady(request.organizationId)))
      return refused("Connect Claude for VMs for this organization before Claude stages can run.");
    if (Option.isNone(yield* Effect.serviceOption(GithubApp)))
      return refused(
        "Ask your Launchpad operator to configure the GitHub App before stages can run.",
      );
    const github = yield* selectWorkflowVmGitHubBinding(sql, request, false);
    return {
      kind: "prepared",
      workflow,
      codexConnectionId: codex.connectionId,
      claude,
      github,
    } satisfies PreparedStageJob;
  },
  Effect.catchTag("WorkflowInvalidError", (error) => Effect.succeed(refused(error.message))),
);

const stageJobRow = Effect.fnUntraced(function* (
  request: StageJobRequest,
  prepared: PreparedStageJob,
) {
  const jobId = yield* newId;
  const timestamp = yield* now;
  const { organizationId, repositoryId, boardId, cardId, visitId } = request;
  const workflowId = prepared.workflow.workflowId;
  const sql = (yield* RelayDb).$client;
  const [source] = yield* sql<{
    connectionId: string;
    applicationId: string;
    workspaceId: string;
    grantId: string;
    grantGeneration: number;
  }>`SELECT c.connection_id AS "connectionId", c.application_id AS "applicationId",
      c.workspace_id AS "workspaceId", g.grant_id AS "grantId", g.generation AS "grantGeneration"
    FROM relay_boards b
    JOIN relay_workflow_repository_grants g ON g.grant_id=b.intake->>'grantId'
      AND g.repository_id=b.repository_id AND g.organization_id=b.organization_id
    JOIN relay_workflow_connections c ON c.connection_id=g.connection_id
      AND c.organization_id=g.organization_id AND c.workspace_id=b.intake->>'workspaceId'
    WHERE b.board_id=${boardId} AND b.repository_id=${repositoryId}
      AND b.organization_id=${organizationId} AND c.workspace_id=${request.issue.workspaceId}`;
  return {
    jobId,
    repositoryId,
    organizationId,
    submitterUserId: null,
    repositoryCanonicalKey: prepared.github.canonicalKey,
    status: "queued",
    revision: 0,
    leaseUntil: null,
    pendingControl: null,
    checkedAt: timestamp,
    createdAt: timestamp,
    record: {
      jobId,
      repositoryId,
      workflowId,
      runtime: null,
      instruction: request.instruction,
      status: "queued",
      detail: "Waiting for a VM slot.",
      queueReason: { code: "vm_waiting_capacity", retryAt: null },
      workflow: null,
      progress: null,
      origin: { kind: "board", organizationId, repositoryId, workflowId, boardId, cardId, visitId },
      board: {
        issueKey: request.issue.identifier,
        routes: request.routes,
        ...(source ? { source: { ...source, issueId: request.issue.issueId } } : {}),
      },
      requiredProtocol: BOARD_JOB_PROTOCOL,
      vmAdmission: {
        codexConnectionId: prepared.codexConnectionId,
        ...(prepared.claude ? { claude: true } : {}),
      },
      createdAt: timestamp,
      updatedAt: timestamp,
    },
  } satisfies WorkflowJobRecord;
});

export const insertStageJob = Effect.fn("StageJobs.insert")(function* (
  sql: PgClient,
  request: StageJobRequest,
  prepared: PreparedStageJob,
) {
  yield* lockWorkflowVmOrganization(sql, request.organizationId);
  const current = yield* stageWorkflow(sql, request.stageId, true);
  if (current?.revision !== prepared.workflow.revision) return retry;
  const store = yield* Workflows;
  const codex = yield* store.getWorkflowVmCodexConnection(request.organizationId, true);
  if (codex?.status !== "connected" || codex.connectionId !== prepared.codexConnectionId)
    return retry;
  if (prepared.claude && !(yield* store.getClaudeVmGatewayReady(request.organizationId, true)))
    return retry;
  const row = yield* stageJobRow(request, prepared);
  const bound = yield* recheckWorkflowVmGitHub(sql, row, prepared.github).pipe(
    Effect.as(true),
    Effect.catchTag("WorkflowInvalidError", () => Effect.succeed(false)),
  );
  if (!bound) return retry;
  yield* store.createJob(row);
  return { kind: "admitted", job: row } satisfies Admitted;
});

const supersededCheckpoint = (pending: WorkflowJobRecord["pendingControl"]) =>
  pending?.responseId && pending.checkpointDispatch
    ? {
        supersededCheckpoint: {
          responseId: pending.responseId,
          userId: pending.userId,
          response: pending.response,
          dispatch: pending.checkpointDispatch,
        },
      }
    : {};

type BoardCanceller = { readonly userId: string; readonly detail: string };

const cancelLocked = Effect.fnUntraced(function* (
  row: WorkflowJobRecord,
  requester: BoardCanceller,
) {
  const { progress } = row.record;
  return yield* (yield* Workflows).updateJob(
    row,
    {
      ...row.record,
      status: "cancelling",
      detail: requester.detail,
      pendingManualControl: null,
      progress: progress ? { ...progress, approvalPending: false, retryableApproval: false } : null,
      updatedAt: yield* now,
    },
    {
      userId: requester.userId,
      response: { operation: "cancel" },
      authority: "board",
      ...supersededCheckpoint(row.pendingControl),
    },
    row.record.runtime?.kind !== "vm",
  );
});

export const cancelBoardJob = Effect.fn("StageJobs.cancel")(function* (
  sql: PgClient,
  jobId: string,
  requester: BoardCanceller,
) {
  const row = yield* lockWorkflowVmCheckpoint(sql, jobId);
  if (
    !row ||
    row.record.origin?.kind !== "board" ||
    row.status === "cancelling" ||
    isTerminalWorkflowJob(row.status)
  )
    return row;
  return yield* cancelLocked(row, requester);
});

export const cancelUnstartedBoardJob = Effect.fn("StageJobs.cancelUnstarted")(function* (
  sql: PgClient,
  jobId: string,
  requester: BoardCanceller,
) {
  const row = yield* lockWorkflowVmCheckpoint(sql, jobId);
  if (row?.record.origin?.kind !== "board" || row.status !== "queued" || row.record.runtime)
    return false;
  yield* cancelLocked(row, requester);
  return true;
});

export const approvedRouteOf = (response: typeof RespondToWorkflowJob.Type) =>
  response.operation === "approve" ? response.routeStageId : undefined;

export const withoutApprovedRoute = (response: typeof RespondToWorkflowJob.Type) =>
  response.operation === "approve" ? Struct.omit(response, ["routeStageId"]) : response;

export const recordBoardApproval = Effect.fn("StageJobs.recordApproval")(function* (
  sql: PgClient,
  job: Pick<WorkflowJobRecord, "jobId" | "record">,
  routeStageId: string | undefined,
) {
  const origin = job.record.origin;
  if (origin?.kind !== "board") return;
  if (routeStageId !== undefined) {
    const [route] = yield* sql<{ stageId: string }>`
      SELECT t.stage_id AS "stageId" FROM relay_board_stage_visits v
      JOIN relay_board_stages s ON s.stage_id=v.stage_id
      JOIN relay_board_stages t ON t.stage_id=${routeStageId} AND t.board_id=s.board_id
        AND t.removed_at IS NULL
      WHERE v.visit_id=${origin.visitId}
        AND s.record->'routes' @> jsonb_build_array(${routeStageId}::text)`;
    if (!route)
      return yield* new WorkflowInvalidError({
        message: "That route is not one of this stage's routes.",
      });
  }
  yield* sql`UPDATE relay_board_stage_visits SET approved_route_stage_id=${routeStageId ?? null}
    WHERE visit_id=${origin.visitId} AND left_at IS NULL AND job_ids ->> -1 = ${job.jobId}`;
});

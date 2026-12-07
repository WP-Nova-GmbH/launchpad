import type { PgClient } from "@effect/sql-pg/PgClient";
import {
  BOARD_MAX_STAGES,
  boardDefinitionError,
  type BoardDefinition,
  type BoardLeftOutWorkflow,
  type BoardStage,
} from "@t3tools/contracts/boards";
import type { RepositoryWorkflow, WorkflowVmModelCatalog } from "@t3tools/contracts/workflows";
import { normalizeStoredWorkflow } from "@t3tools/shared/workflowStorage";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { vmWorkflowDefinitionIssue } from "../jobs/WorkflowTarget.ts";
import type { BoardIntakeRecord } from "../persistence/boardSchema.ts";
import { ThreadVmRuntimeConfiguration } from "../threads/ThreadVmRuntimeConfiguration.ts";
import { emptyDefinition } from "./Boards.ts";
import {
  type BoardScope,
  inTransaction,
  insertStages,
  loadBoard,
  newId,
  now,
  syncStageWorkflows,
  withSql,
} from "./BoardStore.ts";

type PendingRepository = { readonly repositoryId: string; readonly organizationId: string | null };
type ClassicRow = { readonly workflowId: string; readonly record: unknown };

const StoredEnteredStatusAutomation = Schema.Struct({
  trigger: Schema.Struct({
    event: Schema.Literal("entered_status"),
    grantId: Schema.String,
    teamId: Schema.String,
    stateId: Schema.String,
    labelIds: Schema.Array(Schema.String),
  }),
  statusUpdates: Schema.optional(Schema.Struct({ inProgressStateId: Schema.String })),
});
const decodeEnteredStatus = Schema.decodeUnknownOption(StoredEnteredStatusAutomation);
const StoredAutomation = Schema.Struct({ automation: Schema.Unknown });
const decodeStoredAutomation = Schema.decodeUnknownOption(StoredAutomation);

type VmWorkflow = {
  readonly workflow: RepositoryWorkflow;
  readonly baseBranch: string | null;
  readonly enteredStatus: typeof StoredEnteredStatusAutomation.Type | null;
};
type GeneratedBoard = {
  readonly definition: BoardDefinition;
  readonly leftOut: ReadonlyArray<BoardLeftOutWorkflow>;
};

const STAGE_NAME_LIMIT = 120;
const stageLimitReason = `A board can have at most ${BOARD_MAX_STAGES} stages.`;

const catalogOrder = (left: VmWorkflow, right: VmWorkflow) => {
  const a = left.workflow;
  const b = right.workflow;
  if (a.createdAt !== b.createdAt) return a.createdAt < b.createdAt ? -1 : 1;
  return a.workflowId < b.workflowId ? -1 : a.workflowId > b.workflowId ? 1 : 0;
};

const uniqueName = (name: string, taken: Set<string>) => {
  for (let copy = 1; ; copy++) {
    const suffix = copy === 1 ? "" : ` ${copy}`;
    const candidate = name.slice(0, STAGE_NAME_LIMIT - suffix.length) + suffix;
    if (taken.has(candidate.toLowerCase())) continue;
    taken.add(candidate.toLowerCase());
    return candidate;
  }
};

const mostCommonBranch = (workflows: ReadonlyArray<VmWorkflow>) => {
  const counts = new Map<string | null, number>();
  for (const { baseBranch } of workflows) counts.set(baseBranch, (counts.get(baseBranch) ?? 0) + 1);
  let chosen: string | null = null;
  let chosenCount = 0;
  for (const [branch, count] of counts)
    if (count > chosenCount) {
      chosen = branch;
      chosenCount = count;
    }
  return chosen;
};

const readVmWorkflows = Effect.fnUntraced(function* (rows: ReadonlyArray<ClassicRow>) {
  const workflows: Array<VmWorkflow> = [];
  for (const { record } of rows) {
    const workflow = yield* Effect.try(() => normalizeStoredWorkflow(record)).pipe(
      Effect.orElseSucceed(() => null),
    );
    if (workflow?.definition.target.kind === "vm")
      workflows.push({
        workflow,
        baseBranch: workflow.definition.target.baseBranch,
        enteredStatus: decodeStoredAutomation(record).pipe(
          Option.flatMap(({ automation }) => decodeEnteredStatus(automation)),
          Option.getOrNull,
        ),
      });
  }
  return workflows.sort(catalogOrder);
});

const routed = (
  stages: ReadonlyArray<Omit<BoardStage, "routes" | "defaultRoute">>,
  doneStageId: string,
): ReadonlyArray<BoardStage> =>
  stages.map((stage, index) => {
    const next = stages[index + 1]?.stageId ?? doneStageId;
    return {
      ...stage,
      routes: next === doneStageId ? [next] : [next, doneStageId],
      defaultRoute: next,
    };
  });

const generatedBoard = Effect.fnUntraced(function* (
  workflows: ReadonlyArray<VmWorkflow>,
  catalog: WorkflowVmModelCatalog | null,
) {
  const [todo, done] = (yield* emptyDefinition).stages;
  if (!todo || !done) return yield* Effect.die(new Error("An empty board has Todo and Done."));
  const taken = new Set([todo.name.toLowerCase(), done.name.toLowerCase()]);
  const leftOut: Array<BoardLeftOutWorkflow> = [];
  const kept: Array<Omit<BoardStage, "routes" | "defaultRoute">> = [];
  for (const { workflow } of workflows) {
    const { name, steps } = workflow.definition;
    const reason =
      vmWorkflowDefinitionIssue(null, steps, catalog) ??
      (kept.length >= BOARD_MAX_STAGES - 2 ? stageLimitReason : null);
    if (reason) leftOut.push({ name, reason });
    else
      kept.push({ stageId: yield* newId, name: uniqueName(name, taken), description: "", steps });
  }
  const branch = mostCommonBranch(workflows);
  const definition: BoardDefinition = {
    baseBranch: vmWorkflowDefinitionIssue(branch, [], catalog) === null ? branch : null,
    landingStageId: todo.stageId,
    stages: [todo, ...routed(kept, done.stageId), done],
  };
  const error = boardDefinitionError(definition);
  if (error) return yield* Effect.die(new Error(`A generated board is invalid: ${error}`));
  return { definition, leftOut } satisfies GeneratedBoard;
});

const prefilledIntake = Effect.fnUntraced(function* (
  sql: PgClient,
  scope: BoardScope,
  workflows: ReadonlyArray<VmWorkflow>,
) {
  for (const { enteredStatus } of workflows) {
    if (!enteredStatus) continue;
    const { trigger } = enteredStatus;
    const [grant] = yield* sql<{ workspaceId: string }>`
      SELECT c.workspace_id AS "workspaceId" FROM relay_workflow_repository_grants g
      JOIN relay_workflow_connections c ON c.connection_id=g.connection_id
      WHERE g.grant_id=${trigger.grantId} AND g.repository_id=${scope.repositoryId}
        AND g.organization_id=${scope.organizationId}`;
    if (!grant) return null;
    const inProgress = enteredStatus.statusUpdates?.inProgressStateId ?? null;
    return {
      enabled: false,
      grantId: trigger.grantId,
      teamId: trigger.teamId,
      stateId: trigger.stateId,
      labelIds: trigger.labelIds,
      inProgressStateId: inProgress === trigger.stateId ? null : inProgress,
      workspaceId: grant.workspaceId,
      effectiveAfter: null,
      backfill: null,
    } satisfies BoardIntakeRecord;
  }
  return null;
});

const insertGeneratedBoard = Effect.fnUntraced(function* (
  sql: PgClient,
  scope: BoardScope,
  workflows: ReadonlyArray<VmWorkflow>,
  catalog: WorkflowVmModelCatalog | null,
  timestamp: string,
) {
  const { definition, leftOut } = yield* generatedBoard(workflows, catalog);
  const intake = yield* prefilledIntake(sql, scope, workflows);
  const boardId = yield* newId;
  const inserted = yield* sql`
    INSERT INTO relay_boards (board_id, organization_id, repository_id, revision, base_branch,
      landing_stage_id, intake, left_out_workflows, created_at, updated_at)
    VALUES (${boardId}, ${scope.organizationId}, ${scope.repositoryId}, 1, ${definition.baseBranch},
      ${definition.landingStageId}, ${intake === null ? null : sql.json(intake)},
      ${leftOut.length === 0 ? null : sql.json(leftOut)}, ${timestamp}, ${timestamp})
    ON CONFLICT (repository_id) DO NOTHING RETURNING board_id`;
  if (inserted.length === 0) return false;
  yield* insertStages(sql, boardId, definition.stages);
  yield* syncStageWorkflows(sql, { boardId, ...scope }, definition, timestamp);
  return true;
});

const archiveClassicWorkflows = (
  sql: PgClient,
  workflowIds: ReadonlyArray<string>,
  timestamp: string,
) => sql`
  UPDATE relay_repository_workflows SET revision=revision + 1, automation_enabled=false,
    record=record || jsonb_build_object('archived', true, 'revision', revision + 1,
        'updatedAt', ${timestamp}::text)
      || CASE WHEN jsonb_typeof(record->'automation')='object'
        THEN jsonb_build_object('automation', (record->'automation') || '{"enabled":false}'::jsonb)
        ELSE '{}'::jsonb END
  WHERE workflow_id IN ${sql.in(workflowIds)}`;

const pinsModel = ({ workflow }: VmWorkflow) =>
  workflow.definition.steps.some((step) => step.kind === "agent" && step.modelSelection !== null);

const generateForRepository = Effect.fnUntraced(function* (
  repository: PendingRepository,
  catalog: WorkflowVmModelCatalog | null,
) {
  const timestamp = yield* now;
  const { repositoryId, organizationId } = repository;
  return yield* inTransaction((sql) =>
    Effect.gen(function* () {
      const rows = yield* sql<ClassicRow>`
        SELECT workflow_id AS "workflowId", record FROM relay_repository_workflows
        WHERE repository_id=${repositoryId} AND board_stage_id IS NULL
          AND record->>'archived' IS DISTINCT FROM 'true'
        ORDER BY workflow_id FOR UPDATE`;
      if (rows.length === 0) return false;
      const workflows = yield* readVmWorkflows(rows);
      const generating =
        organizationId !== null &&
        workflows.length > 0 &&
        (yield* loadBoard(sql, repositoryId)) === null;
      if (generating && catalog === null && workflows.some(pinsModel)) return false;
      const created =
        generating &&
        (yield* insertGeneratedBoard(
          sql,
          { organizationId, repositoryId },
          workflows,
          catalog,
          timestamp,
        ));
      yield* archiveClassicWorkflows(
        sql,
        rows.map(({ workflowId }) => workflowId),
        timestamp,
      );
      return created;
    }),
  );
});

export const generateBoards = Effect.fn("GenerateBoards.generate")(function* () {
  const { settings } = yield* ThreadVmRuntimeConfiguration;
  const catalog = settings?.workflowModelCatalog ?? null;
  const pending = yield* withSql(
    (sql) => sql<PendingRepository>`
      SELECT DISTINCT w.repository_id AS "repositoryId", r.organization_id AS "organizationId"
      FROM relay_repository_workflows w
      LEFT JOIN relay_repositories r ON r.repository_id=w.repository_id
      WHERE w.board_stage_id IS NULL AND w.record->>'archived' IS DISTINCT FROM 'true'
      ORDER BY w.repository_id`,
  );
  const created: Array<string> = [];
  for (const repository of pending) {
    const generated = yield* generateForRepository(repository, catalog).pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("A repository's board could not be generated.", cause).pipe(
          Effect.as(false),
        ),
      ),
    );
    if (generated) created.push(repository.repositoryId);
  }
  return { created };
});

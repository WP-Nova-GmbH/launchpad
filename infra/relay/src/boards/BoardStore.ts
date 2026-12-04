import type { PgClient } from "@effect/sql-pg/PgClient";
import type { Board, BoardDefinition, BoardStage } from "@t3tools/contracts/boards";
import { WorkflowDefinition, type RepositoryWorkflow } from "@t3tools/contracts/workflows";
import * as Crypto from "effect/Crypto";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type { SqlError } from "effect/unstable/sql/SqlError";
import { RelayDb } from "../db.ts";
import { WorkflowPersistenceError } from "../jobs/Workflows.ts";
import type { BoardIntakeRecord, BoardStageRecord } from "../persistence/boardSchema.ts";

export type BoardScope = { readonly organizationId: string; readonly repositoryId: string };

export const newId = Crypto.Crypto.pipe(
  Effect.flatMap((crypto) => crypto.randomUUIDv4),
  Effect.mapError((cause) => new WorkflowPersistenceError({ cause })),
);
export const now = DateTime.now.pipe(Effect.map(DateTime.formatIso));

export const toPersistenceError = (cause: unknown) => new WorkflowPersistenceError({ cause });

export const withSql = <A, E, R>(body: (sql: PgClient) => Effect.Effect<A, E | SqlError, R>) =>
  Effect.gen(function* () {
    return yield* body((yield* RelayDb).$client);
  }).pipe(Effect.catchTag("SqlError", toPersistenceError));

export const inTransaction = <A, E, R>(
  body: (sql: PgClient) => Effect.Effect<A, E | SqlError, R>,
) => withSql((sql) => sql.withTransaction(body(sql)));

export const inSnapshot = <A, E, R>(body: (sql: PgClient) => Effect.Effect<A, E | SqlError, R>) =>
  inTransaction((sql) =>
    sql`SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY`.pipe(Effect.andThen(body(sql))),
  );

type BoardRow = Omit<Board, "stages" | "intake" | "leftOutWorkflows"> & {
  readonly intake: BoardIntakeRecord | null;
  readonly needsGrant: boolean;
  readonly leftOutWorkflows: Board["leftOutWorkflows"] | null;
};

export const loadBoard = Effect.fnUntraced(function* (
  sql: PgClient,
  repositoryId: string,
  lock: "none" | "update" | "share" = "none",
) {
  const [row] = yield* sql<BoardRow>`
    SELECT board_id AS "boardId", organization_id AS "organizationId",
      repository_id AS "repositoryId", revision, base_branch AS "baseBranch",
      landing_stage_id AS "landingStageId", copied_from_repository_id AS "copiedFromRepositoryId",
      created_at AS "createdAt", updated_at AS "updatedAt", intake,
      left_out_workflows AS "leftOutWorkflows",
      NOT EXISTS (SELECT 1 FROM relay_workflow_repository_grants g
        WHERE g.grant_id=b.intake->>'grantId' AND g.repository_id=b.repository_id
          AND NOT g.revoked) AS "needsGrant"
    FROM relay_boards b WHERE repository_id=${repositoryId}
    ${lock === "update" ? sql`FOR UPDATE OF b` : lock === "share" ? sql`FOR SHARE OF b` : sql``}`;
  if (!row) return null;
  const { intake, needsGrant, leftOutWorkflows, ...board } = row;
  const stages = yield* sql<{ stageId: string; record: BoardStageRecord }>`
    SELECT stage_id AS "stageId", record FROM relay_board_stages
    WHERE board_id=${row.boardId} AND removed_at IS NULL ORDER BY position`;
  return {
    ...board,
    ...(leftOutWorkflows ? { leftOutWorkflows } : {}),
    intake: intake === null ? null : { ...intake, needsGrant },
    stages: stages.map(({ stageId, record }) => ({ stageId, ...record })),
  } satisfies Board;
});

export const insertStages = Effect.fnUntraced(function* (
  sql: PgClient,
  boardId: string,
  stages: ReadonlyArray<BoardStage>,
) {
  for (const [position, { stageId, ...record }] of stages.entries())
    yield* sql`INSERT INTO relay_board_stages (stage_id, board_id, position, record)
      VALUES (${stageId}, ${boardId}, ${position}, ${sql.json(record)})`;
});

const sameDefinition = Schema.toEquivalence(WorkflowDefinition);

type StageWorkflowRow = { workflowId: string; stageId: string; record: RepositoryWorkflow };

const rewriteStageWorkflow = (
  sql: PgClient,
  current: StageWorkflowRow,
  change: Pick<RepositoryWorkflow, "definition" | "archived">,
  timestamp: string,
) => {
  const record = {
    ...current.record,
    ...change,
    revision: current.record.revision + 1,
    updatedAt: timestamp,
  } satisfies RepositoryWorkflow;
  return sql`UPDATE relay_repository_workflows
    SET revision=${record.revision}, record=${sql.json(record)}
    WHERE workflow_id=${current.workflowId}`;
};

const archiveStageWorkflow = (sql: PgClient, current: StageWorkflowRow, timestamp: string) =>
  rewriteStageWorkflow(
    sql,
    current,
    { definition: current.record.definition, archived: true },
    timestamp,
  );

const insertStageWorkflow = Effect.fnUntraced(function* (
  sql: PgClient,
  board: Pick<Board, "organizationId" | "repositoryId">,
  stageId: string,
  definition: WorkflowDefinition,
  timestamp: string,
) {
  const workflowId = yield* newId;
  const record = {
    workflowId,
    organizationId: board.organizationId,
    repositoryId: board.repositoryId,
    revision: 1,
    definition,
    archived: false,
    createdAt: timestamp,
    updatedAt: timestamp,
  } satisfies RepositoryWorkflow;
  yield* sql`INSERT INTO relay_repository_workflows
      (workflow_id, repository_id, revision, record, board_stage_id)
    VALUES (${workflowId}, ${board.repositoryId}, 1, ${sql.json(record)}, ${stageId})`;
});

export const syncStageWorkflows = Effect.fnUntraced(function* (
  sql: PgClient,
  board: Pick<Board, "boardId" | "organizationId" | "repositoryId">,
  definition: BoardDefinition,
  timestamp: string,
) {
  const rows = yield* sql<StageWorkflowRow>`
    SELECT w.workflow_id AS "workflowId", w.board_stage_id AS "stageId", w.record
    FROM relay_repository_workflows w
    JOIN relay_board_stages s ON s.stage_id=w.board_stage_id
    WHERE s.board_id=${board.boardId}
    FOR UPDATE OF w`;
  const unclaimed = new Map(rows.map((row) => [row.stageId, row]));
  for (const stage of definition.stages) {
    const current = unclaimed.get(stage.stageId);
    unclaimed.delete(stage.stageId);
    if (stage.steps.length === 0) {
      if (current && !current.record.archived) yield* archiveStageWorkflow(sql, current, timestamp);
      continue;
    }
    const workflow: WorkflowDefinition = {
      name: stage.name,
      target: { kind: "vm", baseBranch: definition.baseBranch },
      steps: stage.steps,
    };
    if (!current) yield* insertStageWorkflow(sql, board, stage.stageId, workflow, timestamp);
    else if (current.record.archived || !sameDefinition(current.record.definition, workflow))
      yield* rewriteStageWorkflow(
        sql,
        current,
        { definition: workflow, archived: false },
        timestamp,
      );
  }
  for (const current of unclaimed.values())
    if (!current.record.archived) yield* archiveStageWorkflow(sql, current, timestamp);
});

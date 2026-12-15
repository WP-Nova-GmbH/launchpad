import type { PgClient } from "@effect/sql-pg/PgClient";
import type { BoardCard } from "@t3tools/contracts/boards";
import type { WorkflowRouteOutcome, WorkflowStep } from "@t3tools/contracts/workflows";
import * as Effect from "effect/Effect";
import { RelayDb } from "../db.ts";
import type { BoardStageRecord } from "../persistence/boardSchema.ts";
import * as BoardCards from "./BoardCards.ts";
import { sinceLastReset } from "./StageContext.ts";
import { decideRoute, type VisitHistoryEntry } from "./StageRoutes.ts";

const SETTLES_PER_SWEEP = 50;
const AGENT_STARTS_PER_SWEEP = 50;

type StepProgress = {
  readonly stepId: string;
  readonly route?: WorkflowRouteOutcome;
  readonly handoffNote?: string;
};

type EndedVisit = {
  readonly visitId: string;
  readonly jobId: string;
  readonly status: "done" | "failed" | "cancelled";
  readonly detail: string | null;
  readonly steps: ReadonlyArray<WorkflowStep> | null;
  readonly progress: ReadonlyArray<StepProgress> | null;
};

const endedVisits = (sql: PgClient) => sql<EndedVisit>`
  SELECT v.visit_id AS "visitId", j.job_id AS "jobId", j.status, j.record->>'detail' AS detail,
    j.record#>'{workflow,definition,steps}' AS steps, j.record#>'{progress,steps}' AS progress
  FROM relay_board_stage_visits v
  JOIN relay_board_cards c ON c.card_id=v.card_id
  JOIN relay_workflow_jobs j ON j.job_id=v.job_ids ->> -1
  WHERE v.left_at IS NULL AND c.state='open' AND j.status IN ('done', 'failed', 'cancelled')
    AND v.settled_job_id IS DISTINCT FROM j.job_id
  ORDER BY v.entered_at, v.visit_id
  LIMIT ${SETTLES_PER_SWEEP}`;

const lastAgentProgress = ({ steps, progress }: EndedVisit) => {
  const stepId = steps?.findLast((step) => step.kind === "agent")?.id;
  return stepId ? progress?.findLast((step) => step.stepId === stepId) : undefined;
};

const boardRouting = Effect.fnUntraced(function* (
  sql: PgClient,
  card: BoardCard,
  visit: BoardCards.SettlingVisit,
) {
  const stages = yield* sql<{ stageId: string; record: BoardStageRecord }>`
    SELECT stage_id AS "stageId", record FROM relay_board_stages
    WHERE board_id=${card.boardId} AND removed_at IS NULL`;
  const history = yield* sql<VisitHistoryEntry>`
    SELECT stage_id AS "stageId", entry FROM relay_board_stage_visits
    WHERE card_id=${card.cardId} AND ${sinceLastReset(sql, card.cardId)} ORDER BY sequence`;
  const current = stages.find((stage) => stage.stageId === visit.stageId)?.record;
  return {
    routes: current?.routes ?? [],
    defaultRoute: current?.defaultRoute ?? null,
    liveStages: new Map(stages.map((stage) => [stage.stageId, stage.record.name])),
    history,
  };
});

const endedStop = (ended: EndedVisit): BoardCards.VisitSettlement =>
  ended.status === "failed"
    ? {
        kind: "stop",
        reason: "job_failed",
        detail: ended.detail ?? "The stage's job failed.",
        note: null,
      }
    : {
        kind: "stop",
        reason: "job_cancelled",
        detail: ended.detail ?? "The stage's job was cancelled.",
        note: null,
      };

const settlement = (ended: EndedVisit) =>
  Effect.fnUntraced(function* (sql: PgClient, card: BoardCard, visit: BoardCards.SettlingVisit) {
    if (ended.status !== "done") return endedStop(ended);
    const agent = lastAgentProgress(ended);
    const decision = decideRoute({
      ...(yield* boardRouting(sql, card, visit)),
      approvedStageId: visit.approvedRouteStageId,
      agent: agent?.route ?? { kind: "none" },
    });
    return { ...decision, note: agent?.handoffNote ?? null };
  });

export const settleEndedJobs = Effect.fnUntraced(function* () {
  const settled: Array<string> = [];
  for (const ended of yield* endedVisits((yield* RelayDb).$client)) {
    const card = yield* BoardCards.settleVisitJob(
      ended.visitId,
      ended.jobId,
      settlement(ended),
    ).pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("A board stage job could not settle.", cause).pipe(Effect.as(null)),
      ),
    );
    if (card) settled.push(ended.jobId);
  }
  return settled;
});

const unmarkedAgentStarts = (sql: PgClient) => sql<{ cardId: string }>`
  SELECT c.card_id AS "cardId" FROM relay_board_cards c
  WHERE c.state='open' AND c.record->>'firstAgentStartedAt' IS NULL AND EXISTS (
    SELECT 1 FROM relay_board_stage_visits v
    JOIN relay_workflow_jobs j ON j.job_id IN (SELECT jsonb_array_elements_text(v.job_ids))
    CROSS JOIN LATERAL jsonb_array_elements(j.record#>'{progress,steps}') p
    JOIN LATERAL jsonb_array_elements(j.record#>'{workflow,definition,steps}') d
      ON d->>'id'=p->>'stepId'
    WHERE v.card_id=c.card_id AND v.entered_at >= c.opened_at AND d->>'kind'='agent'
      AND p->>'status' IN ('running', 'waiting', 'completed'))
  ORDER BY c.opened_at, c.card_id
  LIMIT ${AGENT_STARTS_PER_SWEEP}`;

export const markAgentStarts = Effect.fnUntraced(function* () {
  const marked: Array<string> = [];
  for (const { cardId } of yield* unmarkedAgentStarts((yield* RelayDb).$client)) {
    const result = yield* BoardCards.markAgentStarted(cardId).pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("A card's first agent start could not be recorded.", cause).pipe(
          Effect.as(null),
        ),
      ),
    );
    if (result?.first) marked.push(cardId);
  }
  return marked;
});

import type { PgClient } from "@effect/sql-pg/PgClient";
import type { BoardCard, BoardIssue } from "@t3tools/contracts/boards";
import { WorkflowConflictError, type WorkflowStageRoute } from "@t3tools/contracts/workflows";
import * as Effect from "effect/Effect";
import * as Semaphore from "effect/Semaphore";
import { RelayDb } from "../db.ts";
import { refreshWorkflowJob } from "../jobs/WorkflowDispatcher.ts";
import * as BoardCards from "./BoardCards.ts";
import { readStageInstruction } from "./StageContext.ts";
import { markAgentStarts, settleEndedJobs } from "./StageSettle.ts";
import {
  cancelBoardJob,
  cancelUnstartedBoardJob,
  insertStageJob,
  prepareStageJob,
  type StageJobRequest,
} from "./StageJobs.ts";

const OWED_RUNS_PER_SWEEP = 50;
const STEPLESS_STOPS_PER_SWEEP = 50;
const stepsRemoved = { userId: "board", detail: "The stage's steps were removed." };

type OwedRun = {
  readonly visitId: string;
  readonly cardId: string;
  readonly boardId: string;
  readonly organizationId: string;
  readonly repositoryId: string;
  readonly stageId: string;
  readonly issue: BoardIssue;
};

const owedRuns = (sql: PgClient) => sql<OwedRun>`
  SELECT v.visit_id AS "visitId", c.card_id AS "cardId", c.board_id AS "boardId",
    c.organization_id AS "organizationId", c.repository_id AS "repositoryId",
    v.stage_id AS "stageId", c.record->'issue' AS issue
  FROM relay_board_stage_visits v
  JOIN relay_board_cards c ON c.card_id=v.card_id
  JOIN relay_board_stages s ON s.stage_id=v.stage_id
  WHERE v.left_at IS NULL AND v.run_requested AND c.state='open' AND c.record->>'stop' IS NULL
    AND s.removed_at IS NULL AND jsonb_array_length(s.record->'steps') > 0
  ORDER BY v.entered_at, v.visit_id
  LIMIT ${OWED_RUNS_PER_SWEEP}`;

const stageRoutes = (sql: PgClient, boardId: string, stageId: string) =>
  sql<WorkflowStageRoute>`
    SELECT t.stage_id AS "stageId", t.record->>'name' AS name,
      t.record->>'description' AS description,
      t.stage_id IS NOT DISTINCT FROM s.record->>'defaultRoute' AS "isDefault"
    FROM relay_board_stages s
    CROSS JOIN LATERAL jsonb_array_elements_text(s.record->'routes') WITH ORDINALITY AS r(id, position)
    JOIN relay_board_stages t ON t.stage_id=r.id AND t.board_id=s.board_id AND t.removed_at IS NULL
    WHERE s.stage_id=${stageId} AND s.board_id=${boardId}
    ORDER BY r.position`;

const prepare = Effect.fnUntraced(function* (request: StageJobRequest) {
  if (request.routes.length === 0)
    return { kind: "refused", reason: "This stage has no routes to send the card along." } as const;
  return yield* prepareStageJob(request);
});

const startRun = Effect.fnUntraced(function* (run: OwedRun) {
  const sql = (yield* RelayDb).$client;
  const request: StageJobRequest = {
    ...run,
    routes: yield* stageRoutes(sql, run.boardId, run.stageId),
    instruction: yield* readStageInstruction(sql, run),
  };
  const prepared = yield* prepare(request);
  return yield* BoardCards.startOwedRun(run.visitId, (locked) =>
    prepared.kind === "refused"
      ? Effect.succeed(prepared)
      : insertStageJob(locked, request, prepared),
  );
});

export type SweepResult = {
  readonly agentStarts: ReadonlyArray<string>;
  readonly settled: ReadonlyArray<string>;
  readonly steplessStops: ReadonlyArray<string>;
  readonly started: ReadonlyArray<string>;
  readonly refused: ReadonlyArray<string>;
};

const steplessVisits = (sql: PgClient) => sql<{ visitId: string; jobId: string | null }>`
  SELECT v.visit_id AS "visitId", j.job_id AS "jobId"
  FROM relay_board_stage_visits v
  JOIN relay_board_cards c ON c.card_id=v.card_id
  JOIN relay_board_stages s ON s.stage_id=v.stage_id
  LEFT JOIN relay_workflow_jobs j ON j.job_id=v.job_ids ->> -1
    AND v.settled_job_id IS DISTINCT FROM j.job_id
  WHERE v.left_at IS NULL AND c.state='open' AND s.removed_at IS NULL
    AND jsonb_array_length(s.record->'steps') = 0
    AND (v.run_requested
      OR (j.status='queued' AND jsonb_typeof(j.record->'runtime') IS DISTINCT FROM 'object'))
  ORDER BY v.entered_at, v.visit_id
  LIMIT ${STEPLESS_STOPS_PER_SWEEP}`;

const stopSteplessVisits = Effect.fnUntraced(function* () {
  const stopped: Array<string> = [];
  for (const { visitId, jobId } of yield* steplessVisits((yield* RelayDb).$client)) {
    const card = yield* BoardCards.stopSteplessVisit(visitId, stepsRemoved.detail, (sql, job) =>
      cancelUnstartedBoardJob(sql, job, stepsRemoved),
    ).pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("A card in a stage without steps could not stop.", cause).pipe(
          Effect.as(null),
        ),
      ),
    );
    if (!card) continue;
    stopped.push(visitId);
    if (jobId) yield* refreshWorkflowJob(jobId).pipe(Effect.ignoreCause({ log: true }));
  }
  return stopped;
});

const startOwedRuns = Effect.fnUntraced(function* () {
  const started: Array<string> = [];
  const refused: Array<string> = [];
  for (const run of yield* owedRuns((yield* RelayDb).$client)) {
    const outcome = yield* startRun(run).pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("A board stage job could not start.", cause).pipe(Effect.as(null)),
      ),
    );
    if (outcome?.kind === "admitted") {
      started.push(outcome.job.jobId);
      yield* refreshWorkflowJob(outcome.job.jobId).pipe(Effect.ignoreCause({ log: true }));
    }
    if (outcome?.kind === "refused") refused.push(run.visitId);
  }
  return { started, refused };
});

const sweepGate = Semaphore.makeUnsafe(1);

const sweepOnce = Effect.fnUntraced(function* () {
  const agentStarts = yield* markAgentStarts();
  const settled = yield* settleEndedJobs();
  const steplessStops = yield* stopSteplessVisits();
  return { agentStarts, settled, steplessStops, ...(yield* startOwedRuns()) } satisfies SweepResult;
});

export const sweep = Effect.fn("StageRuns.sweep")(function* () {
  return yield* sweepGate.withPermits(1)(sweepOnce());
});

export type PersonMove = {
  readonly cardId: string;
  readonly expectedRevision: number;
  readonly stageId: string;
  readonly userId: string;
  readonly cancelRunningJob: boolean;
};

const leaveForPerson =
  (userId: string, cancelRunningJob: boolean, detail: string) => (sql: PgClient, card: BoardCard) =>
    Effect.gen(function* () {
      const jobId = yield* BoardCards.unendedVisitJob(sql, card.activeVisitId);
      if (!jobId) return;
      if (!cancelRunningJob)
        return yield* new WorkflowConflictError({
          message:
            "This card's stage job has not finished. Confirm cancelling it to move the card.",
        });
      yield* cancelBoardJob(sql, jobId, { userId, detail });
    });

export const movePersonCard = Effect.fn("StageRuns.movePersonCard")(function* (move: PersonMove) {
  const { userId, cancelRunningJob, ...target } = move;
  return yield* BoardCards.moveCard(
    { ...target, entry: { by: "person", userId } },
    leaveForPerson(
      userId,
      cancelRunningJob,
      "Cancelled because a person moved the card to another stage.",
    ),
  );
});

export const resetPersonCard = Effect.fn("StageRuns.resetPersonCard")(function* (
  reset: Omit<PersonMove, "stageId" | "cancelRunningJob">,
) {
  const { userId, ...target } = reset;
  const stageId = yield* BoardCards.landingStageOf(reset.cardId);
  return yield* BoardCards.moveCard(
    { ...target, stageId, entry: { by: "person", userId, reset: true } },
    leaveForPerson(userId, true, "Cancelled because a person reset the card."),
  );
});

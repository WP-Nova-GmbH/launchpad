import type { Board, BoardCard, BoardStage } from "@t3tools/contracts/boards";
import type { WorkflowRouteOutcome } from "@t3tools/contracts/workflows";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import { RelayDb } from "../db.ts";
import * as BoardCards from "./BoardCards.ts";
import * as StageRuns from "./StageRuns.ts";
import {
  awaitUntil,
  blockedBy,
  openCard,
  person,
  readCard,
  resave,
  setupBoard,
} from "./test-board.ts";

export const agentStep = {
  id: "work",
  kind: "agent",
  title: "Work",
  instruction: "Do the work",
  modelSelection: null,
} as const;

export const stage = (stageId: string, name: string, routes: ReadonlyArray<string>) =>
  ({
    stageId,
    name,
    description: `${name} work.`,
    steps: routes.length > 0 ? [agentStep] : [],
    routes: [...routes],
    defaultRoute: routes[0] ?? null,
  }) satisfies BoardStage;

export const setupFlow = Effect.gen(function* () {
  const { board, todo, done } = yield* setupBoard;
  const stages = [
    todo,
    stage("plan", "Plan", ["implement"]),
    stage("implement", "Implement", ["review", "plan"]),
    stage("review", "Review", [done.stageId, "implement"]),
    done,
  ];
  return { board: yield* resave(board, stages, todo.stageId), stages, todo, done };
});

export const restage = (board: Board, stages: ReadonlyArray<BoardStage>) =>
  resave(board, stages, stages[0]!.stageId);

export const move = (card: BoardCard, stageId: string) =>
  BoardCards.moveCard({
    cardId: card.cardId,
    expectedRevision: card.revision,
    stageId,
    entry: person,
  });

export const currentVisit = Effect.fnUntraced(function* (cardId: string) {
  const sql = (yield* RelayDb).$client;
  const [visit] = yield* sql<{
    visitId: string;
    stageId: string;
    jobId: string | null;
    jobCount: number;
    handoffNote: string | null;
  }>`SELECT visit_id AS "visitId", stage_id AS "stageId", job_ids ->> -1 AS "jobId",
      jsonb_array_length(job_ids) AS "jobCount", handoff_note AS "handoffNote"
    FROM relay_board_stage_visits WHERE card_id=${cardId} AND left_at IS NULL`;
  if (!visit) throw new Error("An open card has an active visit.");
  return visit;
});

export const enterStage = Effect.fnUntraced(function* (issueId: string, stageId: string) {
  const card = yield* move(yield* openCard(issueId), stageId);
  const { started } = yield* StageRuns.sweep();
  const visit = yield* currentVisit(card.cardId);
  if (!visit.jobId || !started.includes(visit.jobId))
    throw new Error("A card entering a stage with steps starts a job.");
  return { card, visitId: visit.visitId, jobId: visit.jobId };
});

export type JobEnding = {
  readonly status: "done" | "failed" | "cancelled" | "awaiting_review" | "running";
  readonly route?: WorkflowRouteOutcome;
  readonly note?: string;
  readonly detail?: string;
  readonly stepStatus?: "pending" | "running" | "waiting" | "completed";
};

export const endJob = Effect.fnUntraced(function* (jobId: string, ending: JobEnding) {
  const sql = (yield* RelayDb).$client;
  const step = {
    stepId: agentStep.id,
    generation: 0,
    status: ending.stepStatus ?? "completed",
    ...(ending.route ? { route: ending.route } : {}),
    ...(ending.note ? { handoffNote: ending.note } : {}),
  };
  const patch = {
    status: ending.status,
    detail: ending.detail ?? null,
    workflow: { definition: { steps: [agentStep] } },
    progress: { steps: [step] },
  };
  yield* sql`UPDATE relay_workflow_jobs SET status=${ending.status},
    record=record || ${sql.json(patch)} WHERE job_id=${jobId}`;
});

export const routeTo = (stageId: string, reason = "Ready.") =>
  ({ kind: "chosen", stageId, reason }) as const;

export const finishStage = Effect.fnUntraced(function* (
  cardId: string,
  route: WorkflowRouteOutcome,
  note?: string,
) {
  const { jobId } = yield* currentVisit(cardId);
  if (!jobId) throw new Error("The card's stage has a job.");
  yield* endJob(jobId, { status: "done", route, ...(note ? { note } : {}) });
  const swept = yield* StageRuns.sweep();
  return { jobId, swept, card: (yield* readCard(cardId))! };
});

export const whileHolding = <A, E, R, B, E2, R2>(
  holder: Effect.Effect<A, E, R>,
  waiter: Effect.Effect<B, E2, R2>,
) =>
  Effect.gen(function* () {
    const sql = (yield* RelayDb).$client;
    const held = yield* Deferred.make<void>();
    const fiber = yield* Effect.forkChild(
      sql.withTransaction(
        Effect.gen(function* () {
          const result = yield* holder;
          yield* Deferred.succeed(held, undefined);
          yield* awaitUntil(sql, blockedBy("pg_backend_pid()"));
          return result;
        }),
      ),
    );
    yield* Deferred.await(held);
    const waited = yield* Effect.exit(waiter);
    return { held: yield* Fiber.join(fiber), waited };
  });

import { describe, expect, it } from "@effect/vitest";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as TestClock from "effect/testing/TestClock";
import { RelayDb } from "../db.ts";
import { Workflows } from "../jobs/Workflows.ts";
import * as BoardCards from "./BoardCards.ts";
import { recordBoardApproval } from "./StageJobs.ts";
import { SEND_BACK_LIMIT } from "./StageRoutes.ts";
import * as StageRuns from "./StageRuns.ts";
import { settleEndedJobs } from "./StageSettle.ts";
import { readCard, visitsOf } from "./test-board.ts";
import { databaseUrl } from "./test-fixture.ts";
import {
  currentVisit,
  endJob,
  enterStage,
  finishStage,
  move,
  restage,
  routeTo,
  setupFlow,
  stage,
  whileHolding,
} from "./test-settle.ts";
import { withStages } from "./test-stage.ts";

describe.skipIf(!databaseUrl)("settling stage jobs (PostgreSQL)", () => {
  it.effect("moves a done job's card along the agent's route with its note, once", () =>
    withStages(
      Effect.gen(function* () {
        yield* setupFlow;
        const { card, visitId, jobId } = yield* enterStage("1", "implement");
        yield* endJob(jobId, { status: "awaiting_review", route: routeTo("review") });
        expect((yield* StageRuns.sweep()).settled).toEqual([]);
        yield* endJob(jobId, {
          status: "done",
          route: routeTo("review", "Ready for review."),
          note: "Added the parser.",
        });
        const swept = yield* StageRuns.sweep();
        expect(swept.settled).toEqual([jobId]);
        expect(swept.started).toHaveLength(1);
        expect(yield* readCard(card.cardId)).toMatchObject({
          stageId: "review",
          stop: null,
          revision: card.revision + 1,
        });
        expect((yield* visitsOf(card.cardId)).slice(-2)).toMatchObject([
          { stageName: "Implement", active: false },
          {
            stageName: "Review",
            active: true,
            entry: { by: "agent", fromVisitId: visitId, reason: "Ready for review." },
          },
        ]);
        const sql = (yield* RelayDb).$client;
        const [left] = yield* sql<{ note: string; settled: string }>`
          SELECT handoff_note AS note, settled_job_id AS settled
          FROM relay_board_stage_visits WHERE visit_id=${visitId}`;
        expect(left).toEqual({ note: "Added the parser.", settled: jobId });
        expect(yield* StageRuns.sweep()).toMatchObject({ settled: [], started: [] });
      }),
    ),
  );

  it.effect("takes the stage's current default route when the agent chose none", () =>
    withStages(
      Effect.gen(function* () {
        yield* setupFlow;
        const { card, jobId } = yield* enterStage("1", "implement");
        yield* endJob(jobId, { status: "done", route: { kind: "none" } });
        yield* StageRuns.sweep();
        expect(yield* readCard(card.cardId)).toMatchObject({ stageId: "review", stop: null });
        expect((yield* visitsOf(card.cardId)).at(-1)?.entry).toMatchObject({
          by: "agent",
          reason: "The agent chose no route, so the card took the default route.",
        });
      }),
    ),
  );

  it.effect("stops the card where it is when its job fails or is cancelled", () =>
    withStages(
      Effect.gen(function* () {
        yield* setupFlow;
        const failing = yield* enterStage("1", "implement");
        const cancelled = yield* enterStage("2", "implement");
        yield* endJob(failing.jobId, { status: "failed", detail: "The agent crashed." });
        yield* endJob(cancelled.jobId, { status: "cancelled" });
        const swept = yield* StageRuns.sweep();
        expect(swept.settled.toSorted()).toEqual([failing.jobId, cancelled.jobId].toSorted());
        expect(swept.started).toEqual([]);
        expect(yield* readCard(failing.card.cardId)).toMatchObject({
          stageId: "implement",
          revision: failing.card.revision,
          stop: { reason: "job_failed", detail: "The agent crashed." },
        });
        expect(yield* readCard(cancelled.card.cardId)).toMatchObject({
          stageId: "implement",
          stop: { reason: "job_cancelled", detail: "The stage's job was cancelled." },
        });
        expect(yield* StageRuns.sweep()).toMatchObject({ settled: [], started: [] });
      }),
    ),
  );

  it.effect("leaves a card a person moved while its job ran where the person put it", () =>
    withStages(
      Effect.gen(function* () {
        const { done } = yield* setupFlow;
        const { card, visitId, jobId } = yield* enterStage("1", "implement");
        yield* move(card, done.stageId);
        yield* endJob(jobId, { status: "done", route: routeTo("review"), note: "Halfway." });
        expect((yield* StageRuns.sweep()).settled).toEqual([]);
        expect(yield* readCard(card.cardId)).toMatchObject({ stageId: done.stageId, stop: null });
        const sql = (yield* RelayDb).$client;
        const [left] = yield* sql`SELECT handoff_note, settled_job_id
          FROM relay_board_stage_visits WHERE visit_id=${visitId}`;
        expect(left).toEqual({ handoff_note: null, settled_job_id: null });
      }),
    ),
  );

  it.effect("applies the outcome once when settle and a person's move race for the card", () =>
    withStages(
      Effect.gen(function* () {
        const { done } = yield* setupFlow;
        const first = yield* enterStage("1", "implement");
        yield* endJob(first.jobId, { status: "done", route: routeTo("review") });
        const moveFirst = yield* whileHolding(move(first.card, done.stageId), settleEndedJobs());
        expect(moveFirst.held).toMatchObject({ stageId: done.stageId });
        expect(moveFirst.waited).toStrictEqual(Exit.succeed([]));

        const second = yield* enterStage("2", "implement");
        yield* endJob(second.jobId, { status: "done", route: routeTo("review") });
        const settleFirst = yield* whileHolding(settleEndedJobs(), move(second.card, "plan"));
        expect(settleFirst.held).toEqual([second.jobId]);
        expect(
          Exit.isFailure(settleFirst.waited) && Cause.squash(settleFirst.waited.cause),
        ).toMatchObject({
          message: "This card changed. Reload the board before moving it.",
        });
        expect(yield* readCard(second.card.cardId)).toMatchObject({ stageId: "review" });
        expect(yield* settleEndedJobs()).toEqual([]);
      }),
    ),
  );

  it.effect("applies a stop once when two sweeps settle the same job", () =>
    withStages(
      Effect.gen(function* () {
        yield* setupFlow;
        const { card, jobId } = yield* enterStage("1", "implement");
        yield* endJob(jobId, { status: "failed", detail: "The agent crashed." });
        const racing = yield* whileHolding(settleEndedJobs(), settleEndedJobs());
        expect(racing.held).toEqual([jobId]);
        expect(racing.waited).toStrictEqual(Exit.succeed([]));
        const stopped = yield* readCard(card.cardId);
        expect(stopped?.stop).toMatchObject({ reason: "job_failed" });
        expect(yield* settleEndedJobs()).toEqual([]);
        expect(yield* readCard(card.cardId)).toEqual(stopped);
      }),
    ),
  );

  it.effect("stops the card as route_invalid where it is when its route cannot be taken", () =>
    withStages(
      Effect.gen(function* () {
        const { board, todo, done } = yield* setupFlow;
        const malformed = yield* enterStage("1", "implement");
        const removed = yield* enterStage("2", "implement");
        const stepless = yield* enterStage("3", "plan");
        const invalidBlock = {
          kind: "invalid",
          reason: "The route block is not valid JSON.",
        } as const;
        yield* endJob(malformed.jobId, { status: "done", route: invalidBlock, note: "Tried." });
        yield* endJob(removed.jobId, { status: "done", route: routeTo("review") });
        yield* endJob(stepless.jobId, { status: "done", route: { kind: "none" } });
        yield* restage(board, [
          todo,
          stage("plan", "Plan", []),
          stage("implement", "Implement", ["plan"]),
          done,
        ]);
        const swept = yield* StageRuns.sweep();
        expect(swept).toMatchObject({ started: [] });
        expect(swept.settled).toHaveLength(3);
        const stopOf = (cardId: string) => readCard(cardId).pipe(Effect.map((card) => card?.stop));
        expect(yield* stopOf(malformed.card.cardId)).toMatchObject({
          reason: "route_invalid",
          detail: "The agent's route block was invalid: The route block is not valid JSON.",
        });
        expect(yield* stopOf(removed.card.cardId)).toMatchObject({
          reason: "route_invalid",
          detail: "The agent's route to review is not one of this stage's routes.",
        });
        expect(yield* stopOf(stepless.card.cardId)).toMatchObject({
          reason: "route_invalid",
          detail: "The agent chose no route, and this stage has no default route.",
        });
        expect(yield* currentVisit(malformed.card.cardId)).toMatchObject({
          stageId: "implement",
          handoffNote: "Tried.",
        });
        expect((yield* StageRuns.sweep()).settled).toEqual([]);
      }),
    ),
  );

  it.effect("stops the fourth send-back into a stage until a person moves the card", () =>
    withStages(
      Effect.gen(function* () {
        yield* setupFlow;
        const { card } = yield* enterStage("1", "plan");
        yield* finishStage(card.cardId, routeTo("implement"));
        for (let round = 1; round <= SEND_BACK_LIMIT; round++) {
          const back = yield* finishStage(card.cardId, routeTo("plan", `Unclear ${round}.`));
          expect(back.card).toMatchObject({ stageId: "plan", stop: null });
          const forth = yield* finishStage(card.cardId, routeTo("implement"));
          expect(forth.card).toMatchObject({ stageId: "implement", stop: null });
        }
        const looping = yield* finishStage(card.cardId, routeTo("plan", "Still unclear."));
        expect(looping.swept.started).toEqual([]);
        expect(looping.card).toMatchObject({
          stageId: "implement",
          stop: {
            reason: "needs_attention",
            detail: expect.stringContaining("back to Plan 3 times"),
          },
        });
        const moved = yield* move(looping.card, "plan");
        expect(moved.stop).toBeNull();
        yield* StageRuns.sweep();
        const onward = yield* finishStage(card.cardId, routeTo("implement"));
        expect(onward.card).toMatchObject({ stageId: "implement", stop: null });
        const again = yield* finishStage(card.cardId, routeTo("plan"));
        expect(again.card).toMatchObject({ stageId: "plan", stop: null });
      }),
    ),
  );

  it.effect("moves the card along a route a person approved over the agent's choice", () =>
    withStages(
      Effect.gen(function* () {
        const { done } = yield* setupFlow;
        const sql = (yield* RelayDb).$client;
        const workflows = yield* Workflows;
        const { card, jobId } = yield* enterStage("1", "implement");
        yield* recordBoardApproval(sql, (yield* workflows.getJob(jobId))!, "plan");
        yield* endJob(jobId, { status: "done", route: routeTo("review") });
        yield* StageRuns.sweep();
        expect(yield* readCard(card.cardId)).toMatchObject({ stageId: "plan", stop: null });
        expect((yield* visitsOf(card.cardId)).at(-1)?.entry).toMatchObject({
          by: "agent",
          reason: "A person chose this route when approving the review.",
        });

        const moved = yield* enterStage("2", "implement");
        yield* move(moved.card, done.stageId);
        yield* recordBoardApproval(sql, (yield* workflows.getJob(moved.jobId))!, "plan");
        const [left] = yield* sql`SELECT approved_route_stage_id AS route
          FROM relay_board_stage_visits WHERE visit_id=${moved.visitId}`;
        expect(left).toEqual({ route: null });
      }),
    ),
  );

  it.effect("records the first running Agent step since the card opened, once", () =>
    withStages(
      Effect.gen(function* () {
        const { done } = yield* setupFlow;
        const { card, jobId } = yield* enterStage("1", "implement");
        yield* endJob(jobId, { status: "running", stepStatus: "pending" });
        expect((yield* StageRuns.sweep()).agentStarts).toEqual([]);
        yield* endJob(jobId, { status: "running", stepStatus: "running" });
        expect((yield* StageRuns.sweep()).agentStarts).toEqual([card.cardId]);
        const started = (yield* readCard(card.cardId))?.firstAgentStartedAt;
        expect(started).toEqual(expect.any(String));
        expect((yield* StageRuns.sweep()).agentStarts).toEqual([]);
        yield* move((yield* readCard(card.cardId))!, done.stageId);
        yield* TestClock.adjust("1 minute");
        yield* BoardCards.closeCard(card.cardId);
        const reopened = yield* BoardCards.reopenCard(card.cardId);
        expect(reopened.firstAgentStartedAt).toBeNull();
        expect((yield* StageRuns.sweep()).agentStarts).toEqual([]);
        yield* move(reopened, "implement");
        yield* StageRuns.sweep();
        const again = yield* currentVisit(card.cardId);
        yield* endJob(again.jobId!, { status: "awaiting_review", stepStatus: "completed" });
        expect((yield* StageRuns.sweep()).agentStarts).toEqual([card.cardId]);
      }),
    ),
  );
});

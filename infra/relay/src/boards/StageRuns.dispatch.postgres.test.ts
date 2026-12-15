import { describe, expect, it } from "@effect/vitest";
import { ThreadId } from "@t3tools/contracts";
import type { BoardCard } from "@t3tools/contracts/boards";
import type { WorkflowControl, WorkflowControlResult } from "@t3tools/contracts/workflows";
import * as Effect from "effect/Effect";
import * as TestClock from "effect/testing/TestClock";
import { RelayDb } from "../db.ts";
import { respondToWorkflowJob } from "../http/WorkflowsApi.ts";
import { refreshWorkflowJob } from "../jobs/WorkflowDispatcher.ts";
import { makeThreadVmCapacityStore } from "../threads/ThreadVmCapacityStore.ts";
import * as BoardCards from "./BoardCards.ts";
import { cancelBoardJob } from "./StageJobs.ts";
import * as StageRuns from "./StageRuns.ts";
import { openCard, person, resave, setupBoard } from "./test-board.ts";
import { asMember, databaseUrl } from "./test-fixture.ts";
import { bringUpVm, type DispatchJob, vmThread, withVmChain } from "./test-vm.ts";

const move = (card: BoardCard, stageId: string) =>
  BoardCards.moveCard({
    cardId: card.cardId,
    expectedRevision: card.revision,
    stageId,
    entry: person,
  });

const runner = (protocol: WorkflowControlResult["protocol"], controls: Array<WorkflowControl>) =>
  ((input) =>
    Effect.sync(() => {
      const control = input.workflowControl!;
      controls.push(control);
      if (control.operation !== "start")
        return {
          accepted: false,
          workflowResult: { protocol, outcome: "missing", detail: null, progress: null },
        } as const;
      return {
        accepted: true,
        workflowResult: {
          protocol,
          outcome: "accepted",
          detail: null,
          progress: {
            revision: 1,
            status: "preparing",
            threadId: ThreadId.make(input.workflowVmBinding?.threadId ?? vmThread(input.jobId)),
            detail: null,
            checkpoint: null,
          },
        },
      } as const;
    })) satisfies DispatchJob;

const startedJob = Effect.fnUntraced(function* () {
  const { implement, done } = yield* setupBoard;
  yield* move(yield* openCard("7"), implement.stageId);
  const [jobId] = (yield* StageRuns.sweep()).started;
  if (!jobId) throw new Error("The card entering Implement starts a job.");
  yield* bringUpVm(jobId);
  return { jobId, record: yield* refreshWorkflowJob(jobId), done };
});

const waitingOrder = Effect.fnUntraced(function* () {
  const sql = (yield* RelayDb).$client;
  const rows = yield* sql<{ jobId: string }>`
    SELECT allocation_id AS "jobId" FROM relay_thread_vm_capacity
    WHERE state='waiting' ORDER BY position`;
  return rows.map(({ jobId }) => jobId);
});

const jobRow = Effect.fnUntraced(function* (jobId: string) {
  const sql = (yield* RelayDb).$client;
  const [row] = yield* sql<{ status: string; cardId: string }>`
    SELECT status, record#>>'{origin,cardId}' AS "cardId"
    FROM relay_workflow_jobs WHERE job_id=${jobId}`;
  return row;
});
const statusOf = (jobId: string) => jobRow(jobId).pipe(Effect.map((row) => row?.status));
const detailOf = Effect.fnUntraced(function* (jobId: string) {
  const sql = (yield* RelayDb).$client;
  const [row] = yield* sql<{ detail: string | null; pending: unknown }>`
    SELECT record->>'detail' AS detail, pending_control AS pending
    FROM relay_workflow_jobs WHERE job_id=${jobId}`;
  return row;
});
const cancelAsBoard = Effect.fnUntraced(function* (jobId: string) {
  const sql = (yield* RelayDb).$client;
  return yield* sql.withTransaction(
    cancelBoardJob(sql, jobId, { userId: "stranger", detail: "The card moved on." }),
  );
});
const cancelOperations = (controls: ReadonlyArray<WorkflowControl>) =>
  controls.filter(({ operation }) => operation === "cancel");

const awaitReview = Effect.fnUntraced(function* (jobId: string) {
  const sql = (yield* RelayDb).$client;
  const checkpoint = {
    kind: "review",
    stepId: "work",
    generation: 0,
    role: "maintainer",
    checkpointId: "review-1",
    turnId: "turn-1",
    checkpointRef: "refs/t3/checkpoints/review-1",
    checkpointTurnCount: 1,
  };
  yield* sql`UPDATE relay_workflow_jobs SET status='awaiting_review',
    record=jsonb_set(jsonb_set(record,'{status}','"awaiting_review"'),'{progress}',
      record->'progress' || ${sql.json({ status: "awaiting_review", revision: 2, checkpoint })})
    WHERE job_id=${jobId}`;
  return { operation: "approve", checkpointId: "review-1", expectedRevision: 2 } as const;
});

const approvedRouteOfVisit = Effect.fnUntraced(function* (jobId: string) {
  const sql = (yield* RelayDb).$client;
  const [row] = yield* sql<{ route: string | null; response: unknown }>`
    SELECT v.approved_route_stage_id AS route, j.pending_control->'response' AS response
    FROM relay_workflow_jobs j
    JOIN relay_board_stage_visits v ON v.visit_id=j.record#>>'{origin,visitId}'
    WHERE j.job_id=${jobId}`;
  return row;
});
const cardOf = (jobId: string) => jobRow(jobId).pipe(Effect.map((row) => row?.cardId));

describe.skipIf(!databaseUrl)("dispatching stage jobs (PostgreSQL)", () => {
  it.effect("delivers the start with the card's issue key and the stage's routes", () => {
    const controls: Array<WorkflowControl> = [];
    return withVmChain(
      Effect.gen(function* () {
        const { record, done } = yield* startedJob();
        expect(controls.map(({ operation }) => operation)).toEqual(["status", "start"]);
        expect(controls[1]).toMatchObject({
          operation: "start",
          issueKey: "ENG-7",
          routes: [
            { stageId: done.stageId, name: "Done", description: done.description, isDefault: true },
          ],
        });
        expect(record).toMatchObject({ startAttempted: true, progress: { revision: 1 } });
      }),
      runner(10, controls),
    );
  });

  it.effect("never sends a board job to a runner below protocol 10", () => {
    const controls: Array<WorkflowControl> = [];
    return withVmChain(
      Effect.gen(function* () {
        const { record } = yield* startedJob();
        expect(controls.map(({ operation }) => operation)).toEqual(["status"]);
        expect(record).toMatchObject({
          status: "cancelling",
          vmStartRejection: "Update the workflow VM runner before running board stages.",
        });
      }),
      runner(9, controls),
    );
  });

  it.effect("prepares a stage whose commit subject needs the card's issue key", () =>
    withVmChain(
      Effect.gen(function* () {
        const { board, todo, implement, done } = yield* setupBoard;
        const push = {
          id: "push",
          kind: "action",
          title: "Push branch",
          action: "push",
          commitSubject: "fix({{issueKey}}): update",
        } as const;
        const publishing = { ...implement, steps: [...implement.steps, push] };
        yield* resave(board, [todo, publishing, done], todo.stageId);
        yield* move(yield* openCard("7"), implement.stageId);
        const [jobId] = (yield* StageRuns.sweep()).started;
        expect(yield* statusOf(jobId ?? "")).toBe("preparing");
      }),
      runner(10, []),
    ),
  );

  it.effect("delivers a board-authorized cancel to the runner with no maintainer involved", () => {
    const controls: Array<WorkflowControl> = [];
    return withVmChain(
      Effect.gen(function* () {
        const { jobId } = yield* startedJob();
        const cancelling = yield* cancelAsBoard(jobId);
        expect(cancelling).toMatchObject({
          status: "cancelling",
          pendingControl: {
            userId: "stranger",
            authority: "board",
            response: { operation: "cancel" },
          },
        });
        yield* refreshWorkflowJob(jobId);
        expect(cancelOperations(controls)).toHaveLength(1);
        expect((yield* detailOf(jobId))?.detail).not.toContain("no longer has permission");
      }),
      runner(10, controls),
    );
  });

  it.effect("still withdraws a job-page cancel of a board job from a non-maintainer", () => {
    const controls: Array<WorkflowControl> = [];
    return withVmChain(
      Effect.gen(function* () {
        const { jobId } = yield* startedJob();
        const sql = (yield* RelayDb).$client;
        yield* sql`UPDATE relay_workflow_jobs SET status='cancelling',
          record=jsonb_set(record,'{status}','"cancelling"'),
          pending_control=${sql.json({ userId: "stranger", response: { operation: "cancel" } })}
          WHERE job_id=${jobId}`;
        yield* refreshWorkflowJob(jobId);
        expect(cancelOperations(controls)).toEqual([]);
        expect(yield* detailOf(jobId)).toMatchObject({
          detail: expect.stringContaining("no longer has permission"),
          pending: null,
        });
      }),
      runner(10, controls),
    );
  });

  it.effect("cancels a board job still waiting for a VM before it prepares", () =>
    withVmChain(
      Effect.gen(function* () {
        const { implement } = yield* setupBoard;
        yield* move(yield* openCard("1"), implement.stageId);
        yield* move(yield* openCard("2"), implement.stageId);
        const [holder, waiting] = (yield* StageRuns.sweep()).started;
        expect(yield* statusOf(waiting ?? "")).toBe("queued");
        yield* cancelAsBoard(waiting ?? "");
        yield* refreshWorkflowJob(waiting ?? "");
        expect(yield* statusOf(waiting ?? "")).toBe("cancelled");
        expect(yield* statusOf(holder ?? "")).toBe("preparing");
      }),
      runner(10, []),
    ),
  );

  it.effect("keeps a Review's approved route on the visit and out of the saved control", () =>
    withVmChain(
      Effect.gen(function* () {
        const { jobId, done } = yield* startedJob();
        const approve = yield* awaitReview(jobId);
        const respond = (routeStageId: string) =>
          asMember("maintainer")(
            respondToWorkflowJob({ repositoryId: "repo", jobId }, { ...approve, routeStageId }),
          );
        expect(yield* Effect.flip(respond("todo"))).toMatchObject({
          _tag: "WorkflowInvalidError",
          message: "That route is not one of this stage's routes.",
        });
        expect(yield* approvedRouteOfVisit(jobId)).toEqual({ route: null, response: null });
        yield* respond(done.stageId);
        expect(yield* approvedRouteOfVisit(jobId)).toEqual({
          route: done.stageId,
          response: approve,
        });
      }),
      runner(10, []),
    ),
  );

  it.effect("queues cards for a VM in the order they entered and admits the first", () =>
    withVmChain(
      Effect.gen(function* () {
        const { implement } = yield* setupBoard;
        yield* move(yield* openCard("1"), implement.stageId);
        const [holder] = (yield* StageRuns.sweep()).started;
        expect(yield* statusOf(holder ?? "")).toBe("preparing");
        const last = yield* openCard("4");
        const middle = yield* openCard("3");
        const first = yield* openCard("2");
        for (const card of [first, middle, last]) {
          yield* TestClock.adjust("1 second");
          yield* move(card, implement.stageId);
        }
        const { started } = yield* StageRuns.sweep();
        expect(yield* Effect.forEach(started, cardOf)).toEqual(
          [first, middle, last].map(({ cardId }) => cardId),
        );
        expect(yield* waitingOrder()).toEqual(started);
        yield* makeThreadVmCapacityStore((yield* RelayDb).$client).cancelUnstarted(holder ?? "");
        for (const jobId of started.toReversed()) yield* refreshWorkflowJob(jobId);
        expect(yield* Effect.forEach(started, statusOf)).toEqual(["preparing", "queued", "queued"]);
      }),
      runner(10, []),
    ),
  );
});

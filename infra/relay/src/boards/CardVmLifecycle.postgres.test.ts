import { describe, expect, it } from "@effect/vitest";
import {
  LAUNCHPAD_JOB_BRANCH_PREFIX,
  cardBranchName,
  jobBranchName,
} from "@t3tools/shared/workflowStorage";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { RelayDb } from "../db.ts";
import { refreshWorkflowJob } from "../jobs/WorkflowDispatcher.ts";
import { ThreadArtifactObjectStorage } from "../threads/ThreadArtifactObjects.ts";
import { makeThreadDeletionStore } from "../threads/ThreadDeletionStore.ts";
import { makeThreadVmCapacityStore } from "../threads/ThreadVmCapacityStore.ts";
import { discardRevokedWorkflowVmFollowUp } from "../threads/WorkflowVmFollowUpLifecycle.ts";
import * as BoardCards from "./BoardCards.ts";
import { admitRetiredCardDeletions } from "./CardVmClose.ts";
import {
  cardPullRequestTaken,
  publishedBranch,
  readCardPublishedHead,
} from "./CardVmPublishing.ts";
import { readCardVm } from "./CardVmRecord.ts";
import { cardThreadId } from "./CardVmSql.ts";
import { cancelBoardJob } from "./StageJobs.ts";
import { openCard, setupBoard } from "./test-board.ts";
import {
  cardRun,
  completeWake,
  finishJob,
  firstStage,
  jobState,
  moveCardTo,
  nextStage,
  pausedInDone,
  placementOf,
  releaseSlot,
  waitingAllocations,
} from "./test-card-vm.ts";
import { databaseUrl } from "./test-fixture.ts";
import { move, setupFlow } from "./test-settle.ts";
import { withVmChain } from "./test-vm.ts";

const stagesOf = Effect.map(setupBoard, ({ implement, done }) => ({
  implement: implement.stageId,
  done: done.stageId,
}));

const admitWorkflow = Effect.fnUntraced(function* () {
  const sql = (yield* RelayDb).$client;
  return yield* makeThreadVmCapacityStore(sql).admitNext("host", { workflowEnabled: true });
});

const recordPublication = Effect.fnUntraced(function* (
  cardId: string,
  jobId: string,
  actionId: string,
  record: Record<string, unknown>,
) {
  const sql = (yield* RelayDb).$client;
  yield* sql`INSERT INTO relay_workflow_vm_publications(job_id,action_id,record,card_id)
    VALUES (${jobId},${actionId},${sql.json(record)},${cardId})`;
});

describe.skipIf(!databaseUrl)("a card VM's lifecycle (PostgreSQL)", () => {
  it.effect("wakes a paused card VM in arrival order behind the VM allowance", () => {
    const run = cardRun();
    return withVmChain(
      Effect.gen(function* () {
        const stages = yield* stagesOf;
        const paused = yield* pausedInDone(run, "1", stages);
        const holder = yield* firstStage("3", stages.implement);
        yield* move(yield* openCard("2"), stages.implement);
        const waiting = yield* nextStage();
        yield* moveCardTo(paused.card.cardId, stages.implement);
        const woken = yield* nextStage();
        expect(yield* waitingAllocations()).toEqual([waiting, paused.jobId]);
        yield* releaseSlot(holder.jobId);
        expect(yield* admitWorkflow()).toBeNull();
        yield* refreshWorkflowJob(waiting);
        expect((yield* jobState(waiting))?.status).toBe("preparing");
        expect(yield* waitingAllocations()).toEqual([paused.jobId]);
        expect(yield* admitWorkflow()).toBeNull();
        yield* releaseSlot(waiting);
        expect(yield* admitWorkflow()).toMatchObject({
          allocationId: paused.jobId,
          kind: "resume",
        });
        yield* completeWake(paused.jobId);
        yield* refreshWorkflowJob(woken);
        expect(yield* placementOf(cardThreadId(paused.card.cardId))).toEqual({
          jobId: woken,
          allocations: 1,
        });
        expect((yield* jobState(woken))?.status).toBe("preparing");
      }),
      run.dispatch,
    );
  });

  it.effect("gives back the wake when the stage waiting for it is cancelled", () => {
    const run = cardRun();
    return withVmChain(
      Effect.gen(function* () {
        const sql = (yield* RelayDb).$client;
        const paused = yield* pausedInDone(run, "1", yield* stagesOf);
        yield* moveCardTo(paused.card.cardId, "implement");
        const woken = yield* nextStage();
        expect(yield* waitingAllocations()).toEqual([paused.jobId]);
        yield* sql.withTransaction(
          cancelBoardJob(sql, woken, { userId: "stranger", detail: "The card moved on." }),
        );
        yield* refreshWorkflowJob(woken);
        expect((yield* jobState(woken))?.status).toBe("cancelled");
        expect(yield* readCardVm(sql, paused.card.cardId)).toMatchObject({
          attachJobId: null,
          wakeOperationId: null,
        });
        yield* discardRevokedWorkflowVmFollowUp(sql, yield* ThreadArtifactObjectStorage, "host");
        expect(yield* waitingAllocations()).toEqual([]);
        expect(
          yield* sql`SELECT 1 FROM relay_workflow_vm_follow_ups
            WHERE job_id=${paused.jobId} AND operation_id IS NOT NULL`,
        ).toEqual([]);
      }).pipe(Effect.provide(Layer.mock(ThreadArtifactObjectStorage)({}))),
      run.dispatch,
    );
  });

  it.effect("deletes a closed card's VM after cleanup and never an open card's", () => {
    const run = cardRun();
    return withVmChain(
      Effect.gen(function* () {
        const sql = (yield* RelayDb).$client;
        const stages = yield* stagesOf;
        const { card, jobId } = yield* firstStage("7", stages.implement);
        yield* finishJob(run, jobId, stages.done);
        const threadId = cardThreadId(card.cardId);
        const store = makeThreadDeletionStore(sql);
        const person = yield* Effect.flip(
          store.begin({
            threadId,
            operationId: "person-delete",
            ownerUserId: null,
            requesterUserId: "maintainer",
            generation: 1,
            hostId: "host",
            workflow: { jobId, organizationId: "org", repositoryId: "repo" },
          }),
        );
        expect(person._tag).toBe("ThreadDeletionConflict");
        expect(yield* admitRetiredCardDeletions(sql, "host")).toBe(0);
        yield* BoardCards.closeCard(card.cardId);
        expect(yield* admitRetiredCardDeletions(sql, "host")).toBe(1);
        expect(yield* admitRetiredCardDeletions(sql, "host")).toBe(0);
        expect(yield* store.get(threadId)).toMatchObject({
          requesterUserId: "board",
          workflowJobId: jobId,
          phase: "stopping",
        });
        yield* sql`UPDATE relay_thread_vm_allocations SET state='deleted',deleted_at=clock_timestamp()
          WHERE thread_id=${threadId}`;
        yield* sql`UPDATE relay_thread_vm_bindings SET deletion_endpoint_removed_at=clock_timestamp()
          WHERE thread_id=${threadId}`;
        const claim = (yield* store.claim("host"))!;
        yield* store.clean(claim);
        expect(yield* store.finish(claim)).toBe(true);
        expect((yield* store.get(threadId))?.phase).toBe("completed");
        expect(yield* jobState(jobId)).toMatchObject({ status: "done", threadId });
        expect(yield* readCardVm(sql, card.cardId)).toMatchObject({ threadId });
      }),
      run.dispatch,
    );
  });

  it.effect("publishes on the card's branch and allows one pull request per card", () => {
    const run = cardRun();
    return withVmChain(
      Effect.gen(function* () {
        const sql = (yield* RelayDb).$client;
        yield* setupFlow;
        const { card, jobId: first } = yield* firstStage("7", "implement");
        yield* finishJob(run, first, "review");
        const second = yield* nextStage();
        const { cardId } = card;
        expect(publishedBranch({ jobId: second, cardId })).toBe(cardBranchName(cardId));
        expect(publishedBranch({ jobId: second })).toBe(
          jobBranchName(second, LAUNCHPAD_JOB_BRANCH_PREFIX),
        );
        const pull = {
          operation: "open_pull_request",
          pullRequestUrl: "https://github.com/x/y/pull/1",
        };
        expect(yield* cardPullRequestTaken(sql, { jobId: second, cardId }, "pr")).toBe(false);
        yield* recordPublication(cardId, first, "pr", pull);
        expect(yield* cardPullRequestTaken(sql, { jobId: second, cardId }, "pr")).toBe(true);
        expect(yield* cardPullRequestTaken(sql, { jobId: first, cardId }, "pr")).toBe(false);
        expect(yield* cardPullRequestTaken(sql, { jobId: second }, "pr")).toBe(false);
        yield* recordPublication(cardId, first, "push", {
          operation: "push",
          outcome: { commitSha: "1".repeat(40) },
        });
        yield* recordPublication(cardId, second, "push", {
          operation: "push",
          outcome: { commitSha: "2".repeat(40) },
        });
        expect(yield* readCardPublishedHead(sql, cardId)).toBe("2".repeat(40));
      }),
      run.dispatch,
    );
  });
});

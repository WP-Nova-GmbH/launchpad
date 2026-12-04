import { describe, expect, it } from "@effect/vitest";
import { cardBranchName } from "@t3tools/shared/workflowStorage";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { RelayDb } from "../db.ts";
import { refreshWorkflowJob } from "../jobs/WorkflowDispatcher.ts";
import { ThreadArtifactObjectStorage } from "../threads/ThreadArtifactObjects.ts";
import { readCardVm } from "./CardVmRecord.ts";
import { cardThreadId } from "./CardVmSql.ts";
import * as StageRuns from "./StageRuns.ts";
import { setupBoard } from "./test-board.ts";
import {
  cardRun,
  finishJob,
  firstStage,
  idleVm,
  jobState,
  loseVm,
  nextStage,
  pauseDue,
  placementOf,
  saveDisk,
} from "./test-card-vm.ts";
import { databaseUrl } from "./test-fixture.ts";
import { setupFlow } from "./test-settle.ts";
import { vmSettings } from "./test-stage.ts";
import { withVmChain } from "./test-vm.ts";

const head = "c".repeat(40);
const restoreFailedDetail = "The card's saved workflow VM could not be restored.";

const setupOf = Effect.fnUntraced(function* (allocationId: string) {
  const sql = (yield* RelayDb).$client;
  const [row] = yield* sql<{ branch: string; cardId: string | null }>`
    SELECT s.branch, p.workflow_snapshot->>'cardId' AS "cardId"
    FROM relay_thread_vm_setups s JOIN relay_thread_vm_provisions p USING(allocation_id)
    WHERE s.allocation_id=${allocationId}`;
  return row;
});

const recordPush = Effect.fnUntraced(function* (cardId: string, jobId: string) {
  const sql = (yield* RelayDb).$client;
  yield* sql`INSERT INTO relay_workflow_vm_publications(job_id,action_id,record,card_id)
    VALUES (${jobId},'push',${sql.json({ operation: "push", outcome: { commitSha: head } })},${cardId})`;
});

const cardVm = Effect.fnUntraced(function* (cardId: string) {
  return yield* readCardVm((yield* RelayDb).$client, cardId);
});

describe.skipIf(!databaseUrl)("one VM per card (PostgreSQL)", () => {
  it.effect("creates the card's VM, thread and branch when its first stage starts", () => {
    const run = cardRun();
    return withVmChain(
      Effect.gen(function* () {
        yield* setupFlow;
        const { card, jobId } = yield* firstStage("7", "implement");
        const threadId = cardThreadId(card.cardId);
        expect((yield* jobState(jobId))?.threadId).toBe(threadId);
        expect(yield* setupOf(jobId)).toEqual({
          branch: cardBranchName(card.cardId),
          cardId: card.cardId,
        });
        expect(yield* cardVm(card.cardId)).toMatchObject({
          threadId,
          baseCommit: "a".repeat(40),
          previousJobId: null,
        });
        expect(run.starts).toMatchObject([
          {
            control: { operation: "start", cardPublishedHead: null },
            binding: { jobId, threadId, allocationId: jobId, cardId: card.cardId },
          },
        ]);
      }),
      run.dispatch,
    );
  });

  it.effect("attaches the next stage to the same VM and hands it the card's last push", () => {
    const run = cardRun();
    return withVmChain(
      Effect.gen(function* () {
        yield* setupFlow;
        const { card, jobId: first } = yield* firstStage("7", "implement");
        const threadId = cardThreadId(card.cardId);
        yield* recordPush(card.cardId, first);
        yield* finishJob(run, first, "review");
        const second = yield* nextStage();
        yield* refreshWorkflowJob(second);
        expect(yield* placementOf(threadId)).toEqual({ jobId: second, allocations: 1 });
        expect(yield* jobState(second)).toMatchObject({ threadId });
        expect(yield* cardVm(card.cardId)).toMatchObject({
          previousJobId: first,
          attachJobId: null,
        });
        expect(run.starts.at(-1)).toMatchObject({
          control: { operation: "start", cardPublishedHead: head },
          binding: { jobId: second, threadId, allocationId: first, cardId: card.cardId },
        });
      }),
      run.dispatch,
    );
  });

  it.effect("keeps the VM running until the card's next stage has its own job", () => {
    const run = cardRun();
    return withVmChain(
      Effect.gen(function* () {
        yield* setupFlow;
        const { jobId: first } = yield* firstStage("7", "implement");
        yield* finishJob(run, first, "review");
        yield* idleVm(first);
        expect(yield* pauseDue()).toBeNull();
        const second = yield* nextStage();
        expect((yield* jobState(second))?.status).toBe("preparing");
        expect(yield* pauseDue()).toBeNull();
      }),
      run.dispatch,
    );
  });

  it.effect("ends the next stage when the VM refuses its start and lets the VM pause", () => {
    const run = cardRun();
    const refusal = "The workflow configuration is not supported by this runner.";
    return withVmChain(
      Effect.gen(function* () {
        yield* setupFlow;
        const { card, jobId: first } = yield* firstStage("7", "implement");
        yield* finishJob(run, first, "review");
        run.guest.refusesStart = refusal;
        const second = yield* nextStage();
        yield* refreshWorkflowJob(second);
        yield* refreshWorkflowJob(second);
        expect(yield* jobState(second)).toMatchObject({ status: "failed", detail: refusal });
        expect(yield* placementOf(cardThreadId(card.cardId))).toEqual({
          jobId: first,
          allocations: 1,
        });
        yield* StageRuns.sweep();
        yield* idleVm(first);
        expect(yield* pauseDue()).toBe(first);
      }),
      run.dispatch,
    );
  });

  it.effect("pauses the VM as soon as the card waits in a holding stage", () => {
    const run = cardRun();
    return withVmChain(
      Effect.gen(function* () {
        const { implement, done } = yield* setupBoard;
        const { jobId } = yield* firstStage("7", implement.stageId);
        yield* finishJob(run, jobId, done.stageId);
        yield* idleVm(jobId);
        expect(yield* pauseDue()).toBeNull();
        yield* StageRuns.sweep();
        expect(yield* pauseDue()).toBe(jobId);
      }),
      run.dispatch,
    );
  });

  it.effect("fails the next stage plainly when its saved disk cannot be restored", () => {
    const run = cardRun();
    return withVmChain(
      Effect.gen(function* () {
        yield* setupFlow;
        const { card, jobId: first } = yield* firstStage("7", "implement");
        yield* finishJob(run, first, "review");
        yield* loseVm(first);
        yield* saveDisk(cardThreadId(card.cardId), first);
        const second = yield* nextStage();
        expect(yield* jobState(second)).toMatchObject({
          status: "failed",
          detail: restoreFailedDetail,
        });
      }),
      run.dispatch,
    );
  });

  it.effect("leaves no wake claim behind when the saved disk restore is refused", () => {
    const run = cardRun();
    return withVmChain(
      Effect.gen(function* () {
        yield* setupFlow;
        const { card, jobId: first } = yield* firstStage("7", "implement");
        const threadId = cardThreadId(card.cardId);
        yield* finishJob(run, first, "review");
        yield* loseVm(first);
        yield* saveDisk(threadId, first);
        const second = yield* nextStage();
        const sql = (yield* RelayDb).$client;
        const leftovers =
          yield* sql`SELECT 1 FROM relay_workflow_vm_follow_ups WHERE job_id=${first}
          UNION ALL SELECT 1 FROM relay_thread_vm_restores WHERE thread_id=${threadId}`;
        expect(yield* jobState(second)).toMatchObject({
          status: "failed",
          detail: restoreFailedDetail,
        });
        expect(leftovers).toEqual([]);
        expect(yield* cardVm(card.cardId)).toMatchObject({
          attachJobId: null,
          wakeOperationId: null,
        });
      }).pipe(Effect.provide(Layer.mock(ThreadArtifactObjectStorage)({}))),
      run.dispatch,
      { ...vmSettings, restoreEnabled: true },
    );
  });
});

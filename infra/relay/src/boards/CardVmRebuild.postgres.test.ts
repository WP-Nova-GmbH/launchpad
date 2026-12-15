import { describe, expect, it } from "@effect/vitest";
import { CARD_REBUILD_PATCH_MAX_LENGTH } from "@t3tools/contracts/relay";
import { cardBranchName } from "@t3tools/shared/workflowStorage";
import * as Effect from "effect/Effect";
import { RelayDb } from "../db.ts";
import { refreshWorkflowJob } from "../jobs/WorkflowDispatcher.ts";
import * as BoardCards from "./BoardCards.ts";
import { readCardVm } from "./CardVmRecord.ts";
import { cardThreadId, readCardRebuildInput } from "./CardVmSql.ts";
import { setupBoard } from "./test-board.ts";
import {
  cancelStageJob,
  cardRun,
  deleteRetiredCardVm,
  finishJob,
  firstStage,
  jobState,
  loseVm,
  moveCardTo,
  nextStage,
  placementOf,
  rejectVmCreate,
  saveBackup,
  savedObjects,
  savePatch,
  setupOf,
} from "./test-card-vm.ts";
import { databaseUrl } from "./test-fixture.ts";
import { setupFlow } from "./test-settle.ts";
import { bringUpVm, withVmChain } from "./test-vm.ts";

const base = "d".repeat(40);
const patch = "diff --git a/README.md b/README.md\n+card work\n";

const recordBase = Effect.fnUntraced(function* (cardId: string) {
  const sql = (yield* RelayDb).$client;
  yield* sql`UPDATE relay_board_card_vms SET base_commit=${base} WHERE card_id=${cardId}`;
});

const rebuildInput = Effect.fnUntraced(function* (cardId: string, allocationId: string) {
  return yield* readCardRebuildInput((yield* RelayDb).$client, cardId, allocationId);
});

const lostAfterFirstStage = Effect.fnUntraced(function* (
  run: ReturnType<typeof cardRun>,
  objects: Map<string, Uint8Array>,
  saved: string | null,
) {
  yield* setupFlow;
  const { card, jobId: first } = yield* firstStage("7", "implement");
  yield* recordBase(card.cardId);
  const resultId =
    saved === null
      ? null
      : yield* savePatch(objects, { cardId: card.cardId, jobId: first, patch: saved });
  yield* finishJob(run, first, "review");
  yield* loseVm(first);
  return { cardId: card.cardId, first, resultId, second: yield* nextStage() };
});

const rebuildsAgain = Effect.fnUntraced(function* (cardId: string) {
  const threadId = cardThreadId(cardId);
  yield* moveCardTo(cardId, "implement");
  const third = yield* nextStage();
  expect(yield* jobState(third)).toMatchObject({ status: "preparing", threadId });
  expect(yield* placementOf(threadId)).toEqual({ jobId: third, allocations: 1 });
  expect((yield* setupOf(third))?.revision).toBe(base);
});

describe.skipIf(!databaseUrl)("rebuilding a card VM (PostgreSQL)", () => {
  it.effect("rebuilds a lost VM from the card's base commit and latest result", () => {
    const run = cardRun();
    const objects = new Map<string, Uint8Array>();
    return withVmChain(
      Effect.gen(function* () {
        const { cardId, resultId, second } = yield* lostAfterFirstStage(run, objects, patch);
        const threadId = cardThreadId(cardId);
        expect(yield* jobState(second)).toMatchObject({ status: "preparing", threadId });
        expect(yield* setupOf(second)).toEqual({
          branch: cardBranchName(cardId),
          revision: base,
          commitSha: base,
        });
        expect(yield* rebuildInput(cardId, second)).toEqual([{ resultId, patch }]);
        expect(yield* placementOf(threadId)).toEqual({ jobId: second, allocations: 1 });
        expect(yield* readCardVm((yield* RelayDb).$client, cardId)).toMatchObject({
          baseCommit: base,
          latestResultId: resultId,
          attachJobId: null,
        });
        yield* bringUpVm(second);
        yield* refreshWorkflowJob(second);
        expect(run.starts.at(-1)).toMatchObject({
          control: { operation: "start" },
          binding: { jobId: second, threadId, allocationId: second, cardId },
        });
      }).pipe(Effect.provide(savedObjects(objects))),
      run.dispatch,
    );
  });

  it.effect("rebuilds from the base alone when the card has no saved result", () => {
    const run = cardRun();
    const objects = new Map<string, Uint8Array>();
    return withVmChain(
      Effect.gen(function* () {
        const { cardId, second } = yield* lostAfterFirstStage(run, objects, null);
        expect((yield* setupOf(second))?.revision).toBe(base);
        expect(yield* rebuildInput(cardId, second)).toEqual([{ resultId: null, patch: null }]);
      }).pipe(Effect.provide(savedObjects(objects))),
      run.dispatch,
    );
  });

  it.effect("rebuilds from the base alone when the latest patch is too large to send", () => {
    const run = cardRun();
    const objects = new Map<string, Uint8Array>();
    const oversized = "x".repeat(CARD_REBUILD_PATCH_MAX_LENGTH + 1);
    return withVmChain(
      Effect.gen(function* () {
        const { cardId, second } = yield* lostAfterFirstStage(run, objects, oversized);
        expect((yield* setupOf(second))?.revision).toBe(base);
        expect(yield* rebuildInput(cardId, second)).toEqual([{ resultId: null, patch: null }]);
      }).pipe(Effect.provide(savedObjects(objects))),
      run.dispatch,
    );
  });

  it.effect("rebuilds the VM of a reopened card after closing deleted it", () => {
    const run = cardRun();
    const objects = new Map<string, Uint8Array>();
    return withVmChain(
      Effect.gen(function* () {
        const sql = (yield* RelayDb).$client;
        const { implement, done } = yield* setupBoard;
        const { card, jobId: first } = yield* firstStage("7", implement.stageId);
        const threadId = cardThreadId(card.cardId);
        yield* recordBase(card.cardId);
        const resultId = yield* savePatch(objects, { cardId: card.cardId, jobId: first, patch });
        yield* finishJob(run, first, done.stageId);
        yield* BoardCards.closeCard(card.cardId);
        yield* deleteRetiredCardVm(threadId);
        yield* BoardCards.reopenCard(card.cardId);
        yield* moveCardTo(card.cardId, implement.stageId);
        const second = yield* nextStage();
        expect(yield* jobState(second)).toMatchObject({ status: "preparing", threadId });
        expect(
          yield* sql`SELECT 1 FROM relay_thread_deletions WHERE thread_id=${threadId}`,
        ).toEqual([]);
        expect(yield* setupOf(second)).toMatchObject({ revision: base });
        expect(yield* rebuildInput(card.cardId, second)).toEqual([{ resultId, patch }]);
        expect(yield* placementOf(threadId)).toEqual({ jobId: second, allocations: 1 });
      }).pipe(Effect.provide(savedObjects(objects))),
      run.dispatch,
    );
  });

  it.effect("lets a later stage rebuild after the rebuilding stage is cancelled", () => {
    const run = cardRun();
    const objects = new Map<string, Uint8Array>();
    return withVmChain(
      Effect.gen(function* () {
        const { cardId, second } = yield* lostAfterFirstStage(run, objects, null);
        yield* cancelStageJob(second);
        expect((yield* jobState(second))?.status).toBe("cancelled");
        yield* rebuildsAgain(cardId);
      }).pipe(Effect.provide(savedObjects(objects))),
      run.dispatch,
    );
  });

  it.effect("lets a later stage rebuild after the rebuilt VM could not be created", () => {
    const run = cardRun();
    const objects = new Map<string, Uint8Array>();
    return withVmChain(
      Effect.gen(function* () {
        const { cardId, second } = yield* lostAfterFirstStage(run, objects, null);
        yield* rejectVmCreate(cardThreadId(cardId), second);
        yield* refreshWorkflowJob(second);
        expect(yield* jobState(second)).toMatchObject({
          status: "failed",
          detail:
            "VM creation was rejected. Check the compute host configuration and start a new run.",
        });
        yield* rebuildsAgain(cardId);
      }).pipe(Effect.provide(savedObjects(objects))),
      run.dispatch,
    );
  });

  it.effect("deletes a closed card's saved VM after its rebuild was cancelled", () => {
    const run = cardRun();
    const objects = new Map<string, Uint8Array>();
    return withVmChain(
      Effect.gen(function* () {
        const sql = (yield* RelayDb).$client;
        const { cardId, first, second } = yield* lostAfterFirstStage(run, objects, null);
        const threadId = cardThreadId(cardId);
        yield* saveBackup(first);
        yield* cancelStageJob(second);
        yield* BoardCards.closeCard(cardId);
        yield* deleteRetiredCardVm(threadId);
        expect(
          yield* sql`SELECT phase FROM relay_thread_deletions WHERE thread_id=${threadId}`,
        ).toEqual([{ phase: "completed" }]);
      }).pipe(Effect.provide(savedObjects(objects))),
      run.dispatch,
    );
  });
});

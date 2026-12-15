import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { RelayDb } from "../db.ts";
import { refreshWorkflowJob } from "../jobs/WorkflowDispatcher.ts";
import * as BoardCardReads from "./BoardCardReads.ts";
import { readCardVm } from "./CardVmRecord.ts";
import { cardThreadId, readCardRebuildInput } from "./CardVmSql.ts";
import * as StageRuns from "./StageRuns.ts";
import { readCard, setupBoard } from "./test-board.ts";
import {
  cardRun,
  deleteRetiredCardVm,
  finishJob,
  firstStage,
  jobState,
  moveCardTo,
  nextStage,
  placementOf,
  savedObjects,
  savePatch,
  setupOf,
} from "./test-card-vm.ts";
import { databaseUrl } from "./test-fixture.ts";
import { withVmChain } from "./test-vm.ts";

const oldBase = "d".repeat(40);
const patch = "diff --git a/README.md b/README.md\n+old card work\n";

const conversationOf = (cardId: string) =>
  BoardCardReads.readCard("repo", cardId).pipe(
    Effect.map((detail) => detail?.workspace?.conversationJobId),
  );

describe.skipIf(!databaseUrl)("resetting a card's VM (PostgreSQL)", () => {
  it.effect("starts the next stage in a fresh VM only after the old one is deleted", () => {
    const run = cardRun();
    const objects = new Map<string, Uint8Array>();
    return withVmChain(
      Effect.gen(function* () {
        const sql = (yield* RelayDb).$client;
        const { todo, implement, done } = yield* setupBoard;
        const { card, jobId: first } = yield* firstStage("7", implement.stageId);
        const threadId = cardThreadId(card.cardId);
        const freshBase = (yield* setupOf(first))?.revision;
        yield* sql`UPDATE relay_board_card_vms SET base_commit=${oldBase}
          WHERE card_id=${card.cardId}`;
        yield* savePatch(objects, { cardId: card.cardId, jobId: first, patch });
        yield* finishJob(run, first, done.stageId);
        expect(yield* conversationOf(card.cardId)).toBe(first);

        const seen = yield* readCard(card.cardId);
        const reset = yield* StageRuns.resetPersonCard({
          cardId: card.cardId,
          expectedRevision: seen?.revision ?? 0,
          userId: "maintainer",
        });
        expect(reset.stageId).toBe(todo.stageId);
        expect(yield* conversationOf(card.cardId)).toBeNull();
        yield* moveCardTo(card.cardId, implement.stageId);
        const second = yield* nextStage();
        yield* refreshWorkflowJob(second);
        expect((yield* jobState(second))?.status).toBe("queued");
        expect(yield* placementOf(threadId)).toMatchObject({ jobId: first });

        yield* deleteRetiredCardVm(threadId);
        yield* refreshWorkflowJob(second);
        expect(yield* jobState(second)).toMatchObject({ status: "preparing", threadId });
        expect((yield* setupOf(second))?.revision).toBe(freshBase);
        expect(freshBase).not.toBe(oldBase);
        expect(yield* readCardRebuildInput(sql, card.cardId, second)).toEqual([]);
        expect(yield* readCardVm(sql, card.cardId)).toMatchObject({
          baseCommit: freshBase,
          latestResultId: null,
          predatesReset: false,
        });
      }).pipe(Effect.provide(savedObjects(objects))),
      run.dispatch,
    );
  });

  it.effect("runs a first stage with steps in a VM that counts as after the reset", () => {
    const run = cardRun();
    return withVmChain(
      Effect.gen(function* () {
        const sql = (yield* RelayDb).$client;
        const { implement, done } = yield* setupBoard;
        const { card, jobId: first } = yield* firstStage("8", implement.stageId);
        const threadId = cardThreadId(card.cardId);
        yield* sql`UPDATE relay_boards SET landing_stage_id=${implement.stageId}
          WHERE board_id=${card.boardId}`;
        yield* finishJob(run, first, done.stageId);

        const seen = yield* readCard(card.cardId);
        const reset = yield* StageRuns.resetPersonCard({
          cardId: card.cardId,
          expectedRevision: seen?.revision ?? 0,
          userId: "maintainer",
        });
        expect(reset.stageId).toBe(implement.stageId);
        const second = yield* nextStage();
        yield* refreshWorkflowJob(second);
        expect((yield* jobState(second))?.status).toBe("queued");

        yield* deleteRetiredCardVm(threadId);
        yield* refreshWorkflowJob(second);
        expect(yield* jobState(second)).toMatchObject({ status: "preparing", threadId });
        expect(yield* readCardVm(sql, card.cardId)).toMatchObject({ predatesReset: false });
      }),
      run.dispatch,
    );
  });
});

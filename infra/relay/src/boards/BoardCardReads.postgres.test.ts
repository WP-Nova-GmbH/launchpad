import { describe, expect, it } from "@effect/vitest";
import type { WorkflowQueueReason } from "@t3tools/contracts/workflows";
import * as Effect from "effect/Effect";
import { make as makeWorkflows, type WorkflowJobRecord } from "../jobs/Workflows.ts";
import * as BoardCardReads from "./BoardCardReads.ts";
import * as BoardCards from "./BoardCards.ts";
import { activeVisit, openCard, person, resave, setupBoard } from "./test-board.ts";
import { databaseUrl, withDatabase } from "./test-fixture.ts";

const job = (
  jobId: string,
  status: WorkflowJobRecord["status"],
  queueReason?: WorkflowQueueReason,
): WorkflowJobRecord => ({
  jobId,
  repositoryId: "repo",
  organizationId: "org",
  submitterUserId: "author",
  repositoryCanonicalKey: null,
  status,
  revision: 0,
  leaseUntil: null,
  pendingControl: null,
  checkedAt: "2026-12-03T10:00:00.000Z",
  createdAt: "2026-12-03T10:00:00.000Z",
  record: {
    jobId,
    repositoryId: "repo",
    workflowId: "workflow",
    runtime: null,
    instruction: "Work the card",
    status,
    detail: null,
    workflow: null,
    progress: null,
    createdAt: "2026-12-03T10:00:00.000Z",
    updatedAt: "2026-12-03T10:00:00.000Z",
    ...(queueReason ? { queueReason } : {}),
  },
});

const range = (count: number) => Array.from({ length: count }, (_, index) => String(index));

describe.skipIf(!databaseUrl)("board card reads (PostgreSQL)", () => {
  it.effect("lists open cards with their current job's status and the shared attention rule", () =>
    withDatabase(
      Effect.gen(function* () {
        const { board } = yield* setupBoard;
        const workflows = yield* makeWorkflows;
        const waiting = yield* openCard("1");
        const queued = yield* openCard("2");
        const idle = yield* openCard("3");
        yield* BoardCards.closeCard((yield* openCard("4")).cardId);
        const waitingForVm = yield* openCard("5");
        const blocked = yield* openCard("6");
        const busy = { code: "environment_busy", retryAt: null } as const;
        const vmCapacity = { code: "vm_waiting_capacity", retryAt: null } as const;
        const unavailable = { code: "workflow_unavailable", retryAt: null } as const;
        yield* workflows.createJob(job("first-attempt", "failed"));
        yield* workflows.createJob(job("second-attempt", "awaiting_review"));
        yield* workflows.createJob(job("queued", "queued", busy));
        yield* workflows.createJob(job("vm", "queued", vmCapacity));
        yield* workflows.createJob(job("preparing", "preparing", unavailable));
        yield* BoardCards.recordVisitJob(activeVisit(waiting), "first-attempt");
        yield* BoardCards.recordVisitJob(activeVisit(waiting), "second-attempt");
        yield* BoardCards.recordVisitJob(activeVisit(queued), "queued");
        yield* BoardCards.recordVisitJob(activeVisit(waitingForVm), "vm");
        yield* BoardCards.recordVisitJob(activeVisit(blocked), "preparing");

        const snapshot = yield* BoardCardReads.openCards(board.boardId);
        expect(snapshot.truncated).toBe(false);
        expect(
          Object.fromEntries(snapshot.cards.map(({ issue, job }) => [issue.identifier, job])),
        ).toEqual({
          "ENG-1": {
            jobId: "second-attempt",
            status: "awaiting_review",
            queueReason: null,
            needsAttention: true,
          },
          "ENG-2": { jobId: "queued", status: "queued", queueReason: busy, needsAttention: false },
          "ENG-3": null,
          "ENG-5": {
            jobId: "vm",
            status: "queued",
            queueReason: vmCapacity,
            needsAttention: false,
          },
          "ENG-6": {
            jobId: "preparing",
            status: "preparing",
            queueReason: unavailable,
            needsAttention: true,
          },
        });
        expect(snapshot.cards.find(({ cardId }) => cardId === idle.cardId)).toEqual({
          ...idle,
          job: null,
        });
      }),
    ),
  );

  it.effect("caps the board read at 500 open cards and says so", () =>
    withDatabase(
      Effect.gen(function* () {
        const { board } = yield* setupBoard;
        yield* Effect.forEach(range(500), openCard, { concurrency: 8, discard: true });
        const full = yield* BoardCardReads.openCards(board.boardId);
        expect([full.cards.length, full.truncated]).toEqual([500, false]);
        yield* openCard("one-more");
        const capped = yield* BoardCardReads.openCards(board.boardId);
        expect([capped.cards.length, capped.truncated]).toEqual([500, true]);
      }),
    ),
  );

  it.effect("returns every visit with the stage name it had, after a rename and removal", () =>
    withDatabase(
      Effect.gen(function* () {
        const { board, todo, implement, done } = yield* setupBoard;
        const card = yield* openCard("1");
        const moved = yield* BoardCards.moveCard({
          cardId: card.cardId,
          expectedRevision: card.revision,
          stageId: implement.stageId,
          entry: person,
        });
        yield* BoardCards.setHandoffNote(activeVisit(moved), "Built the feature.");
        const renamed = yield* resave(
          board,
          [todo, { ...implement, name: "Build" }, done],
          todo.stageId,
        );
        yield* BoardCards.moveCard({
          cardId: card.cardId,
          expectedRevision: moved.revision,
          stageId: done.stageId,
          entry: person,
        });
        yield* resave(renamed, [todo, done], todo.stageId);

        const detail = yield* BoardCardReads.readCard("repo", card.cardId);
        expect(detail?.card.stageId).toBe(done.stageId);
        expect(
          detail?.visits.map(({ stageId, stageName, handoffNote }) => [
            stageId,
            stageName,
            handoffNote,
          ]),
        ).toEqual([
          [todo.stageId, "Todo", null],
          [implement.stageId, "Implement", "Built the feature."],
          [done.stageId, "Done", null],
        ]);
        expect(yield* BoardCardReads.readCard("repo-2", card.cardId)).toBeNull();
        expect(yield* BoardCardReads.readCard("repo", "missing")).toBeNull();
      }),
    ),
  );

  it.effect("pages closed cards newest first with a cursor", () =>
    withDatabase(
      Effect.gen(function* () {
        yield* setupBoard;
        const cards = yield* Effect.forEach(range(53), openCard, { concurrency: 8 });
        yield* openCard("still-open");
        const closed = yield* Effect.forEach(cards, ({ cardId }) => BoardCards.closeCard(cardId));

        const first = yield* BoardCardReads.pageClosedCards("repo", undefined);
        expect(first.cards).toHaveLength(50);
        expect(first.nextCursor).toEqual(expect.any(String));
        const second = yield* BoardCardReads.pageClosedCards("repo", first.nextCursor ?? undefined);
        expect([second.cards.length, second.nextCursor]).toEqual([3, null]);

        const paged = [...first.cards, ...second.cards];
        const newestFirst = closed.toSorted(
          (a, b) =>
            (b.closedAt ?? "").localeCompare(a.closedAt ?? "") || b.cardId.localeCompare(a.cardId),
        );
        expect(paged).toEqual(newestFirst);

        for (const cursor of [first.nextCursor ?? "", "not a cursor"])
          expect((yield* Effect.flip(BoardCardReads.pageClosedCards("repo-2", cursor)))._tag).toBe(
            "WorkflowInvalidError",
          );
        expect(yield* BoardCardReads.pageClosedCards("repo-2", undefined)).toEqual({
          cards: [],
          nextCursor: null,
        });
      }),
    ),
  );
});

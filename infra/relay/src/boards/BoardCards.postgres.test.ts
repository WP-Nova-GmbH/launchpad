import { describe, expect, it } from "@effect/vitest";
import { WORKFLOW_CONVERSATION_REASON_LIMIT } from "@t3tools/contracts/workflows";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import { RelayDb } from "../db.ts";
import * as BoardCardReads from "./BoardCardReads.ts";
import * as BoardCards from "./BoardCards.ts";
import * as Boards from "./Boards.ts";
import {
  activeVisit,
  awaitUntil,
  backendPid,
  blockedBy,
  issue,
  moveWhileWaiting,
  openCard,
  person,
  readCard,
  resave,
  scope,
  setupBoard,
  visitsOf,
  waiterOf,
} from "./test-board.ts";

const lateStop = { reason: "job_failed", detail: "Late", at: "2026-12-03T10:00:00.000Z" } as const;
import { databaseUrl, withDatabase } from "./test-fixture.ts";

describe.skipIf(!databaseUrl)("board cards (PostgreSQL)", () => {
  it.effect("creates one card per issue in the landing stage, even when two creates race", () =>
    withDatabase(
      Effect.gen(function* () {
        const { todo } = yield* setupBoard;
        const first = yield* BoardCards.createCard(scope, issue("1"));
        expect(first.created).toBe(true);
        expect(first.card).toMatchObject({
          repositoryId: "repo",
          issue: issue("1"),
          stageId: todo.stageId,
          state: "open",
          stop: null,
          firstAgentStartedAt: null,
          revision: 1,
          closedAt: null,
        });
        expect(yield* BoardCards.createCard(scope, { ...issue("1"), title: "Renamed" })).toEqual({
          card: first.card,
          created: false,
        });
        expect(yield* visitsOf(first.card.cardId)).toEqual([
          { stageName: "Todo", entry: { by: "linear" }, jobIds: [], active: true },
        ]);

        const raced = yield* Effect.all(
          [BoardCards.createCard(scope, issue("2")), BoardCards.createCard(scope, issue("2"))],
          { concurrency: "unbounded" },
        );
        expect(raced.map(({ created }) => created).toSorted()).toEqual([false, true]);
        expect(new Set(raced.map(({ card }) => card.cardId)).size).toBe(1);

        const noBoard = { organizationId: "org", repositoryId: "repo-2" };
        expect((yield* Effect.flip(BoardCards.createCard(noBoard, issue("1"))))._tag).toBe(
          "WorkflowConflictError",
        );
      }),
    ),
  );

  it.effect("sets and clears a stop without a new revision, and a move clears it", () =>
    withDatabase(
      Effect.gen(function* () {
        const { implement, done } = yield* setupBoard;
        const card = yield* openCard("1");
        const stopped = yield* BoardCards.setStop(activeVisit(card), {
          reason: "job_failed",
          detail: "Tests failed",
          at: "2026-12-03T10:00:00.000Z",
        });
        expect(stopped).toMatchObject({
          stageId: card.stageId,
          activeVisitId: card.activeVisitId,
          revision: card.revision,
          stop: { reason: "job_failed", detail: "Tests failed" },
        });
        expect(yield* BoardCards.setStop(activeVisit(card), null)).toEqual(card);
        yield* BoardCards.setStop(activeVisit(card), lateStop);

        const byPerson = yield* BoardCards.moveCard({
          cardId: card.cardId,
          expectedRevision: card.revision,
          stageId: implement.stageId,
          entry: person,
        });
        expect(byPerson).toMatchObject({ stageId: implement.stageId, stop: null, revision: 2 });
        const fromVisitId = activeVisit(byPerson);
        const byAgent = yield* BoardCards.moveCard({
          cardId: card.cardId,
          expectedRevision: byPerson.revision,
          stageId: done.stageId,
          entry: { by: "agent", fromVisitId, reason: "Tests pass" },
        });
        expect(byAgent.stageId).toBe(done.stageId);
        expect(yield* visitsOf(card.cardId)).toEqual([
          { stageName: "Todo", entry: { by: "linear" }, jobIds: [], active: false },
          { stageName: "Implement", entry: person, jobIds: [], active: false },
          {
            stageName: "Done",
            entry: { by: "agent", fromVisitId, reason: "Tests pass" },
            jobIds: [],
            active: true,
          },
        ]);
      }),
    ),
  );

  it.effect("refuses a stale, closed, superseded or removed-stage move and changes nothing", () =>
    withDatabase(
      Effect.gen(function* () {
        const { board, todo, implement, done } = yield* setupBoard;
        const card = yield* openCard("1");
        const move = (change: Partial<BoardCards.CardMove>) =>
          Effect.flip(
            BoardCards.moveCard({
              cardId: card.cardId,
              expectedRevision: card.revision,
              stageId: implement.stageId,
              entry: person,
              ...change,
            }),
          );
        expect(yield* move({ expectedRevision: card.revision + 1 })).toMatchObject({
          _tag: "WorkflowConflictError",
          message: "This card changed. Reload the board before moving it.",
        });
        expect(
          yield* move({ entry: { by: "agent", fromVisitId: "earlier", reason: "Done" } }),
        ).toMatchObject({ _tag: "WorkflowConflictError" });
        yield* resave(board, [todo, done], todo.stageId);
        expect(yield* move({})).toMatchObject({
          _tag: "WorkflowInvalidError",
          message: "That stage is not on this board.",
        });
        expect(yield* readCard(card.cardId)).toEqual(card);
        expect(yield* visitsOf(card.cardId)).toHaveLength(1);

        const closed = yield* BoardCards.closeCard(card.cardId);
        expect(
          yield* move({ expectedRevision: closed.revision, stageId: done.stageId }),
        ).toMatchObject({
          _tag: "WorkflowConflictError",
          message: "This card is closed. Reload the board.",
        });
        expect(yield* readCard(card.cardId)).toEqual(closed);
      }),
    ),
  );

  it.effect("closes a card and reopens it in the current landing stage with its visits kept", () =>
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
        const started = yield* BoardCards.markAgentStarted(card.cardId);
        expect(started.first).toBe(true);
        expect(started.card.firstAgentStartedAt).toEqual(expect.any(String));
        expect(yield* BoardCards.markAgentStarted(card.cardId)).toEqual({
          card: started.card,
          first: false,
        });
        expect(started.card.revision).toBe(moved.revision);

        const closed = yield* BoardCards.closeCard(card.cardId);
        expect(closed).toMatchObject({ state: "closed", activeVisitId: null });
        expect(closed.closedAt).toEqual(expect.any(String));
        expect(yield* BoardCards.closeCard(card.cardId)).toEqual(closed);
        expect((yield* Effect.flip(BoardCards.markAgentStarted(card.cardId)))._tag).toBe(
          "WorkflowConflictError",
        );

        yield* resave(board, [todo, implement, done], implement.stageId);
        const reopened = yield* BoardCards.reopenCard(card.cardId);
        expect(reopened).toMatchObject({
          state: "open",
          stageId: implement.stageId,
          stop: null,
          firstAgentStartedAt: null,
          closedAt: null,
        });
        expect(reopened.activeVisitId).not.toBe(moved.activeVisitId);
        expect(yield* BoardCards.reopenCard(card.cardId)).toEqual(reopened);
        expect(yield* visitsOf(card.cardId)).toEqual([
          { stageName: "Todo", entry: { by: "linear" }, jobIds: [], active: false },
          { stageName: "Implement", entry: person, jobIds: [], active: false },
          { stageName: "Implement", entry: { by: "linear" }, jobIds: [], active: true },
        ]);
        expect((yield* BoardCards.markAgentStarted(card.cardId)).first).toBe(true);
      }),
    ),
  );

  it.effect("keeps a visit's jobs in order and replaces its handoff note", () =>
    withDatabase(
      Effect.gen(function* () {
        const { implement } = yield* setupBoard;
        const card = yield* openCard("1");
        const visitId = activeVisit(card);
        yield* BoardCards.recordVisitJob(visitId, "job-1");
        yield* BoardCards.recordVisitJob(visitId, "job-2");
        expect((yield* BoardCards.recordVisitJob(visitId, "job-1")).jobIds).toEqual([
          "job-1",
          "job-2",
        ]);

        expect((yield* BoardCards.setHandoffNote(visitId, "  First pass  ")).handoffNote).toBe(
          "First pass",
        );
        const longest = "n".repeat(8_000);
        expect((yield* BoardCards.setHandoffNote(visitId, longest)).handoffNote).toBe(longest);
        expect(yield* Effect.flip(BoardCards.setHandoffNote(visitId, `${longest}n`))).toMatchObject(
          {
            _tag: "WorkflowInvalidError",
            message: "A handoff note can be at most 8,000 characters.",
          },
        );
        expect((yield* Effect.flip(BoardCards.setHandoffNote(visitId, "   ")))._tag).toBe(
          "WorkflowInvalidError",
        );

        yield* BoardCards.moveCard({
          cardId: card.cardId,
          expectedRevision: card.revision,
          stageId: implement.stageId,
          entry: person,
        });
        expect(yield* Effect.flip(BoardCards.recordVisitJob(visitId, "job-3"))).toMatchObject({
          message: "This card has moved on from that stage.",
        });
        expect(yield* Effect.flip(BoardCards.setStop(visitId, lateStop))).toMatchObject({
          message: "This card has moved on from that stage.",
        });
        expect((yield* readCard(card.cardId))?.stop).toBeNull();
        const sql = (yield* RelayDb).$client;
        expect(
          yield* sql`SELECT job_ids AS "jobIds", handoff_note AS "handoffNote"
            FROM relay_board_stage_visits WHERE visit_id=${visitId}`,
        ).toEqual([{ jobIds: ["job-1", "job-2"], handoffNote: longest }]);
      }),
    ),
  );

  it.effect("keeps a stage that holds open cards and removes one with only closed cards", () =>
    withDatabase(
      Effect.gen(function* () {
        const { board, todo, implement, done } = yield* setupBoard;
        const card = yield* openCard("1");
        yield* BoardCards.moveCard({
          cardId: card.cardId,
          expectedRevision: card.revision,
          stageId: implement.stageId,
          entry: person,
        });
        expect(yield* Effect.flip(resave(board, [todo, done], todo.stageId))).toMatchObject({
          _tag: "WorkflowInvalidError",
          message:
            '"Implement" still holds open cards. Move them to another stage before removing it.',
        });
        expect(yield* Boards.read("repo")).toEqual(board);

        yield* BoardCards.closeCard(card.cardId);
        const saved = yield* resave(board, [todo, done], todo.stageId);
        expect(saved.stages.map(({ name }) => name)).toEqual(["Todo", "Done"]);
      }),
    ),
  );

  it.effect("refuses a move into a stage that a save is removing at that moment", () =>
    withDatabase(
      Effect.gen(function* () {
        const sql = (yield* RelayDb).$client;
        const { board, todo, implement, done } = yield* setupBoard;
        const card = yield* openCard("1");
        const held = yield* Deferred.make<number>();
        const release = yield* Deferred.make<void>();
        const holder = yield* Effect.forkChild(
          sql.withTransaction(
            Effect.gen(function* () {
              yield* sql`SELECT 1 FROM relay_board_stages
                WHERE stage_id=${implement.stageId} FOR NO KEY UPDATE`;
              yield* Deferred.succeed(held, yield* backendPid(sql));
              yield* Deferred.await(release);
            }),
          ),
        );
        const removal = yield* Effect.forkChild(resave(board, [todo, done], todo.stageId));
        const savePid = yield* waiterOf(sql, yield* Deferred.await(held));
        const move = yield* Effect.forkChild(
          Effect.flip(
            BoardCards.moveCard({
              cardId: card.cardId,
              expectedRevision: card.revision,
              stageId: implement.stageId,
              entry: person,
            }),
          ),
        );
        yield* awaitUntil(
          sql,
          `${blockedBy(savePid)} OR EXISTS (SELECT 1 FROM relay_board_cards WHERE stage_id='${implement.stageId}')`,
        );
        yield* Deferred.succeed(release, undefined);
        yield* Fiber.join(holder);

        expect((yield* Fiber.join(removal)).stages.map(({ name }) => name)).toEqual([
          "Todo",
          "Done",
        ]);
        expect(yield* Fiber.join(move)).toMatchObject({
          _tag: "WorkflowInvalidError",
          message: "That stage is not on this board.",
        });
        expect(yield* readCard(card.cardId)).toEqual(card);
      }),
    ),
  );

  it.effect("refuses a stop or job for a visit the card left while it waited", () =>
    withDatabase(
      Effect.gen(function* () {
        const { implement } = yield* setupBoard;
        const stopped = yield* openCard("1");
        const stopRace = yield* moveWhileWaiting(
          stopped,
          implement.stageId,
          BoardCards.setStop(activeVisit(stopped), lateStop),
        );
        expect(stopRace.refused.message).toBe("This card has moved on from that stage.");
        expect(yield* readCard(stopped.cardId)).toEqual(stopRace.moved);
        expect(stopRace.moved).toMatchObject({ stageId: implement.stageId, stop: null });

        const working = yield* openCard("2");
        const jobRace = yield* moveWhileWaiting(
          working,
          implement.stageId,
          BoardCards.recordVisitJob(activeVisit(working), "job-1"),
        );
        expect(jobRace.refused.message).toBe("This card has moved on from that stage.");
        expect((yield* visitsOf(working.cardId)).map(({ jobIds }) => jobIds)).toEqual([[], []]);
      }),
    ),
  );

  it.effect("refuses card input the board could not show and changes nothing", () =>
    withDatabase(
      Effect.gen(function* () {
        const { board, implement } = yield* setupBoard;
        const card = yield* openCard("1");
        const visitId = activeVisit(card);
        const refusals = yield* Effect.all([
          Effect.flip(BoardCards.createCard(scope, { ...issue("2"), title: "t".repeat(4_097) })),
          Effect.flip(BoardCards.setStop(visitId, { ...lateStop, detail: "d".repeat(2_001) })),
          Effect.flip(
            BoardCards.moveCard<never, never>({
              cardId: card.cardId,
              expectedRevision: card.revision,
              stageId: implement.stageId,
              entry: {
                by: "agent",
                fromVisitId: visitId,
                reason: "r".repeat(WORKFLOW_CONVERSATION_REASON_LIMIT + 1),
              },
            }),
          ),
          Effect.flip(BoardCards.recordVisitJob(visitId, " ")),
        ]);
        expect(refusals.map(({ _tag }) => _tag)).toEqual(Array(4).fill("WorkflowInvalidError"));
        expect(refusals[1]?.message).toBe(
          "A card stop needs a known reason and a detail of at most 2,000 characters.",
        );
        expect(yield* readCard(card.cardId)).toEqual(card);
        expect(yield* visitsOf(card.cardId)).toEqual([
          { stageName: "Todo", entry: { by: "linear" }, jobIds: [], active: true },
        ]);
        const { cards } = yield* BoardCardReads.openCards(board.boardId);
        expect(cards.map(({ cardId }) => cardId)).toEqual([card.cardId]);
      }),
    ),
  );
});

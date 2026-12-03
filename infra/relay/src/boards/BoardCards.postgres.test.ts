import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import { RelayDb } from "../db.ts";
import * as BoardCards from "./BoardCards.ts";
import * as Boards from "./Boards.ts";
import {
  activeVisit,
  issue,
  openCard,
  person,
  readCard,
  resave,
  scope,
  setupBoard,
  visitsOf,
} from "./test-board.ts";
import { databaseUrl, withBoardDatabase } from "./test-fixture.ts";

describe.skipIf(!databaseUrl)("board cards (PostgreSQL)", () => {
  it.effect("creates one card per issue in the landing stage, even when two creates race", () =>
    withBoardDatabase(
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

  it.effect("moves a card, records how it arrived and clears its stop", () =>
    withBoardDatabase(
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
          revision: 2,
          stop: { reason: "job_failed", detail: "Tests failed" },
        });

        const byPerson = yield* BoardCards.moveCard({
          cardId: card.cardId,
          expectedRevision: stopped.revision,
          stageId: implement.stageId,
          entry: person,
        });
        expect(byPerson).toMatchObject({ stageId: implement.stageId, stop: null, revision: 3 });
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
    withBoardDatabase(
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
    withBoardDatabase(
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
        expect(started.card.revision).toBe(moved.revision + 1);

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
    withBoardDatabase(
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
        const stop = {
          reason: "job_failed",
          detail: "Late",
          at: "2026-12-03T10:00:00.000Z",
        } as const;
        expect(yield* Effect.flip(BoardCards.recordVisitJob(visitId, "job-3"))).toMatchObject({
          message: "This card has moved on from that stage.",
        });
        expect(yield* Effect.flip(BoardCards.setStop(visitId, stop))).toMatchObject({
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
    withBoardDatabase(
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

  it.effect("lets only one of a stage removal and a move into that stage succeed", () =>
    withBoardDatabase(
      Effect.gen(function* () {
        const { todo, implement, done } = yield* setupBoard;
        for (const round of ["1", "2", "3", "4"]) {
          const current = yield* Boards.read("repo");
          if (!current) throw new Error("The board exists.");
          const board = yield* resave(current, [todo, implement, done], todo.stageId);
          const card = yield* openCard(round);
          const [removal, move] = yield* Effect.all(
            [
              Effect.exit(resave(board, [todo, done], todo.stageId)),
              Effect.exit(
                BoardCards.moveCard({
                  cardId: card.cardId,
                  expectedRevision: card.revision,
                  stageId: implement.stageId,
                  entry: person,
                }),
              ),
            ],
            { concurrency: "unbounded" },
          );
          const moveWon = Exit.isSuccess(move);
          const after = yield* Boards.read("repo");
          expect({
            round,
            removalWon: Exit.isSuccess(removal),
            stageKept: after?.stages.some(({ stageId }) => stageId === implement.stageId),
            cardMoved: (yield* readCard(card.cardId))?.stageId === implement.stageId,
          }).toEqual({ round, removalWon: !moveWon, stageKept: moveWon, cardMoved: moveWon });
          yield* BoardCards.closeCard(card.cardId);
        }
      }),
    ),
  );
});

import { describe, expect, it } from "@effect/vitest";
import {
  BOARD_TRAIL_VISIT_LIMIT,
  type BoardCard,
  type VisitEntry,
} from "@t3tools/contracts/boards";
import * as Effect from "effect/Effect";
import { RelayDb } from "../db.ts";
import * as BoardCards from "./BoardCards.ts";
import * as Boards from "./Boards.ts";
import { cardTrails } from "./BoardTrails.ts";
import { activeVisit, openCard, person, setupBoard } from "./test-board.ts";
import { databaseUrl, withDatabase } from "./test-fixture.ts";

const failed = { reason: "job_failed", detail: "Failed", at: "2026-12-03T10:00:00.000Z" } as const;

const move = (card: BoardCard, stageId: string, entry: VisitEntry = person) =>
  BoardCards.moveCard({ cardId: card.cardId, expectedRevision: card.revision, stageId, entry });

const settleWith = (visitId: string, jobIds: ReadonlyArray<string>, settledJobId: string) =>
  Effect.gen(function* () {
    const sql = (yield* RelayDb).$client;
    yield* sql`UPDATE relay_board_stage_visits
      SET job_ids=${sql.json(jobIds)}, settled_job_id=${settledJobId} WHERE visit_id=${visitId}`;
  });

const trailsOf = (cardIds: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    return yield* cardTrails((yield* RelayDb).$client, cardIds);
  });

describe.skipIf(!databaseUrl)("board card trails (PostgreSQL)", () => {
  it.effect("marks who moved each visit and which visits stopped", () =>
    withDatabase(
      Effect.gen(function* () {
        const { todo, implement, done } = yield* setupBoard;
        const card = yield* openCard("1");
        const working = yield* move(card, implement.stageId);
        yield* settleWith(activeVisit(working), ["first"], "first");
        const handedOff = yield* move(working, done.stageId, {
          by: "agent",
          fromVisitId: activeVisit(working),
          reason: "Implemented",
        });
        const reopened = yield* move(handedOff, implement.stageId);
        yield* settleWith(activeVisit(reopened), ["second"], "second");
        const halted = yield* BoardCards.setStop(activeVisit(reopened), failed);
        expect((yield* trailsOf([card.cardId]))[card.cardId]?.visits.at(-1)).toMatchObject({
          stopped: true,
        });
        const rerunning = yield* move(halted, todo.stageId);
        yield* settleWith(activeVisit(rerunning), ["third", "fourth"], "third");

        expect(yield* trailsOf([card.cardId, "missing"])).toEqual({
          [card.cardId]: {
            visitCount: 5,
            visits: [
              { stageId: todo.stageId, stageName: "Todo", by: "linear", stopped: false },
              { stageId: implement.stageId, stageName: "Implement", by: "person", stopped: false },
              { stageId: done.stageId, stageName: "Done", by: "agent", stopped: false },
              { stageId: implement.stageId, stageName: "Implement", by: "person", stopped: true },
              { stageId: todo.stageId, stageName: "Todo", by: "person", stopped: false },
            ],
          },
        });
        expect(yield* trailsOf([])).toEqual({});
      }),
    ),
  );

  it.effect("marks the visit a person's reset started", () =>
    withDatabase(
      Effect.gen(function* () {
        const { todo, implement } = yield* setupBoard;
        const card = yield* openCard("1");
        const working = yield* move(card, implement.stageId);
        yield* move(working, todo.stageId, { ...person, reset: true });

        expect((yield* trailsOf([card.cardId]))[card.cardId]?.visits).toEqual([
          { stageId: todo.stageId, stageName: "Todo", by: "linear", stopped: false },
          { stageId: implement.stageId, stageName: "Implement", by: "person", stopped: false },
          { stageId: todo.stageId, stageName: "Todo", by: "person", reset: true, stopped: false },
        ]);
      }),
    ),
  );

  it.effect("returns the trails of the board's open cards with the board read", () =>
    withDatabase(
      Effect.gen(function* () {
        const { todo, implement } = yield* setupBoard;
        const card = yield* openCard("1");
        yield* move(card, implement.stageId);
        const closed = yield* openCard("2");
        yield* BoardCards.closeCard(closed.cardId);

        const read = yield* Boards.snapshot("repo");

        expect(read.cards.map(({ cardId }) => cardId)).toEqual([card.cardId]);
        expect("trails" in read ? read.trails : undefined).toEqual({
          [card.cardId]: {
            visitCount: 2,
            visits: [
              { stageId: todo.stageId, stageName: "Todo", by: "linear", stopped: false },
              { stageId: implement.stageId, stageName: "Implement", by: "person", stopped: false },
            ],
          },
        });
      }),
    ),
  );

  it.effect("keeps only the most recent visits of a long trail", () =>
    withDatabase(
      Effect.gen(function* () {
        const { todo, implement } = yield* setupBoard;
        let card = yield* openCard("1");
        const moves = BOARD_TRAIL_VISIT_LIMIT + 2;
        for (let index = 0; index < moves; index++)
          card = yield* move(card, index % 2 === 0 ? implement.stageId : todo.stageId);
        const trail = (yield* trailsOf([card.cardId]))[card.cardId];
        expect(trail?.visitCount).toBe(moves + 1);
        expect(trail?.visits).toHaveLength(BOARD_TRAIL_VISIT_LIMIT);
        expect(trail?.visits.at(-1)).toMatchObject({ stageId: todo.stageId, by: "person" });
        expect(trail?.visits.every((visit) => visit.by === "person")).toBe(true);
      }),
    ),
  );
});

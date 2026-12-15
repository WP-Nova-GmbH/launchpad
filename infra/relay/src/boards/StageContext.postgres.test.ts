import { describe, expect, it } from "@effect/vitest";
import type { BoardCard } from "@t3tools/contracts/boards";
import * as Effect from "effect/Effect";
import { RelayDb } from "../db.ts";
import * as BoardCards from "./BoardCards.ts";
import { readStageNotes } from "./StageContext.ts";
import { activeVisit, openCard, person, resave, setupBoard } from "./test-board.ts";
import { databaseUrl, withDatabase } from "./test-fixture.ts";

const leave = (card: BoardCard, note: string, stageId: string) =>
  BoardCards.setHandoffNote(activeVisit(card), note).pipe(
    Effect.andThen(
      BoardCards.moveCard({
        cardId: card.cardId,
        expectedRevision: card.revision,
        stageId,
        entry: person,
      }),
    ),
  );

describe.skipIf(!databaseUrl)("stage notes (PostgreSQL)", () => {
  it.effect("keep each stage's latest note, most recently left first, under its name then", () =>
    withDatabase(
      Effect.gen(function* () {
        const { board, todo, implement, done } = yield* setupBoard;
        const sql = (yield* RelayDb).$client;
        const notes = () => readStageNotes(sql, card.cardId);
        let card = yield* openCard("1");
        card = yield* leave(card, "Triaged.", implement.stageId);
        card = yield* leave(card, "Built the first version.", todo.stageId);
        yield* resave(board, [todo, { ...implement, name: "Build" }, done], todo.stageId);
        card = yield* leave(card, "Sent back for a rework.", implement.stageId);
        expect(yield* notes()).toEqual([
          { stageName: "Todo", note: "Sent back for a rework." },
          { stageName: "Implement", note: "Built the first version." },
        ]);
        yield* BoardCards.setHandoffNote(activeVisit(card), "Second attempt failed review.");
        expect(yield* notes()).toEqual([
          { stageName: "Build", note: "Second attempt failed review." },
          { stageName: "Todo", note: "Sent back for a rework." },
        ]);
      }),
    ),
  );
});

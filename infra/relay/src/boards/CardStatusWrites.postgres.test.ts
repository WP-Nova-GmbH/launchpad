import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as TestClock from "effect/testing/TestClock";
import { RelayDb } from "../db.ts";
import * as BoardCards from "./BoardCards.ts";
import { deliverCardStatusWrites } from "./CardStatusWrites.ts";
import { openCard, setupBoard } from "./test-board.ts";
import { databaseUrl } from "./test-fixture.ts";
import { intakeSource, linearApi, setIntake, withIntake } from "./test-intake.ts";

const linearIssues = () => {
  const states = new Map<string, string>();
  const writes: Array<string> = [];
  let failing = false;
  const issue = (id: string) => ({
    id,
    team: { id: "team" },
    state: { id: states.get(id) ?? "todo" },
    updatedAt: "2026-12-04T10:00:00.000Z",
    archivedAt: null,
  });
  const api = linearApi(({ variables }) => {
    if (failing) return Response.json({}, { status: 503 });
    const id = String(variables.id);
    if (typeof variables.stateId !== "string")
      return Response.json({ data: { organization: { id: "workspace" }, issue: issue(id) } });
    writes.push(`${id}:${variables.stateId}`);
    states.set(id, variables.stateId);
    return Response.json({ data: { issueUpdate: { success: true, issue: issue(id) } } });
  });
  const deliver = deliverCardStatusWrites().pipe(Effect.provide(api.layer));
  return {
    states,
    writes,
    deliver,
    requests: api.requests,
    fail: (value: boolean) => {
      failing = value;
    },
  };
};

const writesOf = Effect.fnUntraced(function* (cardId: string) {
  const sql = (yield* RelayDb).$client;
  return yield* sql<{ outcome: string | null; attempts: number; warning: string | null }>`
    SELECT outcome, attempts, warning FROM relay_board_card_status_writes
    WHERE card_id=${cardId} ORDER BY opened_at`;
});

const setup = Effect.gen(function* () {
  yield* setupBoard;
  yield* intakeSource;
  yield* setIntake();
});

describe.skipIf(!databaseUrl)("moving cards' issues to In Progress (PostgreSQL)", () => {
  it.effect("moves the issue once per open period and again after a reopen", () =>
    withIntake(
      Effect.gen(function* () {
        yield* setup;
        const linear = linearIssues();
        const card = yield* openCard("1");
        yield* BoardCards.markAgentStarted(card.cardId);
        yield* BoardCards.markAgentStarted(card.cardId);
        yield* linear.deliver;
        yield* linear.deliver;
        expect(linear.writes).toEqual(["1:doing"]);

        yield* BoardCards.closeCard(card.cardId);
        yield* TestClock.adjust("1 second");
        yield* BoardCards.reopenCard(card.cardId);
        linear.states.set("1", "todo");
        yield* BoardCards.markAgentStarted(card.cardId);
        yield* linear.deliver;
        expect(linear.writes).toEqual(["1:doing", "1:doing"]);
        expect((yield* writesOf(card.cardId)).map(({ outcome }) => outcome)).toEqual([
          "applied",
          "applied",
        ]);
      }),
    ),
  );

  it.effect("leaves an issue a person moved and drops the write when the card closes", () =>
    withIntake(
      Effect.gen(function* () {
        yield* setup;
        const linear = linearIssues();
        const moved = yield* openCard("1");
        linear.states.set("1", "review");
        yield* BoardCards.markAgentStarted(moved.cardId);
        const closing = yield* openCard("2");
        yield* BoardCards.markAgentStarted(closing.cardId);
        yield* BoardCards.closeCard(closing.cardId);
        yield* linear.deliver;
        expect(linear.writes).toEqual([]);
        expect(yield* writesOf(moved.cardId)).toMatchObject([{ outcome: "skipped" }]);
        expect(yield* writesOf(closing.cardId)).toEqual([]);
        expect(linear.requests.map(({ variables }) => variables.id)).toEqual(["1"]);
      }),
    ),
  );

  it.effect("queues nothing without an In Progress status", () =>
    withIntake(
      Effect.gen(function* () {
        yield* setup;
        yield* setIntake({ inProgressStateId: null });
        const card = yield* openCard("1");
        yield* BoardCards.markAgentStarted(card.cardId);
        expect(yield* writesOf(card.cardId)).toEqual([]);
      }),
    ),
  );

  it.effect("retries an unavailable Linear with backoff and gives up after four attempts", () =>
    withIntake(
      Effect.gen(function* () {
        yield* setup;
        const linear = linearIssues();
        const sql = (yield* RelayDb).$client;
        const card = yield* openCard("1");
        yield* BoardCards.markAgentStarted(card.cardId);
        linear.fail(true);
        yield* linear.deliver;
        yield* linear.deliver;
        expect(linear.requests).toHaveLength(1);
        const [due] = yield* sql<{ later: boolean }>`
          SELECT next_attempt_at > clock_timestamp() + interval '15 seconds' AS later
          FROM relay_board_card_status_writes WHERE card_id=${card.cardId}`;
        expect(due?.later).toBe(true);
        for (let attempt = 2; attempt <= 4; attempt++) {
          yield* TestClock.adjust("10 seconds");
          yield* sql`UPDATE relay_board_card_status_writes SET next_attempt_at=clock_timestamp()`;
          yield* linear.deliver;
        }
        expect(linear.requests).toHaveLength(4);
        expect(yield* writesOf(card.cardId)).toEqual([
          {
            outcome: "failed",
            attempts: 3,
            warning: "Couldn’t update the issue status in Linear.",
          },
        ]);
      }),
    ),
  );
});

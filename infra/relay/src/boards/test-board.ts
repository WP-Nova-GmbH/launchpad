import type { PgClient } from "@effect/sql-pg/PgClient";
import type { Board, BoardCard, BoardIssue, BoardStage } from "@t3tools/contracts/boards";
import type { WorkflowStep } from "@t3tools/contracts/workflows";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import { RelayDb } from "../db.ts";
import * as BoardCardReads from "./BoardCardReads.ts";
import * as BoardCards from "./BoardCards.ts";
import * as Boards from "./Boards.ts";
import * as BoardSave from "./BoardSave.ts";

export const scope = { organizationId: "org", repositoryId: "repo" };
const agent: WorkflowStep = {
  id: "work",
  kind: "agent",
  title: "Work",
  instruction: "Do the work",
  modelSelection: null,
};
export const issue = (issueId: string): BoardIssue => ({
  workspaceId: "workspace",
  issueId,
  identifier: `ENG-${issueId}`,
  title: `Issue ${issueId}`,
  url: `https://linear.app/team/issue/ENG-${issueId}`,
});
export const person = { by: "person", userId: "maintainer" } as const;

export const activeVisit = (card: BoardCard) => {
  if (!card.activeVisitId) throw new Error("An open card has an active visit.");
  return card.activeVisitId;
};

export const resave = (board: Board, stages: ReadonlyArray<BoardStage>, landingStageId: string) =>
  BoardSave.save(scope, {
    expectedRevision: board.revision,
    definition: { baseBranch: null, landingStageId, stages },
  }).pipe(Effect.map((saved) => saved.board));

export const setupBoard = Effect.gen(function* () {
  const empty = yield* Boards.create(scope, { kind: "empty" }, null);
  const [todo, done] = empty.stages;
  if (!todo || !done) throw new Error("An empty board has Todo and Done.");
  const implement: BoardStage = {
    stageId: "implement",
    name: "Implement",
    description: "",
    steps: [agent],
    routes: [done.stageId],
    defaultRoute: done.stageId,
  };
  const board = yield* resave(empty, [todo, implement, done], todo.stageId);
  return { board, todo, implement, done };
});

export const openCard = (issueId: string) =>
  BoardCards.createCard(scope, issue(issueId)).pipe(Effect.map(({ card }) => card));

export const visitsOf = (cardId: string) =>
  Effect.gen(function* () {
    const sql = (yield* RelayDb).$client;
    return yield* sql<{ stageName: string; entry: unknown; jobIds: unknown; active: boolean }>`
      SELECT stage_name AS "stageName", entry, job_ids AS "jobIds", left_at IS NULL AS active
      FROM relay_board_stage_visits WHERE card_id=${cardId} ORDER BY sequence`;
  });

export const readCard = (cardId: string) =>
  BoardCardReads.readCard(scope.repositoryId, cardId).pipe(
    Effect.map((detail) => detail?.card ?? null),
  );

const waitersOf = (holder: string) => `SELECT DISTINCT l.pid FROM pg_locks l
  WHERE NOT l.granted AND ${holder} = ANY(pg_blocking_pids(l.pid))`;

export const blockedBy = (holder: number | "pg_backend_pid()") =>
  `EXISTS (${waitersOf(String(holder))})`;

export const awaitUntil = (sql: PgClient, condition: string) =>
  sql.unsafe(`DO $$ BEGIN
    WHILE NOT (${condition}) LOOP PERFORM pg_sleep(0.005); END LOOP;
  END $$`);

export const backendPid = Effect.fnUntraced(function* (sql: PgClient) {
  const [row] = yield* sql<{ pid: number }>`SELECT pg_backend_pid() AS pid`;
  if (!row) throw new Error("Every connection has a backend pid.");
  return row.pid;
});

export const waiterOf = Effect.fnUntraced(function* (sql: PgClient, holderPid: number) {
  yield* awaitUntil(sql, blockedBy(holderPid));
  const [waiter] = yield* sql.unsafe<{ pid: number }>(waitersOf(String(holderPid)));
  if (!waiter) throw new Error("A waiter was just seen.");
  return waiter.pid;
});

export const moveWhileWaiting = <A, E, R>(
  card: BoardCard,
  stageId: string,
  waiting: Effect.Effect<A, E, R>,
) =>
  Effect.gen(function* () {
    const sql = (yield* RelayDb).$client;
    const locked = yield* Deferred.make<void>();
    const mover = yield* Effect.forkChild(
      sql.withTransaction(
        Effect.gen(function* () {
          yield* sql`SELECT 1 FROM relay_board_cards WHERE card_id=${card.cardId} FOR UPDATE`;
          yield* Deferred.succeed(locked, undefined);
          yield* awaitUntil(sql, blockedBy("pg_backend_pid()"));
          return yield* BoardCards.moveCard({
            cardId: card.cardId,
            expectedRevision: card.revision,
            stageId,
            entry: person,
          });
        }),
      ),
    );
    yield* Deferred.await(locked);
    const refused = yield* Effect.flip(waiting);
    return { moved: yield* Fiber.join(mover), refused };
  });

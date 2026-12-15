import { describe, expect, it } from "@effect/vitest";
import type { BoardCard } from "@t3tools/contracts/boards";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";
import { RelayDb } from "../db.ts";
import { GithubApp, GithubRequestFailed } from "../tenancy/GithubApp.ts";
import * as BoardCards from "./BoardCards.ts";
import { cancelUnstartedBoardJob } from "./StageJobs.ts";
import * as StageRuns from "./StageRuns.ts";
import {
  activeVisit,
  openCard,
  person,
  readCard,
  resave,
  setupBoard,
  visitsOf,
} from "./test-board.ts";
import { databaseUrl } from "./test-fixture.ts";
import { withStages } from "./test-stage.ts";

const move = (card: BoardCard, stageId: string, entry: BoardCards.CardMove["entry"] = person) =>
  BoardCards.moveCard({ cardId: card.cardId, expectedRevision: card.revision, stageId, entry });

const activeJobs = Effect.fnUntraced(function* (cardId: string) {
  const active = (yield* visitsOf(cardId)).find((visit) => visit.active);
  return active?.jobIds;
});

const jobOrigin = Effect.fnUntraced(function* (jobId: string) {
  const sql = (yield* RelayDb).$client;
  const [row] = yield* sql<{ visitId: string; cardId: string }>`
    SELECT record#>>'{origin,visitId}' AS "visitId", record#>>'{origin,cardId}' AS "cardId"
    FROM relay_workflow_jobs WHERE job_id=${jobId}`;
  return row;
});

const jobRow = Effect.fnUntraced(function* (jobId: string) {
  const sql = (yield* RelayDb).$client;
  const [row] = yield* sql<{ status: string; pendingControl: unknown }>`
    SELECT status, pending_control AS "pendingControl" FROM relay_workflow_jobs
    WHERE job_id=${jobId}`;
  return row;
});

const endJob = Effect.fnUntraced(function* (jobId: string, status: string, record: object) {
  const sql = (yield* RelayDb).$client;
  yield* sql`UPDATE relay_workflow_jobs SET status=${status},
    record=record || ${sql.json({ status, ...record })} WHERE job_id=${jobId}`;
});

const stepsRemoved = { reason: "job_cancelled", detail: "The stage's steps were removed." };

describe.skipIf(!databaseUrl)("starting stage jobs (PostgreSQL)", () => {
  it.effect("starts one job when a person or an agent moves a card into a stage with steps", () =>
    withStages(
      Effect.gen(function* () {
        const { implement } = yield* setupBoard;
        const pushed = yield* move(yield* openCard("1"), implement.stageId);
        const waiting = yield* openCard("2");
        const sent = yield* move(waiting, implement.stageId, {
          by: "agent",
          fromVisitId: activeVisit(waiting),
          reason: "Ready to build.",
        });
        const { started } = yield* StageRuns.sweep();
        expect(started).toHaveLength(2);
        for (const card of [pushed, sent]) {
          const jobs = yield* activeJobs(card.cardId);
          expect(jobs).toHaveLength(1);
          expect(yield* jobOrigin((jobs as Array<string>)[0] ?? "")).toEqual({
            visitId: activeVisit(card),
            cardId: card.cardId,
          });
        }
        expect((yield* StageRuns.sweep()).started).toEqual([]);
      }),
    ),
  );

  it.effect("starts a job when intake or a reopen lands a card in a stage with steps", () =>
    withStages(
      Effect.gen(function* () {
        const { board, todo, implement, done } = yield* setupBoard;
        yield* resave(board, [todo, implement, done], implement.stageId);
        const card = yield* openCard("1");
        expect((yield* StageRuns.sweep()).started).toHaveLength(1);
        yield* BoardCards.closeCard(card.cardId);
        const reopened = yield* BoardCards.reopenCard(card.cardId);
        expect((yield* StageRuns.sweep()).started).toHaveLength(1);
        expect(yield* activeJobs(reopened.cardId)).toHaveLength(1);
        expect((yield* visitsOf(card.cardId)).map(({ jobIds }) => jobIds)).toEqual([
          [expect.any(String)],
          [expect.any(String)],
        ]);
      }),
    ),
  );

  it.effect("starts nothing in a holding stage, even after steps are added to it", () =>
    withStages(
      Effect.gen(function* () {
        const { board, todo, implement, done } = yield* setupBoard;
        const waiting = yield* openCard("1");
        expect((yield* StageRuns.sweep()).started).toEqual([]);
        const working = { ...todo, steps: implement.steps, routes: [done.stageId] };
        yield* resave(
          board,
          [{ ...working, defaultRoute: done.stageId }, implement, done],
          todo.stageId,
        );
        expect((yield* StageRuns.sweep()).started).toEqual([]);
        expect(yield* activeJobs(waiting.cardId)).toEqual([]);
        yield* openCard("2");
        expect((yield* StageRuns.sweep()).started).toHaveLength(1);
      }),
    ),
  );

  it.effect("stops a card it cannot admit as job_failed and leaves no job behind", () =>
    withStages(
      Effect.gen(function* () {
        const { implement } = yield* setupBoard;
        const sql = (yield* RelayDb).$client;
        const card = yield* move(yield* openCard("1"), implement.stageId);
        yield* sql`UPDATE relay_codex_vm_connections SET status='disconnected'`;
        expect(yield* StageRuns.sweep()).toMatchObject({
          started: [],
          refused: [activeVisit(card)],
        });
        expect((yield* readCard(card.cardId))?.stop).toMatchObject({
          reason: "job_failed",
          detail: "Connect Codex for this organization before stages can run.",
        });
        yield* sql`UPDATE relay_codex_vm_connections SET status='connected'`;
        expect(yield* StageRuns.sweep()).toMatchObject({ started: [], refused: [] });
        const [jobs] = yield* sql<{ count: number }>`
          SELECT count(*)::int AS count FROM relay_workflow_jobs`;
        expect(jobs?.count).toBe(0);
      }),
    ),
  );

  it.effect("sweeps past a card whose start crashes and starts it on the next sweep", () =>
    withStages(
      Effect.gen(function* () {
        const { implement } = yield* setupBoard;
        const crashing = yield* move(yield* openCard("1"), implement.stageId);
        yield* TestClock.adjust("1 second");
        const next = yield* move(yield* openCard("2"), implement.stageId);
        const sql = (yield* RelayDb).$client;
        yield* sql`CREATE FUNCTION refuse_job() RETURNS trigger LANGUAGE plpgsql AS $$
          BEGIN
            IF NEW.record#>>'{board,issueKey}'='ENG-1' THEN RAISE EXCEPTION 'insert failed'; END IF;
            RETURN NEW;
          END $$`;
        yield* sql`CREATE TRIGGER refuse_job BEFORE INSERT ON relay_workflow_jobs
          FOR EACH ROW EXECUTE FUNCTION refuse_job()`;
        expect((yield* StageRuns.sweep()).started).toHaveLength(1);
        yield* sql`DROP TRIGGER refuse_job ON relay_workflow_jobs`;
        expect(yield* activeJobs(crashing.cardId)).toEqual([]);
        expect(yield* activeJobs(next.cardId)).toHaveLength(1);
        expect((yield* StageRuns.sweep()).started).toHaveLength(1);
        expect(yield* activeJobs(crashing.cardId)).toHaveLength(1);
      }),
    ),
  );

  it.effect("starts every owed run while GitHub is down", () =>
    withStages(
      Effect.gen(function* () {
        const { implement } = yield* setupBoard;
        yield* move(yield* openCard("1"), implement.stageId);
        yield* move(yield* openCard("2"), implement.stageId);
        const outage = Layer.mock(GithubApp)({
          resolveRepositoryBranch: () =>
            Effect.fail(
              new GithubRequestFailed({ operation: "read-branch", status: 503, cause: "fixture" }),
            ),
        });
        expect((yield* StageRuns.sweep().pipe(Effect.provide(outage))).started).toHaveLength(2);
      }),
    ),
  );

  it.effect("never starts a job for a closed or stopped card, or beside one still running", () =>
    withStages(
      Effect.gen(function* () {
        const { implement } = yield* setupBoard;
        const sql = (yield* RelayDb).$client;
        const closed = yield* move(yield* openCard("1"), implement.stageId);
        yield* BoardCards.closeCard(closed.cardId);
        const stopped = yield* move(yield* openCard("2"), implement.stageId);
        yield* BoardCards.setStop(activeVisit(stopped), {
          reason: "needs_attention",
          detail: "Check the stage.",
          at: "2026-12-03T10:00:00.000Z",
        });
        expect((yield* StageRuns.sweep()).started).toEqual([]);
        const running = yield* move(yield* openCard("3"), implement.stageId);
        expect((yield* StageRuns.sweep()).started).toHaveLength(1);
        yield* sql`UPDATE relay_board_stage_visits SET run_requested=true
          WHERE visit_id=${activeVisit(running)}`;
        expect((yield* StageRuns.sweep()).started).toEqual([]);
        expect(yield* activeJobs(running.cardId)).toHaveLength(1);
      }),
    ),
  );

  it.effect("cancels queued jobs and owed starts when a stage loses its steps", () =>
    withStages(
      Effect.gen(function* () {
        const { board, todo, implement, done } = yield* setupBoard;
        const queued = yield* move(yield* openCard("1"), implement.stageId);
        const [jobId] = (yield* StageRuns.sweep()).started;
        yield* TestClock.adjust("1 second");
        const owed = yield* move(yield* openCard("2"), implement.stageId);
        const holding = { ...implement, steps: [], routes: [], defaultRoute: null };
        yield* resave(board, [todo, holding, done], todo.stageId);
        const swept = yield* StageRuns.sweep();
        expect(swept).toMatchObject({ steplessStops: [activeVisit(queued), activeVisit(owed)] });
        expect(swept.started).toEqual([]);
        for (const card of [queued, owed])
          expect((yield* readCard(card.cardId))?.stop).toMatchObject(stepsRemoved);
        expect(yield* jobRow(jobId ?? "")).toMatchObject({
          pendingControl: { authority: "board", response: { operation: "cancel" } },
        });
        expect(yield* activeJobs(owed.cardId)).toEqual([]);
        yield* endJob(jobId ?? "", "cancelled", { detail: "The VM start was cancelled." });
        expect(yield* StageRuns.sweep()).toMatchObject({ settled: [], steplessStops: [] });
        expect((yield* readCard(queued.cardId))?.stop).toMatchObject(stepsRemoved);
      }),
    ),
  );

  it.effect("lets a running job finish and settle against a stage that lost its steps", () =>
    withStages(
      Effect.gen(function* () {
        const { board, todo, implement, done } = yield* setupBoard;
        const card = yield* move(yield* openCard("1"), implement.stageId);
        const [jobId = ""] = (yield* StageRuns.sweep()).started;
        yield* endJob(jobId, "running", {});
        const holding = { ...implement, steps: [], routes: [], defaultRoute: null };
        yield* resave(board, [todo, holding, done], todo.stageId);
        expect((yield* StageRuns.sweep()).steplessStops).toEqual([]);
        const staleCandidate = BoardCards.stopSteplessVisit(
          activeVisit(card),
          "Stale.",
          (sql, id) => cancelUnstartedBoardJob(sql, id, { userId: "board", detail: "Stale." }),
        );
        expect(yield* staleCandidate).toBeNull();
        expect(yield* jobRow(jobId)).toEqual({ status: "running", pendingControl: null });
        const route = { kind: "chosen", stageId: done.stageId, reason: "Built." };
        yield* endJob(jobId, "done", {
          workflow: { definition: { steps: implement.steps } },
          progress: { steps: [{ stepId: implement.steps[0]?.id, status: "completed", route }] },
        });
        expect((yield* StageRuns.sweep()).settled).toEqual([jobId]);
        expect((yield* readCard(card.cardId))?.stop).toMatchObject({
          reason: "route_invalid",
          detail: "The agent's route to Done is not one of this stage's routes.",
        });
      }),
    ),
  );

  it.effect("starts nothing when steps come back until a person runs the stage again", () =>
    withStages(
      Effect.gen(function* () {
        const { board, todo, implement, done } = yield* setupBoard;
        const card = yield* move(yield* openCard("1"), implement.stageId);
        const [jobId = ""] = (yield* StageRuns.sweep()).started;
        const holding = { ...implement, steps: [], routes: [], defaultRoute: null };
        const emptied = yield* resave(board, [todo, holding, done], todo.stageId);
        yield* StageRuns.sweep();
        yield* endJob(jobId, "cancelled", {});
        yield* resave(emptied, [todo, implement, done], todo.stageId);
        expect((yield* StageRuns.sweep()).started).toEqual([]);
        const stopped = yield* readCard(card.cardId);
        yield* BoardCards.requestRun(card.cardId, stopped?.revision ?? 0);
        expect((yield* StageRuns.sweep()).started).toHaveLength(1);
        expect(yield* activeJobs(card.cardId)).toHaveLength(2);
      }),
    ),
  );
});

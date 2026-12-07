import { describe, expect, it } from "@effect/vitest";
import { BoardAttentionList } from "@t3tools/contracts/boards";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { RelayDb } from "../db.ts";
import { listAttention } from "./BoardAttention.ts";
import * as BoardCards from "./BoardCards.ts";
import * as Boards from "./Boards.ts";
import { activeVisit, issue, openCard, setupBoard } from "./test-board.ts";
import { databaseUrl, withDatabase } from "./test-fixture.ts";

const stoppedAt = "2026-12-03T10:00:00.000Z";
const failed = { reason: "job_failed", detail: "The tests failed.", at: stoppedAt } as const;
const isAttentionList = Schema.is(BoardAttentionList);

const insertStageJob = (jobId: string, status: string, visitId: string) =>
  Effect.gen(function* () {
    const sql = (yield* RelayDb).$client;
    const record = {
      workflowId: "stage-workflow",
      requiredProtocol: 10,
      origin: {
        kind: "board",
        organizationId: "org",
        repositoryId: "repo",
        workflowId: "stage-workflow",
        boardId: "board",
        cardId: "card",
        visitId,
      },
    };
    yield* sql`INSERT INTO relay_workflow_jobs
      (job_id,repository_id,organization_id,submitter_user_id,status,record,revision,created_at,checked_at)
      VALUES (${jobId},'repo','org',NULL,${status},${sql.json(record)},0,'2026-11-20','2026-11-20')`;
    yield* BoardCards.recordVisitJob(visitId, jobId);
  });

const identifiers = (userId: string) =>
  listAttention(userId).pipe(
    Effect.map(({ cards }) => cards.map((card) => card.issueIdentifier).toSorted()),
  );

describe.skipIf(!databaseUrl)("board attention (PostgreSQL)", () => {
  it.effect("lists open cards that are stopped or wait on a person, per visible repository", () =>
    withDatabase(
      Effect.gen(function* () {
        yield* setupBoard;
        const stopped = yield* openCard("1");
        yield* BoardCards.setStop(activeVisit(stopped), failed);
        const reviewing = yield* openCard("2");
        yield* insertStageJob("review-job", "awaiting_review", activeVisit(reviewing));
        const running = yield* openCard("3");
        yield* insertStageJob("running-job", "running", activeVisit(running));
        const closed = yield* openCard("4");
        yield* BoardCards.setStop(activeVisit(closed), failed);
        yield* BoardCards.closeCard(closed.cardId);
        const second = { organizationId: "org", repositoryId: "repo-2" };
        yield* Boards.create(second, { kind: "empty" }, null);
        const elsewhere = (yield* BoardCards.createCard(second, issue("9"))).card;
        yield* BoardCards.setStop(activeVisit(elsewhere), failed);

        const admin = yield* listAttention("admin");
        expect(isAttentionList(admin)).toBe(true);
        expect(admin.organizationId).toBe("org");
        expect(admin.truncated).toBe(false);
        expect(admin.cards.find((card) => card.cardId === stopped.cardId)).toEqual({
          cardId: stopped.cardId,
          repositoryId: "repo",
          repositoryName: "Repository",
          issueIdentifier: "ENG-1",
          title: "Issue 1",
          stageId: stopped.stageId,
          stageName: "Todo",
          stagePosition: 0,
          stopReason: "job_failed",
          jobStatus: null,
          since: stoppedAt,
        });
        expect(admin.cards.find((card) => card.cardId === reviewing.cardId)).toMatchObject({
          stopReason: null,
          jobStatus: "awaiting_review",
        });
        expect(yield* identifiers("admin")).toEqual(["ENG-1", "ENG-2", "ENG-9"]);
        expect(yield* identifiers("owner")).toEqual(["ENG-1", "ENG-2", "ENG-9"]);
        expect(yield* identifiers("reader")).toEqual(["ENG-1", "ENG-2"]);
        expect(yield* listAttention("outsider")).toEqual({
          organizationId: "other-org",
          cards: [],
          truncated: false,
        });
        expect(yield* listAttention("nobody")).toEqual({
          organizationId: null,
          cards: [],
          truncated: false,
        });
      }),
    ),
  );

  it.effect("drops a card once its job ends or a person clears the stop", () =>
    withDatabase(
      Effect.gen(function* () {
        const { implement } = yield* setupBoard;
        const card = yield* openCard("1");
        yield* insertStageJob("review-job", "awaiting_review", activeVisit(card));
        const stoppedCard = yield* BoardCards.setStop(activeVisit(card), failed);
        expect(yield* identifiers("reader")).toEqual(["ENG-1"]);
        const sql = (yield* RelayDb).$client;
        yield* sql`UPDATE relay_workflow_jobs SET status='done' WHERE job_id='review-job'`;
        expect(yield* identifiers("reader")).toEqual(["ENG-1"]);
        yield* BoardCards.moveCard({
          cardId: card.cardId,
          expectedRevision: stoppedCard.revision,
          stageId: implement.stageId,
          entry: { by: "person", userId: "reader" },
        });
        expect(yield* identifiers("reader")).toEqual([]);
      }),
    ),
  );
});

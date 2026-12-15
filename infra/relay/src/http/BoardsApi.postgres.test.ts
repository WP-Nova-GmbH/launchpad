import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as BoardCards from "../boards/BoardCards.ts";
import * as Boards from "../boards/Boards.ts";
import { readStageNotes } from "../boards/StageContext.ts";
import * as StageRuns from "../boards/StageRuns.ts";
import { openCard, readCard, visitsOf } from "../boards/test-board.ts";
import { asUser, databaseUrl, withDatabase } from "../boards/test-fixture.ts";
import { currentVisit, endJob, enterStage, setupFlow } from "../boards/test-settle.ts";
import { withStages } from "../boards/test-stage.ts";
import { RelayDb } from "../db.ts";
import {
  createBoard,
  listBoardSources,
  moveBoardCard,
  pageClosedBoardCards,
  readBoard,
  readBoardCard,
  resetBoardCard,
  runBoardStageAgain,
  saveBoard,
} from "./BoardsApi.ts";

const pendingControlOf = Effect.fnUntraced(function* (jobId: string) {
  const sql = (yield* RelayDb).$client;
  const [row] = yield* sql<{ status: string; pending: unknown }>`
    SELECT status, pending_control AS pending FROM relay_workflow_jobs WHERE job_id=${jobId}`;
  return row;
});

describe.skipIf(!databaseUrl)("board API permissions (PostgreSQL)", () => {
  it.effect("lets anyone with repository access read and only maintainers or admins create", () =>
    withDatabase(
      Effect.gen(function* () {
        const empty = { kind: "empty" } as const;
        expect((yield* Effect.flip(asUser("developer")(createBoard("repo", empty))))._tag).toBe(
          "RelayTenancyForbiddenError",
        );
        expect((yield* Effect.flip(asUser("stranger")(createBoard("repo", empty))))._tag).toBe(
          "RelayTenancyForbiddenError",
        );
        const created = yield* asUser("maintainer")(createBoard("repo", empty));
        expect(created.canEdit).toBe(true);
        expect((yield* Effect.flip(asUser("admin")(createBoard("repo", empty))))._tag).toBe(
          "WorkflowConflictError",
        );
        const admin = yield* asUser("admin")(createBoard("repo-2", empty));
        expect(admin.board?.repositoryId).toBe("repo-2");

        for (const [userId, canEdit] of [
          ["admin", true],
          ["maintainer", true],
          ["developer", false],
        ] as const) {
          const read = yield* asUser(userId)(readBoard("repo"));
          expect([userId, read.board, read.canEdit]).toEqual([userId, created.board, canEdit]);
        }
        expect((yield* Effect.flip(asUser("stranger")(readBoard("repo"))))._tag).toBe(
          "RelayTenancyNotFoundError",
        );
      }),
    ),
  );

  it.effect("lets only maintainers or admins save and checks the base branch", () =>
    withDatabase(
      Effect.gen(function* () {
        const created = yield* asUser("maintainer")(createBoard("repo", { kind: "empty" }));
        const board = created.board;
        if (!board) throw new Error("The board was created.");
        const request = (baseBranch: string | null) => ({
          expectedRevision: board.revision,
          definition: { baseBranch, landingStageId: board.landingStageId, stages: board.stages },
        });
        expect(
          (yield* Effect.flip(asUser("developer")(saveBoard("repo", request(null)))))._tag,
        ).toBe("RelayTenancyForbiddenError");
        expect(
          yield* Effect.flip(asUser("admin")(saveBoard("repo", request("bad..branch")))),
        ).toMatchObject({
          _tag: "WorkflowInvalidError",
          message: "Enter a valid Git branch name.",
        });
        const saved = yield* asUser("admin")(saveBoard("repo", request("main")));
        expect(saved.board).toMatchObject({ revision: 2, baseBranch: "main" });
      }),
    ),
  );

  it.effect("copies only from a readable board into a repository the caller can edit", () =>
    withDatabase(
      Effect.gen(function* () {
        yield* asUser("maintainer")(createBoard("repo", { kind: "empty" }));
        const copy = (repositoryId: string) => ({ kind: "copy", repositoryId }) as const;
        expect(
          (yield* Effect.flip(asUser("developer")(createBoard("repo-2", copy("repo")))))._tag,
        ).toBe("RelayTenancyForbiddenError");
        expect(
          (yield* Effect.flip(asUser("newcomer")(createBoard("repo-2", copy("repo")))))._tag,
        ).toBe("RelayTenancyNotFoundError");
        expect(
          (yield* Effect.flip(asUser("admin")(createBoard("repo-2", copy("foreign")))))._tag,
        ).toBe("RelayTenancyNotFoundError");
        expect(yield* asUser("admin")(readBoard("repo-2"))).toMatchObject({ board: null });
        const copied = yield* asUser("maintainer")(createBoard("repo-2", copy("repo")));
        expect(copied).toMatchObject({ canEdit: true, board: { copiedFromRepositoryId: "repo" } });
      }),
    ),
  );

  it.effect("lists boards in the caller's organization whose repositories they can read", () =>
    withDatabase(
      Effect.gen(function* () {
        const created = yield* asUser("maintainer")(createBoard("repo", { kind: "empty" }));
        const board = created.board;
        if (!board) throw new Error("The board was created.");
        yield* asUser("maintainer")(
          saveBoard("repo", {
            expectedRevision: board.revision,
            definition: {
              baseBranch: null,
              landingStageId: board.landingStageId,
              stages: board.stages.slice(0, 1),
            },
          }),
        );
        yield* asUser("newcomer")(createBoard("repo-2", { kind: "empty" }));
        yield* Boards.create(
          { organizationId: "other-org", repositoryId: "foreign" },
          { kind: "empty" },
          null,
        );

        expect(yield* asUser("admin")(listBoardSources())).toEqual({
          sources: [
            { repositoryId: "repo", repositoryName: "Name of repo", stageCount: 1 },
            { repositoryId: "repo-2", repositoryName: "Name of repo-2", stageCount: 2 },
          ],
        });
        const sourcesFor = (userId: string) =>
          asUser(userId)(listBoardSources()).pipe(
            Effect.map(({ sources }) => sources.map(({ repositoryId }) => repositoryId)),
          );
        expect(yield* sourcesFor("developer")).toEqual(["repo", "repo-2"]);
        expect(yield* sourcesFor("newcomer")).toEqual(["repo-2"]);
        expect(yield* sourcesFor("stranger")).toEqual([]);
      }),
    ),
  );

  it.effect("lets anyone with repository access read cards and closed cards", () =>
    withDatabase(
      Effect.gen(function* () {
        yield* asUser("maintainer")(createBoard("repo", { kind: "empty" }));
        const card = yield* openCard("1");
        const closed = yield* BoardCards.closeCard((yield* openCard("2")).cardId);
        const closedPage = { state: "closed" } as const;

        const board = yield* asUser("developer")(readBoard("repo"));
        expect(board.cards.map(({ cardId, job }) => [cardId, job])).toEqual([[card.cardId, null]]);
        const detail = yield* asUser("developer")(readBoardCard("repo", card.cardId));
        expect(detail.card).toEqual(card);
        expect(detail.visits.map(({ stageName }) => stageName)).toEqual(["Todo"]);
        expect(yield* asUser("developer")(pageClosedBoardCards("repo", closedPage))).toEqual({
          cards: [closed],
          nextCursor: null,
        });

        for (const userId of ["stranger", "newcomer"]) {
          const denied = [
            yield* Effect.flip(asUser(userId)(readBoard("repo"))),
            yield* Effect.flip(asUser(userId)(readBoardCard("repo", card.cardId))),
            yield* Effect.flip(asUser(userId)(pageClosedBoardCards("repo", closedPage))),
          ];
          expect([userId, ...denied.map(({ _tag }) => _tag)]).toEqual([
            userId,
            "RelayTenancyNotFoundError",
            "RelayTenancyNotFoundError",
            "RelayTenancyNotFoundError",
          ]);
        }
        expect(
          (yield* Effect.flip(asUser("maintainer")(readBoardCard("repo-2", card.cardId))))._tag,
        ).toBe("RelayTenancyNotFoundError");
      }),
    ),
  );

  it.effect("lets anyone with repository access move a card with the revision they saw", () =>
    withStages(
      Effect.gen(function* () {
        yield* setupFlow;
        const card = yield* openCard("1");
        const request = { expectedRevision: card.revision, stageId: "plan" };
        for (const [userId, repositoryId] of [
          ["stranger", "repo"],
          ["newcomer", "repo"],
          ["maintainer", "repo-2"],
        ] as const) {
          const denied = yield* Effect.flip(
            asUser(userId)(moveBoardCard(repositoryId, card.cardId, request)),
          );
          expect([userId, denied._tag]).toEqual([userId, "RelayTenancyNotFoundError"]);
        }
        const missing = { ...request, stageId: "missing" };
        expect(
          yield* Effect.flip(asUser("developer")(moveBoardCard("repo", card.cardId, missing))),
        ).toMatchObject({
          _tag: "WorkflowInvalidError",
          message: "That stage is not on this board.",
        });
        const moved = yield* asUser("developer")(moveBoardCard("repo", card.cardId, request));
        expect(moved).toMatchObject({ stageId: "plan", revision: card.revision + 1 });
        expect((yield* visitsOf(card.cardId)).at(-1)?.entry).toEqual({
          by: "person",
          userId: "developer",
        });
        expect(
          yield* Effect.flip(asUser("developer")(moveBoardCard("repo", card.cardId, request))),
        ).toMatchObject({
          _tag: "WorkflowConflictError",
          message: "This card changed. Reload the board before moving it.",
        });
      }),
    ),
  );

  it.effect("moves a card past a running job only when the move confirms cancelling it", () =>
    withStages(
      Effect.gen(function* () {
        yield* setupFlow;
        const { card, jobId } = yield* enterStage("1", "implement");
        const request = { expectedRevision: card.revision, stageId: "plan" };
        expect(
          yield* Effect.flip(asUser("developer")(moveBoardCard("repo", card.cardId, request))),
        ).toMatchObject({
          _tag: "WorkflowConflictError",
          message:
            "This card's stage job has not finished. Confirm cancelling it to move the card.",
        });
        expect((yield* readCard(card.cardId))?.stageId).toBe("implement");
        const confirmed = { ...request, cancelRunningJob: true };
        const moved = yield* asUser("developer")(moveBoardCard("repo", card.cardId, confirmed));
        expect(moved).toMatchObject({ stageId: "plan", stop: null });
        expect(yield* pendingControlOf(jobId)).toEqual({
          status: "cancelling",
          pending: { userId: "developer", authority: "board", response: { operation: "cancel" } },
        });
        expect((yield* StageRuns.sweep()).started).toHaveLength(1);
        yield* endJob(jobId, { status: "cancelled" });
        expect((yield* StageRuns.sweep()).settled).toEqual([]);
        expect(yield* readCard(card.cardId)).toMatchObject({ stageId: "plan", stop: null });
      }),
    ),
  );

  it.effect("resets a card into the first stage, cancelling its job and leaving its notes", () =>
    withStages(
      Effect.gen(function* () {
        const sql = (yield* RelayDb).$client;
        const { todo } = yield* setupFlow;
        const { card, jobId, visitId } = yield* enterStage("1", "implement");
        yield* BoardCards.setHandoffNote(visitId, "Built the first version.");
        const seen = { expectedRevision: card.revision };
        const reset = yield* asUser("developer")(resetBoardCard("repo", card.cardId, seen));
        expect(reset).toMatchObject({ stageId: todo.stageId, stop: null, state: "open" });
        expect(yield* pendingControlOf(jobId)).toEqual({
          status: "cancelling",
          pending: { userId: "developer", authority: "board", response: { operation: "cancel" } },
        });
        expect((yield* visitsOf(card.cardId)).at(-1)).toMatchObject({
          stageName: todo.name,
          active: true,
          entry: { by: "person", userId: "developer", reset: true },
        });
        expect(yield* readStageNotes(sql, card.cardId)).toEqual([]);
        expect(
          yield* Effect.flip(asUser("developer")(resetBoardCard("repo", card.cardId, seen))),
        ).toMatchObject({
          _tag: "WorkflowConflictError",
          message: "This card changed. Reload the board before resetting it.",
        });
        yield* endJob(jobId, { status: "cancelled" });
        expect((yield* StageRuns.sweep()).settled).toEqual([]);
        const again = yield* asUser("developer")(
          moveBoardCard("repo", card.cardId, { expectedRevision: reset.revision, stageId: "plan" }),
        );
        yield* BoardCards.setHandoffNote((yield* currentVisit(card.cardId)).visitId, "Replanned.");
        yield* asUser("developer")(
          moveBoardCard("repo", card.cardId, {
            expectedRevision: again.revision,
            stageId: "implement",
            cancelRunningJob: true,
          }),
        );
        expect(yield* readStageNotes(sql, card.cardId)).toEqual([
          { stageName: "Plan", note: "Replanned." },
        ]);
      }),
    ),
  );

  it.effect("runs a stopped card's stage again in the same visit without staling a move", () =>
    withStages(
      Effect.gen(function* () {
        yield* setupFlow;
        const { card, visitId } = yield* enterStage("1", "implement");
        const reasons = [
          "job_failed",
          "job_cancelled",
          "route_invalid",
          "needs_attention",
        ] as const;
        for (const [index, reason] of reasons.entries()) {
          const { jobId } = yield* currentVisit(card.cardId);
          yield* endJob(jobId!, { status: "failed", detail: "The agent crashed." });
          yield* StageRuns.sweep();
          const stop = { reason, detail: "Stopped.", at: "2026-12-03T00:00:00.000Z" };
          const stopped = yield* BoardCards.setStop(visitId, stop);
          expect(stopped.stop?.reason).toBe(reason);
          const again = yield* asUser("developer")(
            runBoardStageAgain("repo", card.cardId, { expectedRevision: stopped.revision }),
          );
          expect(again).toMatchObject({ stop: null, revision: card.revision });
          expect((yield* StageRuns.sweep()).started).toHaveLength(1);
          expect(yield* currentVisit(card.cardId)).toMatchObject({ visitId, jobCount: index + 2 });
        }
        const seenBefore = { expectedRevision: card.revision, stageId: "plan" };
        const moved = yield* asUser("maintainer")(
          moveBoardCard("repo", card.cardId, { ...seenBefore, cancelRunningJob: true }),
        );
        expect(moved).toMatchObject({ stageId: "plan", revision: card.revision + 1 });
      }),
    ),
  );

  it.effect("keeps a Run again pressed before the ended job settled", () =>
    withStages(
      Effect.gen(function* () {
        yield* setupFlow;
        const { card, jobId } = yield* enterStage("1", "implement");
        yield* endJob(jobId, { status: "failed", detail: "The agent crashed." });
        yield* asUser("developer")(
          runBoardStageAgain("repo", card.cardId, { expectedRevision: card.revision }),
        );
        const swept = yield* StageRuns.sweep();
        expect(swept).toMatchObject({ settled: [] });
        expect(swept.started).toHaveLength(1);
        expect(yield* readCard(card.cardId)).toMatchObject({ stageId: "implement", stop: null });
      }),
    ),
  );

  it.effect("refuses Run again without a finished job in a stage with steps on an open card", () =>
    withStages(
      Effect.gen(function* () {
        yield* setupFlow;
        const run = (userId: string, card: { cardId: string; revision: number }) =>
          Effect.flip(
            asUser(userId)(
              runBoardStageAgain("repo", card.cardId, { expectedRevision: card.revision }),
            ),
          );
        const { card: running } = yield* enterStage("1", "implement");
        expect(yield* run("developer", running)).toMatchObject({
          _tag: "WorkflowConflictError",
          message: "This card's stage job has not finished yet.",
        });
        expect(yield* run("developer", { ...running, revision: 0 })).toMatchObject({
          _tag: "WorkflowConflictError",
          message: "This card changed. Reload the board before running its stage again.",
        });
        expect((yield* run("stranger", running))._tag).toBe("RelayTenancyNotFoundError");
        const holding = yield* openCard("2");
        expect(yield* run("developer", holding)).toMatchObject({
          _tag: "WorkflowInvalidError",
          message: "This stage has no steps to run.",
        });
        const closed = yield* BoardCards.closeCard(running.cardId);
        expect(yield* run("developer", closed)).toMatchObject({
          _tag: "WorkflowConflictError",
          message: "This card is closed. Reload the board.",
        });
      }),
    ),
  );
});

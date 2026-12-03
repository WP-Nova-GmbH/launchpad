import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as BoardCards from "../boards/BoardCards.ts";
import * as Boards from "../boards/Boards.ts";
import { openCard } from "../boards/test-board.ts";
import { asUser, databaseUrl, withBoardDatabase } from "../boards/test-fixture.ts";
import {
  createBoard,
  listBoardSources,
  pageClosedBoardCards,
  readBoard,
  readBoardCard,
  saveBoard,
} from "./BoardsApi.ts";

describe.skipIf(!databaseUrl)("board API permissions (PostgreSQL)", () => {
  it.effect("lets anyone with repository access read and only maintainers or admins create", () =>
    withBoardDatabase(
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
    withBoardDatabase(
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
    withBoardDatabase(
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
    withBoardDatabase(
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
    withBoardDatabase(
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
});

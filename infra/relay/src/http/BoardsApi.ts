import type { Board, ClosedCardPageQuery, CreateBoard, SaveBoard } from "@t3tools/contracts/boards";
import { WorkflowInvalidError } from "@t3tools/contracts/workflows";
import { RelayApi, RelayClientPrincipal } from "@t3tools/contracts/relay";
import * as Effect from "effect/Effect";
import * as HttpApiBuilder from "effect/unstable/httpapi/HttpApiBuilder";
import * as Boards from "../boards/Boards.ts";
import * as BoardSave from "../boards/BoardSave.ts";
import { Repositories } from "../tenancy/Repositories.ts";
import { ThreadVmRuntimeConfiguration } from "../threads/ThreadVmRuntimeConfiguration.ts";
import { mapRelayCommonApiErrors } from "./Api.ts";
import { requireVisibleRepository, resolveMembership } from "./TenancyApi.ts";
import { tenancyNotFound } from "./tenancyErrors.ts";
import { authorizeWorkflowRepository } from "./WorkflowsApi.ts";

const snapshot = Effect.fnUntraced(function* (board: Board | null, canEdit: boolean) {
  if (!board) return { board, canEdit, cards: [], truncated: false };
  return { board, canEdit, ...(yield* Boards.openCards(board.boardId)) };
});

export const readBoard = Effect.fn("BoardsApi.read")(function* (repositoryId: string) {
  const { userId } = yield* RelayClientPrincipal;
  const membership = yield* resolveMembership({ userId });
  const { role } = yield* requireVisibleRepository({ membership, repositoryId });
  const board = yield* Boards.read(repositoryId);
  return yield* snapshot(board, membership.role === "admin" || role === "maintainer");
});

export const createBoard = Effect.fn("BoardsApi.create")(function* (
  repositoryId: string,
  request: CreateBoard,
) {
  const membership = yield* authorizeWorkflowRepository(repositoryId, true);
  if (request.kind === "copy")
    yield* requireVisibleRepository({ membership, repositoryId: request.repositoryId });
  const board = yield* Boards.create(
    { organizationId: membership.organization.organizationId, repositoryId },
    request,
  );
  return yield* snapshot(board, true);
});

export const saveBoard = Effect.fn("BoardsApi.save")(function* (
  repositoryId: string,
  request: SaveBoard,
) {
  const membership = yield* authorizeWorkflowRepository(repositoryId, true);
  const { settings } = yield* ThreadVmRuntimeConfiguration;
  const issue = BoardSave.boardVmDefinitionIssue(
    request.definition,
    settings?.workflowModelCatalog ?? null,
  );
  if (issue) return yield* new WorkflowInvalidError({ message: issue });
  const board = yield* BoardSave.save(
    { organizationId: membership.organization.organizationId, repositoryId },
    request,
  );
  return yield* snapshot(board, true);
});

export const readBoardCard = Effect.fn("BoardsApi.readCard")(function* (
  repositoryId: string,
  cardId: string,
) {
  yield* authorizeWorkflowRepository(repositoryId);
  const detail = yield* Boards.readCard(repositoryId, cardId);
  if (!detail) return yield* tenancyNotFound("repository_not_found");
  return detail;
});

export const pageClosedBoardCards = Effect.fn("BoardsApi.pageClosedCards")(function* (
  repositoryId: string,
  query: ClosedCardPageQuery,
) {
  yield* authorizeWorkflowRepository(repositoryId);
  return yield* Boards.pageClosedCards(repositoryId, query.cursor);
});

export const listBoardSources = Effect.fn("BoardsApi.sources")(function* () {
  const { userId } = yield* RelayClientPrincipal;
  const membership = yield* resolveMembership({ userId });
  const { organizationId } = membership.organization;
  const repositories = yield* Repositories;
  const owned = yield* repositories.listForOrganization({ organizationId });
  const grants = yield* repositories.listAccessForUser({ organizationId, userId });
  const readable = new Map(
    owned
      .filter(({ repositoryId }) => membership.role === "admin" || grants.has(repositoryId))
      .map(({ repositoryId, name }) => [repositoryId, name]),
  );
  const boards = yield* Boards.listSources(organizationId);
  const sources = boards.flatMap(({ repositoryId, stageCount }) => {
    const repositoryName = readable.get(repositoryId);
    return repositoryName === undefined ? [] : [{ repositoryId, repositoryName, stageCount }];
  });
  return { sources: sources.toSorted((a, b) => a.repositoryName.localeCompare(b.repositoryName)) };
});

const errors = mapRelayCommonApiErrors("not_authorized");

export const boardsApi = HttpApiBuilder.group(RelayApi, "boards", (handlers) =>
  handlers
    .handle("read", ({ params }) => readBoard(params.repositoryId).pipe(errors))
    .handle("create", ({ params, payload }) =>
      createBoard(params.repositoryId, payload).pipe(errors),
    )
    .handle("save", ({ params, payload }) => saveBoard(params.repositoryId, payload).pipe(errors))
    .handle("readCard", ({ params }) =>
      readBoardCard(params.repositoryId, params.cardId).pipe(errors),
    )
    .handle("pageClosedCards", ({ params, query }) =>
      pageClosedBoardCards(params.repositoryId, query).pipe(errors),
    )
    .handle("sources", () => listBoardSources().pipe(errors)),
);

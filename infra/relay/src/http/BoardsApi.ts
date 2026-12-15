import type {
  ClosedCardPageQuery,
  CreateBoard,
  MoveBoardCard,
  ResetBoardCard,
  RunBoardStageAgain,
  SaveBoard,
  SaveBoardIntake,
} from "@t3tools/contracts/boards";
import { WorkflowInvalidError } from "@t3tools/contracts/workflows";
import { RelayApi, RelayClientPrincipal } from "@t3tools/contracts/relay";
import * as Effect from "effect/Effect";
import * as HttpApiBuilder from "effect/unstable/httpapi/HttpApiBuilder";
import * as BoardAttention from "../boards/BoardAttention.ts";
import * as BoardCardReads from "../boards/BoardCardReads.ts";
import * as BoardCards from "../boards/BoardCards.ts";
import * as BoardIntakeSave from "../boards/BoardIntakeSave.ts";
import * as Boards from "../boards/Boards.ts";
import * as BoardSave from "../boards/BoardSave.ts";
import * as StageRuns from "../boards/StageRuns.ts";
import { wakeWorkflows } from "../jobs/WorkflowWake.ts";
import { Repositories } from "../tenancy/Repositories.ts";
import { ThreadVmRuntimeConfiguration } from "../threads/ThreadVmRuntimeConfiguration.ts";
import { mapRelayCommonApiErrors } from "./Api.ts";
import { requireVisibleRepository, resolveMembership } from "./TenancyApi.ts";
import { tenancyNotFound } from "./tenancyErrors.ts";
import { authorizeWorkflowRepository } from "./WorkflowsApi.ts";

const modelCatalog = Effect.gen(function* () {
  const { settings } = yield* ThreadVmRuntimeConfiguration;
  return settings?.workflowModelCatalog ?? null;
});

export const readBoard = Effect.fn("BoardsApi.read")(function* (repositoryId: string) {
  const { userId } = yield* RelayClientPrincipal;
  const membership = yield* resolveMembership({ userId });
  const { role } = yield* requireVisibleRepository({ membership, repositoryId });
  const snapshot = yield* Boards.snapshot(repositoryId);
  return { ...snapshot, canEdit: membership.role === "admin" || role === "maintainer" };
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
    yield* modelCatalog,
  );
  return { board, canEdit: true, cards: [], truncated: false };
});

export const saveBoard = Effect.fn("BoardsApi.save")(function* (
  repositoryId: string,
  request: SaveBoard,
) {
  const membership = yield* authorizeWorkflowRepository(repositoryId, true);
  const issue = BoardSave.boardVmDefinitionIssue(request.definition, yield* modelCatalog);
  if (issue) return yield* new WorkflowInvalidError({ message: issue });
  const saved = yield* BoardSave.save(
    { organizationId: membership.organization.organizationId, repositoryId },
    request,
  );
  return { ...saved, canEdit: true };
});

export const saveBoardIntake = Effect.fn("BoardsApi.saveIntake")(function* (
  repositoryId: string,
  request: SaveBoardIntake,
) {
  const membership = yield* authorizeWorkflowRepository(repositoryId, true);
  const snapshot = yield* BoardIntakeSave.saveIntake(
    { organizationId: membership.organization.organizationId, repositoryId },
    membership.userId,
    request,
  );
  yield* wakeWorkflows();
  return { ...snapshot, canEdit: true };
});

export const readBoardCard = Effect.fn("BoardsApi.readCard")(function* (
  repositoryId: string,
  cardId: string,
) {
  yield* authorizeWorkflowRepository(repositoryId);
  const detail = yield* BoardCardReads.readCard(repositoryId, cardId);
  if (!detail) return yield* tenancyNotFound("repository_not_found");
  return detail;
});

const requireRepositoryCard = Effect.fnUntraced(function* (repositoryId: string, cardId: string) {
  const membership = yield* authorizeWorkflowRepository(repositoryId);
  if (!(yield* BoardCardReads.readCard(repositoryId, cardId)))
    return yield* tenancyNotFound("repository_not_found");
  return membership;
});

export const moveBoardCard = Effect.fn("BoardsApi.moveCard")(function* (
  repositoryId: string,
  cardId: string,
  request: MoveBoardCard,
) {
  const { userId } = yield* requireRepositoryCard(repositoryId, cardId);
  const card = yield* StageRuns.movePersonCard({
    cardId,
    expectedRevision: request.expectedRevision,
    stageId: request.stageId,
    userId,
    cancelRunningJob: request.cancelRunningJob === true,
  });
  yield* wakeWorkflows();
  return card;
});

export const runBoardStageAgain = Effect.fn("BoardsApi.runAgain")(function* (
  repositoryId: string,
  cardId: string,
  request: RunBoardStageAgain,
) {
  yield* requireRepositoryCard(repositoryId, cardId);
  const card = yield* BoardCards.requestRun(cardId, request.expectedRevision);
  yield* wakeWorkflows();
  return card;
});

export const resetBoardCard = Effect.fn("BoardsApi.resetCard")(function* (
  repositoryId: string,
  cardId: string,
  request: ResetBoardCard,
) {
  const { userId } = yield* requireRepositoryCard(repositoryId, cardId);
  const card = yield* StageRuns.resetPersonCard({
    cardId,
    expectedRevision: request.expectedRevision,
    userId,
  });
  yield* wakeWorkflows();
  return card;
});

export const pageClosedBoardCards = Effect.fn("BoardsApi.pageClosedCards")(function* (
  repositoryId: string,
  query: ClosedCardPageQuery,
) {
  yield* authorizeWorkflowRepository(repositoryId);
  return yield* BoardCardReads.pageClosedCards(repositoryId, query.cursor);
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

export const listBoardAttention = Effect.fn("BoardsApi.attention")(function* () {
  const { userId } = yield* RelayClientPrincipal;
  return yield* BoardAttention.listAttention(userId);
});

const errors = mapRelayCommonApiErrors("not_authorized");

export const boardsApi = HttpApiBuilder.group(RelayApi, "boards", (handlers) =>
  handlers
    .handle("read", ({ params }) => readBoard(params.repositoryId).pipe(errors))
    .handle("create", ({ params, payload }) =>
      createBoard(params.repositoryId, payload).pipe(errors),
    )
    .handle("save", ({ params, payload }) => saveBoard(params.repositoryId, payload).pipe(errors))
    .handle("saveIntake", ({ params, payload }) =>
      saveBoardIntake(params.repositoryId, payload).pipe(errors),
    )
    .handle("readCard", ({ params }) =>
      readBoardCard(params.repositoryId, params.cardId).pipe(errors),
    )
    .handle("moveCard", ({ params, payload }) =>
      moveBoardCard(params.repositoryId, params.cardId, payload).pipe(errors),
    )
    .handle("runAgain", ({ params, payload }) =>
      runBoardStageAgain(params.repositoryId, params.cardId, payload).pipe(errors),
    )
    .handle("resetCard", ({ params, payload }) =>
      resetBoardCard(params.repositoryId, params.cardId, payload).pipe(errors),
    )
    .handle("pageClosedCards", ({ params, query }) =>
      pageClosedBoardCards(params.repositoryId, query).pipe(errors),
    )
    .handle("sources", () => listBoardSources().pipe(errors))
    .handle("attention", () => listBoardAttention().pipe(errors)),
);

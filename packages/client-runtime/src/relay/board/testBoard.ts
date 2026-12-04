import type {
  Board,
  BoardCardJob,
  BoardCardSummary,
  BoardSnapshot,
  BoardStage,
} from "@t3tools/contracts/boards";
import type { WorkflowStep } from "@t3tools/contracts/workflows";

export const agentStep: WorkflowStep = {
  id: "work",
  kind: "agent",
  title: "Work",
  instruction: "Do the work",
  modelSelection: null,
};

export const stage = (stageId: string, routes: ReadonlyArray<string> = []): BoardStage => ({
  stageId,
  name: stageId.charAt(0).toUpperCase() + stageId.slice(1),
  description: "",
  steps: routes.length > 0 ? [agentStep] : [],
  routes,
  defaultRoute: routes[0] ?? null,
});

export const testBoard = (stages: ReadonlyArray<BoardStage>): Board => ({
  baseBranch: null,
  landingStageId: stages[0]?.stageId ?? "todo",
  stages,
  intake: null,
  boardId: "board",
  organizationId: "org",
  repositoryId: "repo",
  revision: 3,
  copiedFromRepositoryId: null,
  createdAt: "2026-12-04T09:00:00.000Z",
  updatedAt: "2026-12-04T09:00:00.000Z",
});

export const job = (
  status: BoardCardJob["status"],
  needsAttention = status === "awaiting_review" || status === "awaiting_input",
): BoardCardJob => ({ jobId: `job-${status}`, status, queueReason: null, needsAttention });

export const card = (
  cardId: string,
  stageId: string,
  overrides: Partial<BoardCardSummary> = {},
): BoardCardSummary => ({
  cardId,
  boardId: "board",
  repositoryId: "repo",
  issue: {
    workspaceId: "workspace",
    issueId: cardId,
    identifier: `ENG-${cardId}`,
    title: `Issue ${cardId}`,
    url: `https://linear.app/team/issue/ENG-${cardId}`,
  },
  stageId,
  state: "open",
  stop: null,
  activeVisitId: `visit-${cardId}`,
  firstAgentStartedAt: null,
  revision: 1,
  openedAt: "2026-12-04T09:00:00.000Z",
  closedAt: null,
  job: null,
  ...overrides,
});

export const snapshot = (
  stages: ReadonlyArray<BoardStage>,
  cards: ReadonlyArray<BoardCardSummary>,
  overrides: Partial<BoardSnapshot> = {},
): BoardSnapshot => ({
  board: testBoard(stages),
  canEdit: true,
  cards,
  truncated: false,
  ...overrides,
});

import {
  BOARD_MAX_STAGES,
  boardDefinitionError,
  type Board,
  type BoardStage,
} from "@t3tools/contracts/boards";
import * as Equal from "effect/Equal";

export interface BoardDraft {
  readonly baseBranch: string | null;
  readonly landingStageId: string;
  readonly stages: ReadonlyArray<BoardStage>;
}

export const boardDraftOf = (board: Board): BoardDraft => ({
  baseBranch: board.baseBranch,
  landingStageId: board.landingStageId,
  stages: board.stages,
});

export const sameBoardDraft = (left: BoardDraft, right: BoardDraft) =>
  Equal.equals(
    { baseBranch: left.baseBranch, landingStageId: left.landingStageId, stages: left.stages },
    { baseBranch: right.baseBranch, landingStageId: right.landingStageId, stages: right.stages },
  );

export function nextStageName(draft: BoardDraft) {
  const taken = new Set(draft.stages.map((stage) => stage.name.toLowerCase()));
  for (let index = 1; ; index++) {
    const name = index === 1 ? "New stage" : `New stage ${index}`;
    if (!taken.has(name.toLowerCase())) return name;
  }
}

export function addStage(draft: BoardDraft, stageId: string, name = nextStageName(draft)) {
  if (draft.stages.length >= BOARD_MAX_STAGES) return draft;
  const stage: BoardStage = {
    stageId,
    name,
    description: "",
    steps: [],
    routes: [],
    defaultRoute: null,
  };
  return { ...draft, stages: [...draft.stages, stage] };
}

const withoutRoute = (stage: BoardStage, stageId: string): BoardStage => {
  if (!stage.routes.includes(stageId)) return stage;
  const routes = stage.routes.filter((route) => route !== stageId);
  const defaultRoute = stage.defaultRoute === stageId ? (routes[0] ?? null) : stage.defaultRoute;
  return { ...stage, routes, defaultRoute };
};

export function removeStage(draft: BoardDraft, stageId: string): BoardDraft {
  const stages = draft.stages.filter((stage) => stage.stageId !== stageId);
  const [first] = stages;
  if (!first || stages.length === draft.stages.length) return draft;
  return {
    ...draft,
    landingStageId: draft.landingStageId === stageId ? first.stageId : draft.landingStageId,
    stages: stages.map((stage) => withoutRoute(stage, stageId)),
  };
}

export function moveStage(draft: BoardDraft, stageId: string, offset: -1 | 1): BoardDraft {
  const from = draft.stages.findIndex((stage) => stage.stageId === stageId);
  const to = from + offset;
  const moving = draft.stages[from];
  if (from < 0 || to < 0 || to >= draft.stages.length || !moving) return draft;
  const stages = draft.stages.filter((stage) => stage.stageId !== stageId);
  stages.splice(to, 0, moving);
  return { ...draft, stages: orderRoutes(stages) };
}

function orderRoutes(stages: ReadonlyArray<BoardStage>) {
  const position = new Map(stages.map((stage, index) => [stage.stageId, index]));
  const byPosition = (left: string, right: string) =>
    (position.get(left) ?? 0) - (position.get(right) ?? 0);
  return stages.map((stage) => ({ ...stage, routes: [...stage.routes].sort(byPosition) }));
}

const changeStage = (
  draft: BoardDraft,
  stageId: string,
  change: (stage: BoardStage) => BoardStage,
): BoardDraft => ({
  ...draft,
  stages: draft.stages.map((stage) => (stage.stageId === stageId ? change(stage) : stage)),
});

export const renameStage = (draft: BoardDraft, stageId: string, name: string) =>
  changeStage(draft, stageId, (stage) => ({ ...stage, name }));

export const describeStage = (draft: BoardDraft, stageId: string, description: string) =>
  changeStage(draft, stageId, (stage) => ({ ...stage, description }));

function neighbourOf(draft: BoardDraft, stageId: string) {
  const index = draft.stages.findIndex((stage) => stage.stageId === stageId);
  return (draft.stages[index + 1] ?? draft.stages[index - 1])?.stageId ?? null;
}

export function setStageSteps(
  draft: BoardDraft,
  stageId: string,
  steps: BoardStage["steps"],
): BoardDraft {
  const neighbour = neighbourOf(draft, stageId);
  return changeStage(draft, stageId, (stage) => {
    if (steps.length === 0 || stage.steps.length > 0 || stage.routes.length > 0 || !neighbour)
      return { ...stage, steps };
    return { ...stage, steps, routes: [neighbour], defaultRoute: neighbour };
  });
}

export function setStageRoutes(
  draft: BoardDraft,
  stageId: string,
  routes: ReadonlyArray<string>,
): BoardDraft {
  const wanted = new Set(routes);
  const ordered = draft.stages
    .map((stage) => stage.stageId)
    .filter((id) => id !== stageId && wanted.has(id));
  return changeStage(draft, stageId, (stage) => ({
    ...stage,
    routes: ordered,
    defaultRoute:
      stage.defaultRoute !== null && ordered.includes(stage.defaultRoute)
        ? stage.defaultRoute
        : (ordered[0] ?? null),
  }));
}

export const setDefaultRoute = (draft: BoardDraft, stageId: string, routeId: string) =>
  changeStage(draft, stageId, (stage) =>
    stage.routes.includes(routeId) ? { ...stage, defaultRoute: routeId } : stage,
  );

export const setLandingStage = (draft: BoardDraft, stageId: string): BoardDraft =>
  draft.stages.some((stage) => stage.stageId === stageId)
    ? { ...draft, landingStageId: stageId }
    : draft;

export const setBaseBranch = (draft: BoardDraft, baseBranch: string | null): BoardDraft => ({
  ...draft,
  baseBranch,
});

export function boardDraftError(
  draft: BoardDraft,
  stepIssue: (stage: BoardStage) => string | null = () => null,
): string | null {
  const blank = draft.stages.find((stage) => stage.name.trim() === "");
  if (blank) return "Each stage needs a name.";
  if (draft.baseBranch !== null && !draft.baseBranch.trim()) return "Enter a base branch name.";
  const definitionError = boardDefinitionError(normalizedBoardDraft(draft));
  if (definitionError) return definitionError;
  for (const stage of draft.stages) {
    if (stage.steps.length === 0) continue;
    const issue = stepIssue(stage);
    if (issue) return `"${stage.name}": ${issue}`;
  }
  return null;
}

export const normalizedBoardDraft = (draft: BoardDraft): BoardDraft => ({
  ...draft,
  baseBranch: draft.baseBranch?.trim() || null,
  stages: draft.stages.map((stage) => ({
    ...stage,
    name: stage.name.trim(),
    description: stage.description.trim(),
    ...(stage.steps.length === 0 ? { routes: [], defaultRoute: null } : {}),
  })),
});

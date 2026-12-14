import {
  BOARD_MAX_STAGES,
  boardDefinitionError,
  boardStageError,
  type Board,
  type BoardStage,
} from "@t3tools/contracts/boards";
import {
  workflowDefinitionProblem,
  workflowStepFieldProblem,
  type WorkflowStep,
  type WorkflowStepField,
} from "@t3tools/contracts/workflows";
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

const withoutHoldingRoutes = (stage: BoardStage): BoardStage =>
  stage.steps.length === 0 ? { ...stage, routes: [], defaultRoute: null } : stage;

const comparedDraft = (draft: BoardDraft) => ({
  baseBranch: draft.baseBranch,
  landingStageId: draft.landingStageId,
  stages: draft.stages.map(withoutHoldingRoutes),
});

export const stageDisplayName = (name: string) => name.trim() || "Untitled stage";

export const stepDisplayName = (title: string) => title.trim() || "Untitled step";

export type StepKind = "agent" | "conversation" | "input" | "review" | "push" | "open_pull_request";

export function stepKindOf(step: WorkflowStep): StepKind {
  if (step.kind === "action") return step.action === "push" ? "push" : "open_pull_request";
  if (step.kind === "agent" && step.conversation) return "conversation";
  return step.kind;
}

export function newStep(kind: StepKind, id: string): WorkflowStep {
  if (kind === "push" || kind === "open_pull_request")
    return {
      id,
      kind: "action",
      title: kind === "push" ? "Push branch" : "Open PR",
      action: kind === "push" ? "push" : "open_pull_request",
    };
  if (kind === "agent")
    return {
      id,
      kind,
      title: "Agent",
      instruction: "Implement the requested change and verify it.",
      modelSelection: null,
    };
  if (kind === "conversation")
    return {
      id,
      kind: "agent",
      title: "Conversation",
      instruction:
        "Interview the person about this issue until you both share a clear understanding of what to build.",
      modelSelection: null,
      conversation: { role: "member" },
    };
  if (kind === "input")
    return {
      id,
      kind,
      title: "Human input",
      question: "What should the agent know before continuing?",
      role: "member",
    };
  return { id, kind, title: "Review changes", role: "maintainer" };
}

export const sameBoardDraft = (left: BoardDraft, right: BoardDraft) =>
  Equal.equals(comparedDraft(left), comparedDraft(right));

export const sameBoardStage = (left: BoardStage, right: BoardStage) =>
  Equal.equals(withoutHoldingRoutes(left), withoutHoldingRoutes(right));

export function nextStageName(draft: BoardDraft) {
  const taken = new Set(draft.stages.map((stage) => stage.name.toLowerCase()));
  for (let index = 1; ; index++) {
    const name = index === 1 ? "New stage" : `New stage ${index}`;
    if (!taken.has(name.toLowerCase())) return name;
  }
}

export function addStage(draft: BoardDraft, stageId: string, afterStageId?: string) {
  if (draft.stages.length >= BOARD_MAX_STAGES) return draft;
  const stage: BoardStage = {
    stageId,
    name: nextStageName(draft),
    description: "",
    steps: [],
    routes: [],
    defaultRoute: null,
  };
  const after = draft.stages.findIndex((entry) => entry.stageId === afterStageId);
  const at = after < 0 ? draft.stages.length : after + 1;
  return { ...draft, stages: [...draft.stages.slice(0, at), stage, ...draft.stages.slice(at)] };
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

export function placeStage(draft: BoardDraft, stageId: string, index: number): BoardDraft {
  const from = draft.stages.findIndex((stage) => stage.stageId === stageId);
  const moving = draft.stages[from];
  if (!moving || index === from || index < 0 || index >= draft.stages.length) return draft;
  const stages = draft.stages.filter((stage) => stage.stageId !== stageId);
  stages.splice(index, 0, moving);
  return { ...draft, stages: orderRoutes(stages) };
}

export const moveStage = (draft: BoardDraft, stageId: string, offset: -1 | 1) =>
  placeStage(draft, stageId, draft.stages.findIndex((stage) => stage.stageId === stageId) + offset);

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

export const landingStage = (draft: BoardDraft) =>
  draft.stages.find((stage) => stage.stageId === draft.landingStageId);

export const setLandingStage = (draft: BoardDraft, stageId: string): BoardDraft =>
  draft.landingStageId !== stageId && draft.stages.some((stage) => stage.stageId === stageId)
    ? { ...draft, landingStageId: stageId }
    : draft;

export const setBaseBranch = (draft: BoardDraft, baseBranch: string | null): BoardDraft => ({
  ...draft,
  baseBranch,
});

export interface BoardDraftProblem {
  readonly message: string;
  readonly stageId: string | null;
  readonly stepId: string | null;
  readonly field?: "baseBranch" | "stageName" | WorkflowStepField;
}

export interface BoardStepIssue {
  readonly stepId: string;
  readonly title: string;
  readonly detail: string;
}

const atStage = (stage: BoardStage, message: string, stepId: string | null = null) => ({
  message,
  stageId: stage.stageId,
  stepId,
});

const stepOrderStepId = (stage: BoardStage) =>
  stage.steps.length > 0 ? (workflowDefinitionProblem(stage.steps)?.stepId ?? null) : null;

const stepMessage = (stage: BoardStage, title: string, detail: string) =>
  `"${stageDisplayName(stage.name)}", step "${stepDisplayName(title)}": ${detail}`;

function stepFieldProblem(stages: ReadonlyArray<BoardStage>): BoardDraftProblem | null {
  for (const stage of stages)
    for (const step of stage.steps) {
      const problem = workflowStepFieldProblem(step);
      if (problem)
        return {
          ...atStage(stage, stepMessage(stage, step.title, problem.message), step.id),
          field: problem.field,
        };
    }
  return null;
}

const atStageName = (stage: BoardStage, message: string): BoardDraftProblem => ({
  ...atStage(stage, message),
  field: "stageName",
});

function stageNameProblem(stages: ReadonlyArray<BoardStage>): BoardDraftProblem | null {
  const names = new Set<string>();
  for (const [index, stage] of stages.entries()) {
    if (!stage.name) return atStageName(stage, `Stage ${index + 1} needs a name.`);
    const key = stage.name.toLowerCase();
    if (names.has(key))
      return atStageName(stage, `Each stage needs a unique name; "${stage.name}" is used twice.`);
    names.add(key);
  }
  return null;
}

export function boardDraftProblem(
  draft: BoardDraft,
  stepIssue: (stage: BoardStage) => BoardStepIssue | null = () => null,
): BoardDraftProblem | null {
  const normalized = normalizedBoardDraft(draft);
  const { stages } = normalized;
  const nameProblem = stageNameProblem(stages);
  if (nameProblem) return nameProblem;
  if (draft.baseBranch !== null && !draft.baseBranch.trim())
    return {
      message: "Enter a base branch name.",
      stageId: null,
      stepId: null,
      field: "baseBranch",
    };
  const fieldProblem = stepFieldProblem(stages);
  if (fieldProblem) return fieldProblem;
  const ids = new Set(stages.map((stage) => stage.stageId));
  for (const stage of stages) {
    const error = boardStageError(stage, ids);
    if (error) return atStage(stage, error, stepOrderStepId(stage));
  }
  const definitionError = boardDefinitionError(normalized);
  if (definitionError) return { message: definitionError, stageId: null, stepId: null };
  for (const stage of stages) {
    const issue = stage.steps.length > 0 ? stepIssue(stage) : null;
    if (issue) return atStage(stage, stepMessage(stage, issue.title, issue.detail), issue.stepId);
  }
  return null;
}

export const normalizedBoardDraft = (draft: BoardDraft): BoardDraft => ({
  ...draft,
  baseBranch: draft.baseBranch?.trim() || null,
  stages: draft.stages.map((stage) => ({
    ...withoutHoldingRoutes(stage),
    name: stage.name.trim(),
    description: stage.description.trim(),
  })),
});

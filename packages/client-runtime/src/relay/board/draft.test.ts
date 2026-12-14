import { BOARD_MAX_STAGES } from "@t3tools/contracts/boards";
import type { WorkflowStep } from "@t3tools/contracts/workflows";
import { describe, expect, it } from "vite-plus/test";
import {
  addStage,
  boardDraftProblem,
  boardDraftOf,
  moveStage,
  newStep,
  nextStageName,
  normalizedBoardDraft,
  placeStage,
  removeStage,
  renameStage,
  sameBoardDraft,
  setBaseBranch,
  setDefaultRoute,
  setLandingStage,
  setStageRoutes,
  setStageSteps,
  stepKindOf,
  type StepKind,
} from "./draft.ts";
import { agentStep, stage, testBoard } from "./testBoard.ts";

const draft = boardDraftOf(
  testBoard([
    stage("todo"),
    stage("implement", ["review", "done"]),
    stage("review", ["done"]),
    stage("done"),
  ]),
);
const routesOf = (value: typeof draft, stageId: string) =>
  value.stages.find((current) => current.stageId === stageId);
const boardDraftError = (value: typeof draft) => boardDraftProblem(value)?.message ?? null;
const workIssue = { stepId: "work", title: "Work", detail: "No VM model." };

describe("board draft", () => {
  it("adds holding stages with unique names, up to the stage limit", () => {
    const added = addStage(addStage(draft, "a"), "b");
    expect(
      added.stages.slice(-2).map(({ stageId, name, steps }) => [stageId, name, steps]),
    ).toEqual([
      ["a", "New stage", []],
      ["b", "New stage 2", []],
    ]);
    expect(boardDraftError(added)).toBeNull();
    let full = draft;
    for (let index = 0; index < BOARD_MAX_STAGES + 2; index++) full = addStage(full, `s${index}`);
    expect(full.stages).toHaveLength(BOARD_MAX_STAGES);
    expect(nextStageName({ ...draft, stages: [{ ...stage("x"), name: "new STAGE" }] })).toBe(
      "New stage 2",
    );
  });

  it("removes a stage with the routes to it, keeping the board valid", () => {
    const removed = removeStage(draft, "review");
    expect(routesOf(removed, "implement")).toMatchObject({
      routes: ["done"],
      defaultRoute: "done",
    });
    expect(boardDraftError(removed)).toBeNull();
    const landing = removeStage(draft, "todo");
    expect(landing.landingStageId).toBe("implement");
    const single = boardDraftOf(testBoard([stage("only")]));
    expect(removeStage(single, "only")).toBe(single);
    const stranded = removeStage(removeStage(draft, "review"), "done");
    expect(boardDraftProblem(stranded)).toEqual({
      message: '"Implement" needs at least one route.',
      stageId: "implement",
      stepId: null,
    });
  });

  it("reorders stages and keeps each stage's routes in board order", () => {
    const moved = moveStage(draft, "done", -1);
    expect(moved.stages.map(({ stageId }) => stageId)).toEqual([
      "todo",
      "implement",
      "done",
      "review",
    ]);
    expect(routesOf(moved, "implement")?.routes).toEqual(["done", "review"]);
    expect(moveStage(draft, "todo", -1)).toBe(draft);
    expect(moveStage(draft, "done", 1)).toBe(draft);
  });

  it("places a stage at any position, ignoring places that do not exist", () => {
    const first = placeStage(draft, "done", 0);
    expect(first.stages.map(({ stageId }) => stageId)).toEqual([
      "done",
      "todo",
      "implement",
      "review",
    ]);
    expect(routesOf(first, "implement")?.routes).toEqual(["done", "review"]);
    expect(placeStage(draft, "todo", 3).stages.map(({ stageId }) => stageId)).toEqual([
      "implement",
      "review",
      "done",
      "todo",
    ]);
    expect(placeStage(draft, "todo", 0)).toBe(draft);
    expect(placeStage(draft, "todo", 4)).toBe(draft);
    expect(placeStage(draft, "todo", -1)).toBe(draft);
    expect(placeStage(draft, "missing", 1)).toBe(draft);
  });

  it("adds a stage after another one, or at the end when that stage is gone", () => {
    expect(addStage(draft, "x", "implement").stages.map(({ stageId }) => stageId)).toEqual([
      "todo",
      "implement",
      "x",
      "review",
      "done",
    ]);
    expect(addStage(draft, "x", "missing").stages.at(-1)?.stageId).toBe("x");
  });

  it("routes a stage that gains its first step to its neighbour, and saves no routes for holding stages", () => {
    const working = setStageSteps(draft, "todo", [agentStep]);
    expect(routesOf(working, "todo")).toMatchObject({
      routes: ["implement"],
      defaultRoute: "implement",
    });
    const lastWorking = setStageSteps(draft, "done", [agentStep]);
    expect(routesOf(lastWorking, "done")).toMatchObject({ routes: ["review"] });
    const holding = setStageSteps(draft, "implement", []);
    expect(boardDraftError(holding)).toBeNull();
    expect(routesOf(normalizedBoardDraft(holding), "implement")).toMatchObject({
      routes: [],
      defaultRoute: null,
    });
    const swapped = setStageSteps(holding, "implement", [{ ...agentStep, id: "other" }]);
    expect(routesOf(swapped, "implement")).toMatchObject({
      routes: ["review", "done"],
      defaultRoute: "review",
    });
  });

  it("keeps the default route among the routes, never routing a stage to itself", () => {
    const routed = setStageRoutes(draft, "implement", ["done", "implement", "todo", "missing"]);
    expect(routesOf(routed, "implement")).toMatchObject({
      routes: ["todo", "done"],
      defaultRoute: "todo",
    });
    const narrowed = setStageRoutes(draft, "implement", ["review"]);
    expect(routesOf(narrowed, "implement")?.defaultRoute).toBe("review");
    expect(routesOf(setStageRoutes(draft, "implement", []), "implement")?.defaultRoute).toBeNull();
    expect(boardDraftError(setStageRoutes(draft, "implement", []))).toBe(
      '"Implement" needs at least one route.',
    );
    expect(routesOf(setDefaultRoute(draft, "implement", "done"), "implement")?.defaultRoute).toBe(
      "done",
    );
    expect(setDefaultRoute(draft, "implement", "todo")).toEqual(draft);
  });

  it("rejects what the relay would reject, plus the caller's step checks", () => {
    expect(boardDraftError(draft)).toBeNull();
    expect(boardDraftError(renameStage(draft, "review", "IMPLEMENT"))).toContain("unique name");
    expect(boardDraftError(renameStage(draft, "review", " implement "))).toContain("unique name");
    expect(boardDraftProblem(renameStage(draft, "review", "  "))).toMatchObject({
      message: "Stage 3 needs a name.",
      stageId: "review",
      field: "stageName",
    });
    expect(boardDraftProblem(renameStage(draft, "done", " review "))).toMatchObject({
      stageId: "done",
      field: "stageName",
    });
    expect(
      boardDraftProblem(draft, (current) => (current.stageId === "review" ? workIssue : null)),
    ).toEqual({
      message: '"Review", step "Work": No VM model.',
      stageId: "review",
      stepId: "work",
    });
    expect(boardDraftProblem(draft, () => ({ ...workIssue, title: " " }))?.message).toBe(
      '"Implement", step "Untitled step": No VM model.',
    );
  });

  it("points at the step field the relay would refuse", () => {
    const withSteps = (steps: ReadonlyArray<WorkflowStep>) =>
      setStageSteps(draft, "implement", steps);
    const agent = {
      id: "work",
      kind: "agent",
      title: "Work",
      instruction: "Do the work",
      modelSelection: null,
    } satisfies WorkflowStep;
    const ask = (question: string): WorkflowStep => ({
      id: "ask",
      kind: "input",
      title: "Ask",
      question,
      role: "member",
    });
    const push = (commitSubject?: string): WorkflowStep => ({
      id: "push",
      kind: "action",
      title: "Push branch",
      action: "push",
      ...(commitSubject ? { commitSubject } : {}),
    });
    expect(boardDraftProblem(withSteps([{ ...agent, title: "  " }]))).toEqual({
      message: '"Implement", step "Untitled step": Enter a name for this step.',
      stageId: "implement",
      stepId: "work",
      field: "title",
    });
    expect(boardDraftProblem(withSteps([{ ...agent, instruction: " " }]))).toMatchObject({
      message: '"Implement", step "Work": Enter instructions for this Agent step.',
      stepId: "work",
      field: "instruction",
    });
    expect(boardDraftProblem(withSteps([agentStep, ask("")]))).toMatchObject({
      stepId: "ask",
      field: "question",
    });
    expect(boardDraftProblem(withSteps([agentStep, push("fix: {{nope}}")]))).toMatchObject({
      message:
        '"Implement", step "Push branch": Use {{workflowName}} or {{issueKey}} for placeholders.',
      stepId: "push",
      field: "commitSubject",
    });
    expect(
      boardDraftError(withSteps([agentStep, ask("Why?"), push("fix: {{issueKey}}")])),
    ).toBeNull();
  });

  it("names the step that is out of order", () => {
    const review: WorkflowStep = { id: "check", kind: "review", title: "Check", role: "member" };
    const pullRequest = newStep("open_pull_request", "pr");
    const problemFor = (steps: ReadonlyArray<WorkflowStep>) =>
      boardDraftProblem(setStageSteps(draft, "implement", steps));
    expect(problemFor([review, agentStep])).toEqual({
      message: '"Implement": Review must follow an Agent step.',
      stageId: "implement",
      stepId: "check",
    });
    expect(problemFor([agentStep, { ...review, reworkStepId: "later" }])).toMatchObject({
      stepId: "check",
    });
    expect(problemFor([agentStep, pullRequest])).toMatchObject({
      message: '"Implement": Open PR needs a Push branch step after the latest Agent.',
      stepId: "pr",
    });
    expect(problemFor([review])).toMatchObject({
      message: '"Implement": A workflow needs an Agent step.',
      stepId: null,
    });
    expect(boardDraftProblem(setStageRoutes(draft, "implement", []))).toMatchObject({
      message: '"Implement" needs at least one route.',
      stepId: null,
    });
  });

  it("sets the landing stage and base branch, and notices any change", () => {
    expect(setLandingStage(draft, "review").landingStageId).toBe("review");
    expect(setLandingStage(draft, "missing")).toBe(draft);
    expect(setLandingStage(draft, draft.landingStageId)).toBe(draft);
    expect(normalizedBoardDraft(setBaseBranch(draft, "  main ")).baseBranch).toBe("main");
    expect(boardDraftError(setBaseBranch(draft, "  "))).toBe("Enter a base branch name.");
    expect(boardDraftProblem(setBaseBranch(draft, "  "))).toMatchObject({ field: "baseBranch" });
    expect(boardDraftError(setBaseBranch(draft, null))).toBeNull();
    expect(normalizedBoardDraft(renameStage(draft, "todo", " Backlog ")).stages[0]?.name).toBe(
      "Backlog",
    );
    expect(sameBoardDraft(draft, boardDraftOf(testBoard(draft.stages)))).toBe(true);
    expect(sameBoardDraft(draft, renameStage(draft, "todo", "Backlog"))).toBe(false);
    expect(sameBoardDraft(draft, setBaseBranch(draft, "main"))).toBe(false);
  });

  it("reads back the kind every new step was made as", () => {
    const kinds: ReadonlyArray<StepKind> = [
      "agent",
      "conversation",
      "input",
      "review",
      "push",
      "open_pull_request",
    ];
    expect(kinds.map((kind) => stepKindOf(newStep(kind, kind)))).toEqual(kinds);
  });
});

import type { BoardDraft } from "@t3tools/client-runtime/relay/board";
import type { BoardStage } from "@t3tools/contracts/boards";
import type { WorkflowStep } from "@t3tools/contracts/workflows";
import { describe, expect, it } from "vite-plus/test";
import { INTAKE_NODE, resolvedSelection } from "./settingsSelection";

const step: WorkflowStep = {
  id: "work",
  kind: "agent",
  title: "Work",
  instruction: "Do the work",
  modelSelection: null,
};

const stage = (stageId: string, steps: ReadonlyArray<WorkflowStep> = []): BoardStage => ({
  stageId,
  name: stageId,
  description: "",
  steps,
  routes: [],
  defaultRoute: null,
});

const draft: BoardDraft = {
  baseBranch: null,
  landingStageId: "review",
  stages: [stage("todo"), stage("review", [step])],
};

describe("settings selection", () => {
  it("selects the stage and step the address names", () => {
    expect(resolvedSelection(draft, { node: "review", step: "work" })).toEqual({
      node: "review",
      stageId: "review",
      stepId: "work",
    });
    expect(resolvedSelection(draft, { node: INTAKE_NODE, step: "work" })).toEqual({
      node: INTAKE_NODE,
      stageId: null,
      stepId: null,
    });
  });

  it("falls back to the landing stage, then the first stage, then intake", () => {
    expect(resolvedSelection(draft, { node: "removed", step: "work" })).toMatchObject({
      stageId: "review",
      stepId: "work",
    });
    expect(resolvedSelection(draft, {})).toMatchObject({ stageId: "review" });
    expect(resolvedSelection({ ...draft, landingStageId: "removed" }, {})).toMatchObject({
      stageId: "todo",
    });
    expect(resolvedSelection({ ...draft, stages: [] }, { node: "todo" })).toEqual({
      node: INTAKE_NODE,
      stageId: null,
      stepId: null,
    });
  });

  it("drops a step that belongs to another stage", () => {
    expect(resolvedSelection(draft, { node: "todo", step: "work" })).toMatchObject({
      stageId: "todo",
      stepId: null,
    });
  });
});

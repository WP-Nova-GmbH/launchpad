import type { BoardDraft } from "@t3tools/client-runtime/relay/board";
import type { BoardStage } from "@t3tools/contracts/boards";
import type { WorkflowStep } from "@t3tools/contracts/workflows";
import { describe, expect, it } from "vite-plus/test";
import { resolvedSelection, settingsSearch, settingsSelectionOf } from "./settingsSelection";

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

const resolved = (search: { node?: string; step?: string }, board = draft) =>
  resolvedSelection(board, settingsSelectionOf(search));

describe("settings selection", () => {
  it("selects the stage and step the address names", () => {
    expect(resolved({ node: "review", step: "work" })).toEqual({
      stage: draft.stages[1],
      stepId: "work",
    });
    expect(resolved({ node: "intake", step: "work" })).toEqual({
      stage: null,
      stepId: null,
    });
  });

  it("falls back to the landing stage, then the first stage, then intake", () => {
    expect(resolved({ node: "removed", step: "work" })).toMatchObject({
      stage: draft.stages[1],
      stepId: "work",
    });
    expect(resolved({})).toMatchObject({ stage: draft.stages[1] });
    expect(resolved({}, { ...draft, landingStageId: "removed" })).toMatchObject({
      stage: draft.stages[0],
    });
    expect(resolved({ node: "todo" }, { ...draft, stages: [] })).toEqual({
      stage: null,
      stepId: null,
    });
  });

  it("drops a step that belongs to another stage", () => {
    expect(resolved({ node: "todo", step: "work" })).toMatchObject({
      stage: draft.stages[0],
      stepId: null,
    });
  });

  it("reads intake and stages apart from the address and writes them back", () => {
    expect(settingsSelectionOf({ node: "intake", step: "work" })).toEqual({ kind: "intake" });
    expect(settingsSearch({ kind: "intake" })).toEqual({ node: "intake" });
    expect(settingsSearch(settingsSelectionOf({ node: "review", step: "work" }))).toEqual({
      node: "review",
      step: "work",
    });
    expect(settingsSearch(settingsSelectionOf({}))).toEqual({});
  });
});

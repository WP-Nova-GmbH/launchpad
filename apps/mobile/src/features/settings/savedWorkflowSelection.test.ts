import type { RepositoryWorkflowJob, WorkflowSavedResult } from "@t3tools/contracts/workflows";
import { expect, it } from "vite-plus/test";
import { savedWorkflowSelection } from "./savedWorkflowSelection";

const older = {
  resultId: "first",
  turnId: "turn-1",
  turnCount: 1,
  outcome: "completed",
  checkpointRef: "ref-1",
} as WorkflowSavedResult;
const current = {
  ...older,
  resultId: "second",
  turnId: "turn-2",
  turnCount: 2,
  checkpointRef: "ref-2",
};
const review = {
  status: "awaiting_review",
  progress: {
    checkpoint: {
      kind: "review",
      checkpointId: "review",
      turnId: "turn-2",
      checkpointTurnCount: 2,
      checkpointRef: "ref-2",
    },
  },
} as RepositoryWorkflowJob;
const input = { ...review, status: "awaiting_input" } as RepositoryWorkflowJob;
const results = [current, older];

it("opens saved conversation by default, preserves a selected old result, and reopens the exact diff on each inspection", () => {
  const selected = { resultId: "second", reviewKey: null };
  expect(savedWorkflowSelection(review, results, selected, null, null)).toMatchObject({
    result: current,
    view: "conversation",
    currentTarget: true,
  });
  const historical = { resultId: "first", reviewKey: "visit-1" };
  const conversation = { view: "conversation" as const, reviewKey: "visit-1" };
  expect(
    savedWorkflowSelection(review, results, historical, conversation, "visit-1"),
  ).toMatchObject({ result: older, view: "conversation", currentTarget: false });
  expect(
    savedWorkflowSelection(review, results, historical, conversation, "visit-2"),
  ).toMatchObject({ result: current, view: "changes", currentTarget: true });
  expect(
    savedWorkflowSelection(review, [older], historical, conversation, "visit-2"),
  ).toMatchObject({ result: null, view: "changes", currentTarget: false });
});

it("enables an initial Input with no Agent result only after the empty index is confirmed", () => {
  const unselected = { resultId: null, reviewKey: null };
  expect(savedWorkflowSelection(input, null, unselected, null, null).currentTarget).toBe(false);
  expect(savedWorkflowSelection(input, [], unselected, null, null).currentTarget).toBe(true);
  expect(savedWorkflowSelection(review, [], unselected, null, null).currentTarget).toBe(false);
});

it("keeps Input read-only while viewing an earlier result", () => {
  const selected = { resultId: older.resultId, reviewKey: null };
  expect(savedWorkflowSelection(input, results, selected, null, null)).toMatchObject({
    result: older,
    currentTarget: false,
  });
  expect(
    savedWorkflowSelection(input, results, { ...selected, resultId: current.resultId }, null, null),
  ).toMatchObject({ result: current, currentTarget: true });
});

it("follows the new Agent result into Input unless an earlier result was explicitly selected", () => {
  const following = { resultId: null, reviewKey: null };
  expect(
    savedWorkflowSelection({ ...input, status: "running" }, [older], following, null, null).result,
  ).toBe(older);
  expect(savedWorkflowSelection(input, results, following, null, null)).toMatchObject({
    result: current,
    currentTarget: true,
    view: "conversation",
  });
  expect(
    savedWorkflowSelection(input, results, { ...following, resultId: older.resultId }, null, null),
  ).toMatchObject({ result: older, currentTarget: false });
  expect(savedWorkflowSelection(input, results, following, null, null).result).toBe(current);
});

import { describe, expect, it } from "@effect/vitest";
import * as Schema from "effect/Schema";
import {
  BOARD_INTAKE_MAX_LABELS,
  BOARD_MAX_STAGES,
  BoardIntakeSettings,
  BoardStage,
  SaveBoard,
  boardDefinitionError,
  type BoardDefinition,
} from "./boards.ts";
import type { WorkflowStep } from "./workflows.ts";

const agent: WorkflowStep = {
  id: "work",
  kind: "agent",
  title: "Work",
  instruction: "Do the work",
  modelSelection: null,
};
const review: WorkflowStep = { id: "review", kind: "review", title: "Review", role: "maintainer" };

const holding = (stageId: string, name = stageId): BoardStage => ({
  stageId,
  name,
  description: "",
  steps: [],
  routes: [],
  defaultRoute: null,
});
const working = (
  stageId: string,
  routes: ReadonlyArray<string>,
  defaultRoute: string | null = routes[0] ?? null,
): BoardStage => ({ ...holding(stageId), steps: [agent], routes, defaultRoute });
const board = (stages: ReadonlyArray<BoardStage>, landingStageId = "todo"): BoardDefinition => ({
  baseBranch: null,
  landingStageId,
  stages,
});

describe("boardDefinitionError", () => {
  it("accepts boards whose routes all point at other stages on the board", () => {
    expect(
      boardDefinitionError(
        board([
          holding("todo"),
          working("implement", ["review"]),
          working("review", ["done", "implement"], "done"),
          holding("done"),
        ]),
      ),
    ).toBeNull();
    expect(boardDefinitionError(board([holding("todo"), holding("done")]))).toBeNull();
  });

  it.each([
    [
      "a route to a stage that is not on the board",
      board([holding("todo"), working("plan", ["ghost"])]),
      '"plan" routes to a stage that is not on this board.',
    ],
    [
      "a stage routing to itself",
      board([holding("todo"), working("plan", ["plan"])]),
      '"plan" cannot route to itself.',
    ],
    [
      "the same route listed twice",
      board([holding("todo"), working("plan", ["todo", "todo"])]),
      '"plan" lists the same route twice.',
    ],
    [
      "a default route outside the routes",
      board([holding("todo"), working("plan", ["todo"], "done"), holding("done")]),
      '"plan" needs a default route among its routes.',
    ],
    [
      "a stage with steps and no default route",
      board([holding("todo"), working("plan", ["todo"], null)]),
      '"plan" needs a default route among its routes.',
    ],
    [
      "a stage with steps and no routes",
      board([holding("todo"), working("plan", [])]),
      '"plan" needs at least one route.',
    ],
    [
      "routes on a holding stage",
      board([{ ...holding("todo"), routes: ["done"] }, holding("done")]),
      '"todo" has no steps, so it cannot have routes.',
    ],
    [
      "a default route on a holding stage",
      board([{ ...holding("todo"), defaultRoute: "done" }, holding("done")]),
      '"todo" has no steps, so it cannot have routes.',
    ],
    [
      "names that differ only in case",
      board([holding("todo", "Todo"), holding("later", "TODO")]),
      'Each stage needs a unique name; "TODO" is used twice.',
    ],
    [
      "two stages with the same id",
      board([holding("todo", "Todo"), holding("todo", "Later")]),
      "Each stage needs a unique ID.",
    ],
    [
      "more stages than the limit",
      board(
        Array.from({ length: BOARD_MAX_STAGES + 1 }, (_, index) =>
          holding(index === 0 ? "todo" : `stage-${index}`),
        ),
      ),
      `A board can have at most ${BOARD_MAX_STAGES} stages.`,
    ],
    [
      "a landing stage that is not on the board",
      board([holding("todo")], "ghost"),
      "The landing stage is not on this board.",
    ],
    [
      "steps that do not form a valid workflow",
      board([holding("todo"), { ...working("plan", ["todo"]), steps: [agent, agent] }]),
      '"plan": Each workflow step needs a unique ID.',
    ],
    [
      "steps without an Agent step",
      board([holding("todo"), { ...working("plan", ["todo"]), steps: [review] }]),
      '"plan": A workflow needs an Agent step.',
    ],
  ])("rejects %s", (_, definition, reason) => {
    expect(boardDefinitionError(definition)).toBe(reason);
  });

  it("limits stage descriptions to 500 characters", () => {
    const isStage = Schema.is(BoardStage);
    expect(isStage({ ...holding("todo"), description: "x".repeat(500) })).toBe(true);
    expect(isStage({ ...holding("todo"), description: "x".repeat(501) })).toBe(false);
  });

  it("refuses to decode a save whose board is invalid", () => {
    const decode = Schema.decodeUnknownSync(SaveBoard);
    const valid = board([holding("todo"), working("plan", ["todo"])]);
    expect(decode({ expectedRevision: 1, definition: valid }).definition).toEqual(valid);
    expect(() =>
      decode({
        expectedRevision: 1,
        definition: board([holding("todo"), working("plan", ["plan"])]),
      }),
    ).toThrow('"plan" cannot route to itself.');
  });

  it("refuses intake that moves issues into its own status or watches too many labels", () => {
    const isIntake = Schema.is(BoardIntakeSettings);
    const intake = {
      enabled: true,
      grantId: "grant",
      teamId: "team",
      stateId: "todo",
      labelIds: ["agent"],
      inProgressStateId: "doing",
    };
    expect(isIntake(intake)).toBe(true);
    expect(isIntake({ ...intake, inProgressStateId: null })).toBe(true);
    expect(isIntake({ ...intake, inProgressStateId: "todo" })).toBe(false);
    const labels = (count: number) => Array.from({ length: count }, (_, index) => `label-${index}`);
    expect(isIntake({ ...intake, labelIds: labels(BOARD_INTAKE_MAX_LABELS) })).toBe(true);
    expect(isIntake({ ...intake, labelIds: labels(BOARD_INTAKE_MAX_LABELS + 1) })).toBe(false);
  });
});

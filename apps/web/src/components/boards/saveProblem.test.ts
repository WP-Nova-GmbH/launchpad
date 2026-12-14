import { describe, expect, it } from "vite-plus/test";
import { saveProblemOf } from "./saveProblem";

const boardProblem = { message: "Name this stage.", stageId: "todo", stepId: null };
const intakeProblem = { message: "Choose a status.", field: "stateId" } as const;
const show = { problem: () => {}, intake: () => {} };

describe("save problem", () => {
  it("blocks saving on a board problem, ahead of an intake problem", () => {
    expect(
      saveProblemOf({ problem: boardProblem, changed: true }, intakeProblem, show),
    ).toMatchObject({ message: "Name this stage.", blocksSave: true });
  });

  it("lets board changes save past an unfinished intake edit", () => {
    expect(saveProblemOf({ problem: null, changed: true }, intakeProblem, show)).toMatchObject({
      message: "Choose a status.",
      blocksSave: false,
      skipsIntake: true,
    });
    expect(saveProblemOf({ problem: null, changed: false }, intakeProblem, show)).toMatchObject({
      message: "Choose a status.",
      blocksSave: true,
      skipsIntake: false,
    });
    expect(saveProblemOf({ problem: null, changed: true }, null, show)).toBeNull();
  });
});

import { describe, expect, it } from "vite-plus/test";
import {
  agentRouteChoice,
  boardJobState,
  boardLanes,
  canRunStageAgain,
  cardAction,
  cardJobState,
  cardRouteTrail,
  handoffNotePreview,
  intakeNotice,
  moveCancellation,
  moveTargets,
  reviewRouteOptions,
  selectedReviewRoute,
  visitEntryLabel,
} from "./selectors.ts";
import { card, job, snapshot, stage, testBoard } from "./testBoard.ts";

const stages = [
  stage("todo"),
  stage("implement", ["review"]),
  stage("review", ["done"]),
  stage("done"),
];
const failed = {
  reason: "job_failed",
  detail: "Tests failed",
  at: "2026-12-04T10:00:00.000Z",
} as const;

describe("board lanes", () => {
  it("groups cards into one lane per stage in board order, keeping arrival order", () => {
    const lanes = boardLanes(
      snapshot(stages, [card("1", "review"), card("2", "todo"), card("3", "review")]),
    );
    expect(lanes.map(({ stage }) => stage.stageId)).toEqual([
      "todo",
      "implement",
      "review",
      "done",
    ]);
    expect(lanes.map(({ cards }) => cards.map(({ cardId }) => cardId))).toEqual([
      ["2"],
      [],
      ["1", "3"],
      [],
    ]);
    expect(lanes.map(({ holding, landing }) => [holding, landing])).toEqual([
      [true, true],
      [false, false],
      [false, false],
      [true, false],
    ]);
    expect(boardLanes({ board: null, canEdit: true, cards: [], truncated: false })).toEqual([]);
  });
});

describe("card job state", () => {
  it("follows needsAttention over the status, and reads queued work as waiting for a VM", () => {
    expect(boardJobState(null)).toBeNull();
    expect(boardJobState(job("queued"))).toBe("waiting_vm");
    expect(boardJobState(job("waiting_capacity"))).toBe("waiting_vm");
    expect(boardJobState(job("preparing"))).toBe("waiting_vm");
    expect(boardJobState(job("preparing", true))).toBe("needs_you");
    expect(boardJobState(job("running"))).toBe("running");
    expect(boardJobState(job("finishing"))).toBe("running");
    expect(boardJobState(job("awaiting_review"))).toBe("needs_you");
    expect(boardJobState(job("awaiting_review", false))).toBe("running");
    expect(boardJobState(job("done"))).toBe("done");
    expect(boardJobState(job("failed"))).toBe("failed");
    expect(boardJobState(job("cancelled"))).toBe("cancelled");
    expect(boardJobState(job("cancelling", true))).toBe("cancelling");
  });

  it("leaves the job state to the stop once a card has stopped", () => {
    expect(cardJobState(card("1", "implement", { job: job("done") }))).toBe("done");
    expect(cardJobState(card("1", "implement", { job: job("done"), stop: failed }))).toBeNull();
  });

  it("names what a person has to do for a card", () => {
    const action = (overrides: Parameters<typeof card>[2]) =>
      cardAction(card("1", "implement", overrides));
    expect(action({ job: job("awaiting_review") })).toBe("Answer the Review");
    expect(action({ job: job("awaiting_input") })).toBe("Answer the Input");
    expect(action({ job: job("paused", true) })).toBe("Waiting for you");
    expect(action({ job: job("awaiting_review"), stop: failed })).toBe("Decide what to do");
    expect(action({ job: null, stop: failed })).toBe("Decide what to do");
    expect(action({ job: job("running") })).toBeNull();
    expect(action({ job: job("failed", true) })).toBeNull();
    expect(action({ job: null })).toBeNull();
  });
});

describe("route trail", () => {
  it("colours each visit by who moved the card there, and a stop over everything", () => {
    const trail = cardRouteTrail(card("1", "review"), "Review", {
      visitCount: 24,
      visits: [
        { stageId: "todo", stageName: "Todo", by: "linear", stopped: false },
        { stageId: "implement", stageName: "Build", by: "person", stopped: false },
        { stageId: "review", stageName: "Review", by: "agent", stopped: false },
        { stageId: "implement", stageName: "Build", by: "agent", stopped: true },
      ],
    });
    expect(trail).toEqual({
      earlier: 20,
      steps: [
        { position: 21, stageId: "todo", stageName: "Todo", tone: "neutral" },
        { position: 22, stageId: "implement", stageName: "Build", tone: "person" },
        { position: 23, stageId: "review", stageName: "Review", tone: "agent" },
        { position: 24, stageId: "implement", stageName: "Build", tone: "stop" },
      ],
    });
  });

  it("tells a person's reset apart from a move, unless the reset visit stopped", () => {
    const trail = cardRouteTrail(card("1", "todo"), "Todo", {
      visitCount: 3,
      visits: [
        { stageId: "todo", stageName: "Todo", by: "person", reset: true, stopped: true },
        { stageId: "implement", stageName: "Build", by: "person", stopped: false },
        { stageId: "todo", stageName: "Todo", by: "person", reset: true, stopped: false },
      ],
    });
    expect(trail.steps.map(({ tone }) => tone)).toEqual(["stop", "person", "reset"]);
  });

  it("falls back to the current stage when the snapshot carries no trail", () => {
    expect(cardRouteTrail(card("1", "review", { stop: failed }), "Review", undefined)).toEqual({
      earlier: 0,
      steps: [{ position: 1, stageId: "review", stageName: "Review", tone: "stop" }],
    });
    expect(cardRouteTrail(card("1", "todo"), "Todo", undefined).steps[0]?.tone).toBe("neutral");
  });
});

describe("Run again", () => {
  const [, implement, , done] = stages;
  it("is offered only for a stopped card in a stage with steps and no unfinished job", () => {
    const stopped = card("1", "implement", { stop: failed, job: job("failed") });
    expect(canRunStageAgain(stopped, implement)).toBe(true);
    expect(canRunStageAgain({ ...stopped, job: null }, implement)).toBe(true);
    expect(canRunStageAgain({ ...stopped, stop: null }, implement)).toBe(false);
    expect(canRunStageAgain(stopped, done)).toBe(false);
    expect(canRunStageAgain(stopped, undefined)).toBe(false);
    expect(canRunStageAgain({ ...stopped, job: job("running") }, implement)).toBe(false);
    expect(canRunStageAgain({ ...stopped, state: "closed" }, implement)).toBe(false);
  });
});

describe("move confirmation", () => {
  it("names what a move would cancel while the card's job has not ended", () => {
    expect(moveCancellation(card("1", "todo"))).toBeNull();
    expect(moveCancellation(card("1", "implement", { job: job("done") }))).toBeNull();
    expect(moveCancellation(card("1", "implement", { job: job("cancelled") }))).toBeNull();
    expect(moveCancellation(card("1", "implement", { job: job("queued") }))).toBe("job");
    expect(moveCancellation(card("1", "implement", { job: job("running") }))).toBe("job");
    expect(moveCancellation(card("1", "review", { job: job("awaiting_review") }))).toBe("review");
    expect(moveCancellation(card("1", "review", { job: job("awaiting_input") }))).toBe("input");
  });

  it("offers every other stage, not only the routes", () => {
    const targets = moveTargets(snapshot(stages, []), card("1", "implement"));
    expect(targets.map(({ stageId }) => stageId)).toEqual(["todo", "review", "done"]);
  });
});

describe("intake notice", () => {
  const intake = {
    enabled: true,
    grantId: "grant",
    teamId: "team",
    stateId: "state",
    labelIds: [],
    inProgressStateId: null,
    workspaceId: "workspace",
    effectiveAfter: null,
    backfill: null,
    needsGrant: false,
  };
  it("tells editors when intake is missing, off or lost its grant, and turning it off clears the grant warning", () => {
    const board = testBoard(stages);
    const read = (overrides: Partial<typeof board>, canEdit = true) =>
      intakeNotice({ board: { ...board, ...overrides }, canEdit, cards: [], truncated: false });
    expect(read({ intake: null })).toBe("missing");
    expect(read({ intake: { ...intake, enabled: false } })).toBe("off");
    expect(read({ intake: { ...intake, needsGrant: true } })).toBe("needs_grant");
    expect(read({ intake: { ...intake, enabled: false, needsGrant: true } })).toBe("off");
    expect(read({ intake })).toBeNull();
    expect(read({ intake: null }, false)).toBeNull();
  });
});

describe("review routes", () => {
  it("lists the live routes with the default and the agent's choice marked", () => {
    const options = reviewRouteOptions(
      { routes: ["done", "implement", "removed"], defaultRoute: "done" },
      stages,
      agentRouteChoice([
        { route: { kind: "chosen", stageId: "todo", reason: "Earlier" } },
        {},
        { route: { kind: "chosen", stageId: "implement", reason: "Needs fixes" } },
        {},
      ]),
    );
    expect(options).toEqual([
      { stageId: "done", name: "Done", isDefault: true, chosenByAgent: false },
      { stageId: "implement", name: "Implement", isDefault: false, chosenByAgent: true },
    ]);
    expect(agentRouteChoice(undefined)).toBeNull();
    expect(
      agentRouteChoice([
        { route: { kind: "chosen", stageId: "done", reason: "Earlier" } },
        { route: { kind: "none" } },
      ]),
    ).toBeNull();
  });
});

describe("review route selection", () => {
  const options = reviewRouteOptions(
    { routes: ["done", "implement"], defaultRoute: "implement" },
    stages,
    "done",
  );
  it("keeps the person's choice, else preselects the default route", () => {
    expect(selectedReviewRoute(options, null)).toBe("implement");
    expect(selectedReviewRoute(options, "done")).toBe("done");
    expect(selectedReviewRoute(options, "removed")).toBe("implement");
    expect(
      selectedReviewRoute(
        options.map((option) => ({ ...option, isDefault: false })),
        null,
      ),
    ).toBe("done");
    expect(selectedReviewRoute([], "done")).toBeNull();
  });
});

describe("visit history", () => {
  it("says who moved the card into each stage", () => {
    const name = (userId: string) => (userId === "u1" ? "Ada" : "A person");
    expect(visitEntryLabel({ by: "linear" }, name)).toBe("Arrived from Linear");
    expect(visitEntryLabel({ by: "person", userId: "u1" }, name)).toBe("Moved by Ada");
    expect(visitEntryLabel({ by: "person", userId: "u1", reset: true }, name)).toBe("Reset by Ada");
    expect(visitEntryLabel({ by: "agent", fromVisitId: "v1", reason: "Tests pass" }, name)).toBe(
      "Moved by an agent: Tests pass",
    );
    expect(visitEntryLabel({ by: "agent", fromVisitId: "v1", reason: "" }, name)).toBe(
      "Moved by an agent",
    );
  });

  it("collapses only long handoff notes", () => {
    expect(handoffNotePreview("Short note")).toBeNull();
    const preview = handoffNotePreview(`${"a".repeat(279)} ${"b".repeat(40)}`);
    expect(preview).toBe(`${"a".repeat(279)}…`);
  });
});

import { describe, expect, it } from "@effect/vitest";
import type { VisitEntry } from "@t3tools/contracts/boards";
import {
  SEND_BACK_LIMIT,
  type StageRouting,
  type VisitHistoryEntry,
  decideRoute,
  sendBacksSinceLastPerson,
} from "./StageRoutes.ts";

const person: VisitEntry = { by: "person", userId: "user" };
const agent: VisitEntry = { by: "agent", fromVisitId: "visit", reason: "Next." };
const visit = (stageId: string, entry: VisitEntry = agent): VisitHistoryEntry => ({
  stageId,
  entry,
});

const routing = (overrides: Partial<StageRouting> = {}): StageRouting => ({
  routes: ["review", "plan"],
  defaultRoute: "review",
  liveStages: new Map([
    ["todo", "Todo"],
    ["plan", "Plan"],
    ["implement", "Implement"],
    ["review", "Review"],
  ]),
  approvedStageId: null,
  agent: { kind: "none" },
  history: [visit("todo", { by: "linear" }), visit("implement", person)],
  ...overrides,
});

const bouncing = (times: number): ReadonlyArray<VisitHistoryEntry> => [
  visit("todo", { by: "linear" }),
  visit("plan", person),
  visit("implement"),
  ...Array.from({ length: times }, () => [visit("plan"), visit("implement")]).flat(),
];

describe("deciding a settled job's route", () => {
  it("takes the agent's valid choice with its reason", () => {
    expect(
      decideRoute(routing({ agent: { kind: "chosen", stageId: "plan", reason: "Unclear." } })),
    ).toEqual({ kind: "move", stageId: "plan", reason: "Unclear." });
  });

  it("takes the current default route when the agent chose none", () => {
    expect(decideRoute(routing())).toMatchObject({ kind: "move", stageId: "review" });
    expect(decideRoute(routing())).toHaveProperty("reason", expect.stringContaining("default"));
  });

  it("prefers a route a person approved over the agent's choice and a malformed block", () => {
    for (const agentRoute of [
      { kind: "chosen", stageId: "review", reason: "Done." },
      { kind: "invalid", reason: "Not JSON." },
    ] as const)
      expect(decideRoute(routing({ approvedStageId: "plan", agent: agentRoute }))).toMatchObject({
        kind: "move",
        stageId: "plan",
      });
  });

  it.each([
    {
      case: "a malformed block",
      overrides: { agent: { kind: "invalid", reason: "The route block is not valid JSON." } },
      detail: "The agent's route block was invalid: The route block is not valid JSON.",
    },
    {
      case: "a choice outside the stage's routes",
      overrides: { agent: { kind: "chosen", stageId: "todo", reason: "Back." } },
      detail: "The agent's route to Todo is not one of this stage's routes.",
    },
    {
      case: "a route whose target is no longer on the board",
      overrides: {
        agent: { kind: "chosen", stageId: "plan", reason: "Back." },
        liveStages: new Map([["review", "Review"]]),
      },
      detail: "The agent's route leads to plan, which is no longer on the board.",
    },
    {
      case: "a default route removed since the job started",
      overrides: { routes: [], defaultRoute: null },
      detail: "The agent chose no route, and this stage has no default route.",
    },
    {
      case: "an approved route the stage no longer has",
      overrides: { approvedStageId: "plan", routes: ["review"] },
      detail: "The approved route to Plan is not one of this stage's routes.",
    },
  ] as const)("stops the card as route_invalid for $case", ({ overrides, detail }) => {
    expect(decideRoute(routing(overrides))).toEqual({
      kind: "stop",
      reason: "route_invalid",
      detail,
    });
  });

  it("counts agent send-backs into a stage since the last person move", () => {
    expect(sendBacksSinceLastPerson(bouncing(3), "plan")).toBe(3);
    expect(sendBacksSinceLastPerson(bouncing(3), "implement")).toBe(3);
    expect(sendBacksSinceLastPerson([...bouncing(3), visit("plan", person)], "plan")).toBe(0);
    expect(
      sendBacksSinceLastPerson([...bouncing(3), visit("todo", { by: "linear" })], "plan"),
    ).toBe(0);
    expect(sendBacksSinceLastPerson([visit("todo", person), visit("plan")], "plan")).toBe(0);
  });

  it("stops the fourth send-back into a stage as needs_attention, naming it", () => {
    const back = { agent: { kind: "chosen", stageId: "plan", reason: "Again." } } as const;
    expect(decideRoute(routing({ ...back, history: bouncing(SEND_BACK_LIMIT - 1) }))).toMatchObject(
      { kind: "move", stageId: "plan" },
    );
    expect(decideRoute(routing({ ...back, history: bouncing(SEND_BACK_LIMIT) }))).toEqual({
      kind: "stop",
      reason: "needs_attention",
      detail: expect.stringContaining("back to Plan 3 times"),
    });
    expect(
      decideRoute(
        routing({ history: bouncing(SEND_BACK_LIMIT), routes: ["plan"], defaultRoute: "plan" }),
      ),
    ).toMatchObject({ kind: "stop", reason: "needs_attention" });
  });

  it("lets a forward move and a person's approved route past the loop guard", () => {
    expect(decideRoute(routing({ history: bouncing(SEND_BACK_LIMIT) }))).toMatchObject({
      kind: "move",
      stageId: "review",
    });
    expect(
      decideRoute(routing({ approvedStageId: "plan", history: bouncing(SEND_BACK_LIMIT) })),
    ).toMatchObject({ kind: "move", stageId: "plan" });
  });
});

import { BOARD_MAX_STAGES, type BoardStage } from "@t3tools/contracts/boards";
import type { WorkflowStep } from "@t3tools/contracts/workflows";
import { describe, expect, it } from "vite-plus/test";
import { boardRouteLayout, stepStrip, type BoardMapRoute } from "./boardMap.ts";
import { boardDraftOf } from "./draft.ts";
import { agentStep, stage, testBoard } from "./testBoard.ts";

const draftOf = (...stages: ReadonlyArray<BoardStage>) => boardDraftOf(testBoard(stages));

const described = (route: BoardMapRoute) =>
  route.kind === "next"
    ? `${route.from}>${route.to} next${route.isDefault ? " default" : ""}`
    : `${route.from}>${route.to} ${route.side} ${route.lane}${route.isDefault ? " default" : ""}`;

const spanOf = (route: BoardMapRoute) =>
  [Math.min(route.fromIndex, route.toIndex), Math.max(route.fromIndex, route.toIndex)] as const;

function sharedLanes(routes: ReadonlyArray<BoardMapRoute>) {
  const arcs = routes.filter((route) => route.kind === "arc");
  return arcs.flatMap((left, index) =>
    arcs.slice(index + 1).flatMap((right) => {
      const [leftStart, leftEnd] = spanOf(left);
      const [rightStart, rightEnd] = spanOf(right);
      const overlap = leftStart < rightEnd && rightStart < leftEnd;
      return overlap && left.side === right.side && left.lane === right.lane
        ? [`${described(left)} / ${described(right)}`]
        : [];
    }),
  );
}

describe("board route layout", () => {
  it("draws forward routes to the next stage straight and every other route as an arc", () => {
    const layout = boardRouteLayout(
      draftOf(
        stage("plan", ["implement"]),
        stage("implement", ["review", "plan"]),
        stage("review", ["done", "implement"]),
        { ...stage("done", ["plan", "review"]), defaultRoute: "review" },
      ),
    );
    expect(layout.routes.map(described)).toEqual([
      "plan>implement next default",
      "implement>review next default",
      "implement>plan below 0",
      "review>done next default",
      "review>implement below 0",
      "done>plan below 1",
      "done>review below 0 default",
    ]);
    expect(layout.lanes).toEqual({ above: 0, below: 2 });
  });

  it("puts routes that skip ahead above and routes back below, each side with its own lanes", () => {
    const layout = boardRouteLayout(
      draftOf(stage("plan", ["review"]), stage("implement"), stage("review", ["plan"])),
    );
    expect(layout.routes.map(described)).toEqual([
      "plan>review above 0 default",
      "review>plan below 0 default",
    ]);
    expect(layout.lanes).toEqual({ above: 1, below: 1 });
  });

  it("keeps overlapping arcs on separate lanes, shorter ones inside, and lets arcs meeting at a stage share one", () => {
    const layout = boardRouteLayout(
      draftOf(stage("a", ["c", "e"]), stage("b", ["d"]), stage("c", ["e"]), stage("d"), stage("e")),
    );
    expect(sharedLanes(layout.routes)).toEqual([]);
    const lane = (from: string, to: string) =>
      layout.routes.find((route) => route.from === from && route.to === to);
    expect(lane("a", "c")).toMatchObject({ kind: "arc", side: "above", lane: 0 });
    expect(lane("b", "d")).toMatchObject({ kind: "arc", side: "above", lane: 1 });
    expect(lane("c", "e")).toMatchObject({ kind: "arc", side: "above", lane: 0 });
    expect(lane("a", "e")).toMatchObject({ kind: "arc", side: "above", lane: 2 });
    expect(layout.lanes.above).toBe(3);
  });

  it("gives every stage routing back to the first its own lane on a full board", () => {
    const stages = Array.from({ length: BOARD_MAX_STAGES }, (_, index) =>
      index === 0 ? stage("s0") : stage(`s${index}`, ["s0"]),
    );
    const layout = boardRouteLayout(draftOf(...stages));
    expect(layout.routes).toHaveLength(BOARD_MAX_STAGES - 1);
    expect(sharedLanes(layout.routes)).toEqual([]);
    expect(layout.routes.map((route) => (route.kind === "arc" ? route.lane : -1))).toEqual(
      Array.from({ length: BOARD_MAX_STAGES - 1 }, (_, index) => index),
    );
    expect(layout.lanes).toEqual({ above: 0, below: BOARD_MAX_STAGES - 1 });
  });

  it("draws no routes from holding stages, only a person connector to the next stage", () => {
    const layout = boardRouteLayout(
      draftOf(
        { ...stage("todo"), routes: ["done"], defaultRoute: "done" },
        stage("backlog"),
        stage("plan", ["done"]),
        stage("done"),
      ),
    );
    expect(layout.routes.map(described)).toEqual(["plan>done next default"]);
    expect(layout.personConnectors.map(({ from, to }) => `${from}>${to}`)).toEqual([
      "todo>backlog",
      "backlog>plan",
    ]);
  });
});

describe("step strip", () => {
  it("marks who acts in each step", () => {
    const steps: ReadonlyArray<WorkflowStep> = [
      agentStep,
      {
        id: "talk",
        kind: "agent",
        title: "Talk",
        instruction: "Talk it through",
        modelSelection: null,
        conversation: { role: "member" },
      },
      { id: "ask", kind: "input", title: "Ask", question: "What?", role: "member" },
      { id: "check", kind: "review", title: "Check", role: "maintainer" },
      { id: "push", kind: "action", title: "Push", action: "push" },
      { id: "pr", kind: "action", title: "Open PR", action: "open_pull_request" },
    ];
    expect(stepStrip({ ...stage("implement"), steps }).map(({ actor }) => actor)).toEqual([
      "agent",
      "person",
      "person",
      "person",
      "action",
      "action",
    ]);
  });
});

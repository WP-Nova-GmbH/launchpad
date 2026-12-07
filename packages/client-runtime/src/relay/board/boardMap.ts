import type { BoardStage } from "@t3tools/contracts/boards";
import { isAutomaticWorkflowStep, type WorkflowStep } from "@t3tools/contracts/workflows";
import type { BoardDraft } from "./draft.ts";

export type BoardMapSide = "above" | "below";

export interface BoardMapSpan {
  readonly from: string;
  readonly to: string;
  readonly fromIndex: number;
  readonly toIndex: number;
}

type RouteSpan = BoardMapSpan & { readonly isDefault: boolean };

export type BoardMapRoute = RouteSpan &
  (
    | { readonly kind: "next" }
    | { readonly kind: "arc"; readonly side: BoardMapSide; readonly lane: number }
  );

export interface BoardRouteLayout {
  readonly routes: ReadonlyArray<BoardMapRoute>;
  readonly personConnectors: ReadonlyArray<BoardMapSpan>;
  readonly lanes: Readonly<Record<BoardMapSide, number>>;
}

const sideOf = (span: BoardMapSpan): BoardMapSide =>
  span.toIndex > span.fromIndex ? "above" : "below";
const startOf = (span: BoardMapSpan) => Math.min(span.fromIndex, span.toIndex);
const endOf = (span: BoardMapSpan) => Math.max(span.fromIndex, span.toIndex);
const overlaps = (left: BoardMapSpan, right: BoardMapSpan) =>
  startOf(left) < endOf(right) && startOf(right) < endOf(left);

function arcLanes(arcs: ReadonlyArray<RouteSpan>) {
  const lanes = new Map<RouteSpan, number>();
  const inside = [...arcs].sort(
    (left, right) =>
      endOf(left) - startOf(left) - (endOf(right) - startOf(right)) ||
      startOf(left) - startOf(right),
  );
  for (const arc of inside) {
    const taken = new Set(
      [...lanes].flatMap(([other, lane]) =>
        sideOf(other) === sideOf(arc) && overlaps(other, arc) ? [lane] : [],
      ),
    );
    let lane = 0;
    while (taken.has(lane)) lane++;
    lanes.set(arc, lane);
  }
  return lanes;
}

function routeSpans(draft: BoardDraft) {
  const positions = new Map(draft.stages.map((stage, index) => [stage.stageId, index]));
  return draft.stages.flatMap((stage, fromIndex) =>
    stage.steps.length === 0
      ? []
      : stage.routes.flatMap((to): ReadonlyArray<RouteSpan> => {
          const toIndex = positions.get(to);
          if (toIndex === undefined || toIndex === fromIndex) return [];
          return [
            { from: stage.stageId, to, fromIndex, toIndex, isDefault: stage.defaultRoute === to },
          ];
        }),
  );
}

export function boardRouteLayout(draft: BoardDraft): BoardRouteLayout {
  const spans = routeSpans(draft);
  const lanes = arcLanes(spans.filter((span) => span.toIndex !== span.fromIndex + 1));
  const routes = spans.map((span): BoardMapRoute => {
    const lane = lanes.get(span);
    return lane === undefined
      ? { ...span, kind: "next" }
      : { ...span, kind: "arc", side: sideOf(span), lane };
  });
  const laneCount = (side: BoardMapSide) =>
    Math.max(
      0,
      ...routes.map((route) => (route.kind === "arc" && route.side === side ? route.lane + 1 : 0)),
    );
  const personConnectors = draft.stages.flatMap((stage, fromIndex) => {
    const next = draft.stages[fromIndex + 1];
    return stage.steps.length === 0 && next
      ? [{ from: stage.stageId, to: next.stageId, fromIndex, toIndex: fromIndex + 1 }]
      : [];
  });
  return {
    routes,
    personConnectors,
    lanes: { above: laneCount("above"), below: laneCount("below") },
  };
}

export type StepActor = "agent" | "person" | "action";

const actorOf = (step: WorkflowStep): StepActor =>
  step.kind === "action" ? "action" : isAutomaticWorkflowStep(step) ? "agent" : "person";

export const stepStrip = (stage: BoardStage) =>
  stage.steps.map((step) => ({ stepId: step.id, actor: actorOf(step) }));

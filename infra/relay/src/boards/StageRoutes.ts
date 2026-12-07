import type { CardStop, VisitEntry } from "@t3tools/contracts/boards";
import type { WorkflowRouteOutcome } from "@t3tools/contracts/workflows";

export const SEND_BACK_LIMIT = 3;

export type VisitHistoryEntry = { readonly stageId: string; readonly entry: VisitEntry };

export type StageRouting = {
  readonly routes: ReadonlyArray<string>;
  readonly defaultRoute: string | null;
  readonly liveStages: ReadonlyMap<string, string>;
  readonly approvedStageId: string | null;
  readonly agent: WorkflowRouteOutcome;
  readonly history: ReadonlyArray<VisitHistoryEntry>;
};

type RouteStop = Extract<CardStop["reason"], "route_invalid" | "needs_attention">;

export type RouteDecision =
  | { readonly kind: "move"; readonly stageId: string; readonly reason: string }
  | { readonly kind: "stop"; readonly reason: RouteStop; readonly detail: string };

type Chooser = "person" | "agent" | "default";
type Choice = { readonly stageId: string; readonly reason: string; readonly by: Chooser };

const stop = (reason: RouteStop, detail: string): RouteDecision => ({
  kind: "stop",
  reason,
  detail,
});

const DEFAULT_ROUTE_REASON = "The agent chose no route, so the card took the default route.";
const APPROVED_ROUTE_REASON = "A person chose this route when approving the review.";

function choose(routing: StageRouting): Choice | RouteDecision {
  if (routing.approvedStageId)
    return { stageId: routing.approvedStageId, reason: APPROVED_ROUTE_REASON, by: "person" };
  if (routing.agent.kind === "invalid")
    return stop("route_invalid", `The agent's route block was invalid: ${routing.agent.reason}`);
  if (routing.agent.kind === "chosen")
    return { stageId: routing.agent.stageId, reason: routing.agent.reason, by: "agent" };
  if (routing.defaultRoute === null)
    return stop("route_invalid", "The agent chose no route, and this stage has no default route.");
  return { stageId: routing.defaultRoute, reason: DEFAULT_ROUTE_REASON, by: "default" };
}

const chooserLabel: Record<Chooser, string> = {
  person: "The approved route",
  agent: "The agent's route",
  default: "The default route",
};

function invalidRoute(routing: StageRouting, choice: Choice) {
  const target = routing.liveStages.get(choice.stageId) ?? choice.stageId;
  if (!routing.routes.includes(choice.stageId))
    return `${chooserLabel[choice.by]} to ${target} is not one of this stage's routes.`;
  if (!routing.liveStages.has(choice.stageId))
    return `${chooserLabel[choice.by]} leads to ${target}, which is no longer on the board.`;
  return null;
}

export function sendBacksSinceLastPerson(
  history: ReadonlyArray<VisitHistoryEntry>,
  stageId: string,
) {
  const windowStart = history.findLastIndex(({ entry }) => entry.by !== "agent") + 1;
  return history.filter(
    (visit, index) =>
      index >= windowStart &&
      visit.stageId === stageId &&
      visit.entry.by === "agent" &&
      history.slice(0, index).some((earlier) => earlier.stageId === stageId),
  ).length;
}

function loopStop(routing: StageRouting, stageId: string) {
  const visited = routing.history.some((visit) => visit.stageId === stageId);
  if (!visited || sendBacksSinceLastPerson(routing.history, stageId) < SEND_BACK_LIMIT) return null;
  const name = routing.liveStages.get(stageId) ?? stageId;
  return stop(
    "needs_attention",
    `Agents sent this card back to ${name} ${SEND_BACK_LIMIT} times since a person last moved it. Check the work, then move the card or run this stage again.`,
  );
}

export function decideRoute(routing: StageRouting): RouteDecision {
  const choice = choose(routing);
  if ("kind" in choice) return choice;
  const invalid = invalidRoute(routing, choice);
  if (invalid) return stop("route_invalid", invalid);
  const looping = choice.by === "person" ? null : loopStop(routing, choice.stageId);
  return looping ?? { kind: "move", stageId: choice.stageId, reason: choice.reason };
}

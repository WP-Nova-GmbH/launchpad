import {
  WORKFLOW_HANDOFF_NOTE_LIMIT,
  WORKFLOW_ROUTE_REASON_LIMIT,
  type WorkflowRouteOutcome,
  type WorkflowStageRoute,
} from "@t3tools/contracts/workflows";
import { Option, Schema } from "effect";
import type { WorkflowRun } from "./WorkflowRunStore.ts";

export type WorkflowRouteReading = {
  readonly route: WorkflowRouteOutcome;
  readonly handoffNote: string | null;
};

const ROUTE_INFO = "workflow-route";
const STAGE_ID_LIMIT = 64;
const fencePattern = /^```([^\n`]*)\n([\s\S]*?)^```[^\S\n]*$/gm;
const routeLike = (info: string) => /^workflow[-_ ]?routes?\b/i.test(info.trim());
const workflowBlock = (info: string) =>
  routeLike(info) || info.trim().toLowerCase() === "workflow-question";
const decodeJson = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));

const invalid = (reason: string): WorkflowRouteOutcome => ({ kind: "invalid", reason });

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

function readBlock(info: string, body: string): WorkflowRouteOutcome {
  if (info.trim() !== ROUTE_INFO)
    return invalid(`The route block must start with \`\`\`${ROUTE_INFO}.`);
  const decoded = decodeJson(body);
  if (Option.isNone(decoded)) return invalid("The route block is not valid JSON.");
  const value = decoded.value;
  if (!isRecord(value)) return invalid("The route block must be a JSON object.");
  const extra = Object.keys(value).filter((key) => key !== "route" && key !== "reason");
  if (extra.length) return invalid("The route block may hold only route and reason.");
  const stageId = typeof value.route === "string" ? value.route.trim() : "";
  const reason = typeof value.reason === "string" ? value.reason.trim() : "";
  if (!stageId || stageId.length > STAGE_ID_LIMIT)
    return invalid("The route block must name a stage id from the list.");
  if (!reason) return invalid("The route block must give a reason.");
  if (reason.length > WORKFLOW_ROUTE_REASON_LIMIT)
    return invalid(`The route's reason is longer than ${WORKFLOW_ROUTE_REASON_LIMIT} characters.`);
  return { kind: "chosen", stageId, reason };
}

const fences = (text: string) => [...text.matchAll(fencePattern)];

function noteOutsideBlocks(text: string) {
  const parts: Array<string> = [];
  let start = 0;
  for (const fence of fences(text)) {
    if (!workflowBlock(fence[1] ?? "")) continue;
    parts.push(text.slice(start, fence.index));
    start = fence.index + fence[0].length;
  }
  parts.push(text.slice(start));
  const note = parts
    .map((part) => part.trim())
    .filter(Boolean)
    .join("\n\n");
  return note ? note.slice(0, WORKFLOW_HANDOFF_NOTE_LIMIT).trim() : null;
}

export function parseWorkflowRoute(text: string | null): WorkflowRouteReading {
  const message = text ?? "";
  const block = fences(message).findLast((fence) => routeLike(fence[1] ?? ""));
  return {
    route: block ? readBlock(block[1] ?? "", block[2] ?? "") : { kind: "none" },
    handoffNote: noteOutsideBlocks(message),
  };
}

export function workflowRouteText(messages: ReadonlyArray<string>) {
  const start = messages.findLastIndex((text) =>
    fences(text).some((fence) => routeLike(fence[1] ?? "")),
  );
  return messages.slice(start < 0 ? -1 : start).join("\n\n") || null;
}

const routeLine = (route: WorkflowStageRoute) =>
  [
    `- ${route.name} (id: ${route.stageId})${route.isDefault ? ", the default" : ""}`,
    ...(route.description.trim() ? [`  ${route.description.trim()}`] : []),
  ].join("\n");

export type WorkflowRouteEnding = "agent" | "conversation" | "person";

const routeBlock = (routes: ReadonlyArray<WorkflowStageRoute>) => {
  const example = routes.find((route) => route.isDefault) ?? routes[0];
  return [
    "Then end that message with exactly one fenced block like this, and put it in no other message:",
    [
      `\`\`\`${ROUTE_INFO}`,
      JSON.stringify({ route: example?.stageId ?? "stage-id", reason: "Why the card goes there." }),
      "```",
    ].join("\n"),
    `Use an id from the list. Keep the reason under ${WORKFLOW_ROUTE_REASON_LIMIT} characters. Without the block, the card takes the default route.`,
  ];
};

export function workflowRouteProtocol(
  routes: ReadonlyArray<WorkflowStageRoute>,
  ending: WorkflowRouteEnding,
) {
  return [
    ending === "person"
      ? "This is the last Agent step of a board stage. A person ends this conversation, and the card then takes the default route. The stages it can go to:"
      : "This is the last Agent step of a board stage. When your work is done, choose where the card goes next. The stages it can go to:",
    routes.map(routeLine).join("\n"),
    "Write a handoff note for the next stage in your final message: what you did, what is left, and what the next stage needs to know.",
    ...(ending === "person" ? ["Add no route block."] : routeBlock(routes)),
    ...(ending === "conversation"
      ? [
          'This step is a conversation. Add the route block only when you end it in your first turn with {"finished": true}. When a person ends the conversation, the card takes the default route.',
        ]
      : []),
  ].join("\n\n");
}

const workflowStepRoutes = (run: WorkflowRun, stepId: string) =>
  run.routes &&
  run.workflow.definition.steps.findLast((step) => step.kind === "agent")?.id === stepId
    ? run.routes
    : null;

type WorkflowStep = WorkflowRun["workflow"]["definition"]["steps"][number];

export function workflowRoutePrompt(run: WorkflowRun, step: WorkflowStep | undefined) {
  const routes = step?.kind === "agent" ? workflowStepRoutes(run, step.id) : null;
  if (!routes || step?.kind !== "agent") return [];
  const conversation = step.conversation;
  const ending = !conversation
    ? "agent"
    : conversation.skipWhenNoQuestions
      ? "conversation"
      : "person";
  return [workflowRouteProtocol(routes, ending)];
}

const routeEntry = ({ route, handoffNote }: WorkflowRouteReading) => ({
  route,
  ...(handoffNote ? { handoffNote } : {}),
});

export const agentRouteEntry = (
  run: WorkflowRun,
  stepId: string,
  messages: ReadonlyArray<string>,
) =>
  workflowStepRoutes(run, stepId)
    ? routeEntry(parseWorkflowRoute(workflowRouteText(messages)))
    : null;

export const personRouteEntry = (run: WorkflowRun, stepId: string, details: string | undefined) =>
  workflowStepRoutes(run, stepId)
    ? routeEntry({
        route: { kind: "none" },
        handoffNote: parseWorkflowRoute(details ?? null).handoffNote,
      })
    : null;

import {
  WORKFLOW_HANDOFF_NOTE_LIMIT,
  WORKFLOW_ROUTE_REASON_LIMIT,
} from "@t3tools/contracts/workflows";
import { describe, expect, it } from "vite-plus/test";
import { parseWorkflowRoute, workflowRouteProtocol, workflowRouteText } from "./workflowRoute.ts";

const block = (json: string, info = "workflow-route") => ["```" + info, json, "```"].join("\n");
const choice = (route: string, reason = "Ready for review.") => JSON.stringify({ route, reason });
const routes = [
  {
    stageId: "review",
    name: "Review",
    description: "A person checks the change.",
    isDefault: true,
  },
  { stageId: "plan", name: "Plan", description: "", isDefault: false },
];

describe("parseWorkflowRoute", () => {
  it.each([
    {
      name: "a valid block, with the text around it as the note",
      text: `Added the parser.\n\n${block(choice("review"))}\nTests pass.`,
      route: { kind: "chosen", stageId: "review", reason: "Ready for review." },
      note: "Added the parser.\n\nTests pass.",
    },
    {
      name: "no block",
      text: "Added the parser.",
      route: { kind: "none" },
      note: "Added the parser.",
    },
    {
      name: "malformed JSON",
      text: block('{"route": "review",'),
      route: { kind: "invalid", reason: "The route block is not valid JSON." },
      note: null,
    },
    {
      name: "a wrong info string",
      text: block(choice("review"), "workflow-routes"),
      route: { kind: "invalid", reason: "The route block must start with ```workflow-route." },
      note: null,
    },
    {
      name: "extra fields",
      text: block(JSON.stringify({ route: "review", reason: "Done.", confidence: 0.9 })),
      route: { kind: "invalid", reason: "The route block may hold only route and reason." },
      note: null,
    },
    {
      name: "a reason over the limit",
      text: block(choice("review", "r".repeat(WORKFLOW_ROUTE_REASON_LIMIT + 1))),
      route: {
        kind: "invalid",
        reason: `The route's reason is longer than ${WORKFLOW_ROUTE_REASON_LIMIT} characters.`,
      },
      note: null,
    },
    {
      name: "a missing reason",
      text: block(JSON.stringify({ route: "review" })),
      route: { kind: "invalid", reason: "The route block must give a reason." },
      note: null,
    },
    {
      name: "a route that is not a stage id",
      text: block(JSON.stringify({ route: 7, reason: "Done." })),
      route: { kind: "invalid", reason: "The route block must name a stage id from the list." },
      note: null,
    },
    {
      name: "an array instead of an object",
      text: block("[]"),
      route: { kind: "invalid", reason: "The route block must be a JSON object." },
      note: null,
    },
    {
      name: "two blocks, where the last wins and neither stays in the note",
      text: `${block(choice("plan"))}\nOn second thought.\n${block(choice("review"))}`,
      route: { kind: "chosen", stageId: "review", reason: "Ready for review." },
      note: "On second thought.",
    },
    {
      name: "a malformed block after a valid one",
      text: `${block(choice("review"))}\n${block("not json")}`,
      route: { kind: "invalid", reason: "The route block is not valid JSON." },
      note: null,
    },
  ])("reads $name", ({ text, route, note }) => {
    expect(parseWorkflowRoute(text)).toEqual({ route, handoffNote: note });
  });

  it("keeps the first part of a note over the limit", () => {
    const note = `${"a".repeat(WORKFLOW_HANDOFF_NOTE_LIMIT)}${"b".repeat(100)}`;
    const reading = parseWorkflowRoute(`${note}\n${block(choice("review"))}`);
    expect(reading.handoffNote).toBe("a".repeat(WORKFLOW_HANDOFF_NOTE_LIMIT));
  });

  it("leaves a conversation's finished block out of the note", () => {
    const text = `CSV only.\n${block('{"finished": true}', "workflow-question")}\n${block(choice("review"))}`;
    expect(parseWorkflowRoute(text).handoffNote).toBe("CSV only.");
  });

  it("keeps other code blocks in the note", () => {
    const code = block("const x = 1;", "ts");
    expect(parseWorkflowRoute(`Changed:\n${code}`)).toEqual({
      route: { kind: "none" },
      handoffNote: `Changed:\n${code}`,
    });
  });

  it("has no note for an empty turn", () => {
    expect(parseWorkflowRoute(null)).toEqual({ route: { kind: "none" }, handoffNote: null });
  });
});

describe("workflowRouteText", () => {
  it("reads from the last message holding a route block, or the final message", () => {
    const routed = `Done.\n${block(choice("review"))}`;
    expect(workflowRouteText(["Looking at files.", routed, "Also fixed a typo."])).toBe(
      `${routed}\n\nAlso fixed a typo.`,
    );
    expect(workflowRouteText(["Looking at files.", "Done."])).toBe("Done.");
    expect(workflowRouteText([])).toBeNull();
  });
});

describe("workflowRouteProtocol", () => {
  it("lists each route by name, id and description and marks the default", () => {
    const text = workflowRouteProtocol(routes, "agent");
    expect(text).toContain("- Review (id: review), the default\n  A person checks the change.");
    expect(text).toContain("- Plan (id: plan)\n");
    expect(text).toContain(block(choice("review", "Why the card goes there.")));
    expect(text).not.toContain("conversation");
  });

  it("tells a conversation the agent may end when its block counts", () => {
    const text = workflowRouteProtocol(routes, "conversation");
    expect(text).toContain("```workflow-route");
    expect(text).toContain("When a person ends the conversation");
  });

  it("asks only for a note when a person ends the conversation", () => {
    const text = workflowRouteProtocol(routes, "person");
    expect(text).toContain("- Review (id: review), the default");
    expect(text).toContain("handoff note");
    expect(text).not.toContain("```workflow-route");
  });
});

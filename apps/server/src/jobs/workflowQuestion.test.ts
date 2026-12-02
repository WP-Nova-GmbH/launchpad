import { describe, expect, it } from "vite-plus/test";
import { parseWorkflowQuestion, workflowQuestionSkipReason } from "./workflowQuestion.ts";

const block = (json: string) => ["```workflow-question", json, "```"].join("\n");
const question = JSON.stringify({
  question: "Should the export include archived rows?",
  options: [
    { label: "No, export what the table shows", description: "Totals match the table." },
    { label: "Yes, always include them" },
  ],
  recommended: 0,
});

describe("parseWorkflowQuestion", () => {
  it("reads a question with options and keeps the text above it as details", () => {
    expect(parseWorkflowQuestion(`The table hides archived rows.\n\n${block(question)}\n`)).toEqual(
      {
        kind: "question",
        details: "The table hides archived rows.",
        question: "Should the export include archived rows?",
        options: [
          { label: "No, export what the table shows", description: "Totals match the table." },
          { label: "Yes, always include them", description: "" },
        ],
        recommended: 0,
      },
    );
  });

  it("reads finished with the summary above it", () => {
    expect(parseWorkflowQuestion(`CSV only.\n${block('{"finished": true}')}`)).toEqual({
      kind: "finished",
      details: "CSV only.",
    });
  });

  it("uses only the last block", () => {
    const parsed = parseWorkflowQuestion(
      `${block('{"finished": true}')}\nOne more thing.\n${block(question)}`,
    );
    expect(parsed.kind).toBe("question");
  });

  it("drops a recommendation that points past the options", () => {
    const parsed = parseWorkflowQuestion(
      block(JSON.stringify({ ...JSON.parse(question), recommended: 5 })),
    );
    expect(parsed).toMatchObject({ kind: "question", recommended: null });
  });

  it.each([
    ["no block", "What should the export include?"],
    ["malformed JSON", block('{"question": "Which?", "options": [')],
    ["one option", block('{"question": "Which?", "options": [{"label": "Only"}]}')],
    [
      "too many options",
      block(
        JSON.stringify({
          question: "Which?",
          options: ["a", "b", "c", "d", "e"].map((label) => ({ label })),
        }),
      ),
    ],
    ["another info string", '```json\n{"finished": true}\n```'],
    ["finished written as text", 'I am {"finished": true} with planning.'],
  ])("fails closed to free text with %s", (_, text) => {
    expect(parseWorkflowQuestion(text)).toEqual({ kind: "free_text", details: text.trim() });
  });

  it("treats a missing message as free text", () => {
    expect(parseWorkflowQuestion(null)).toEqual({ kind: "free_text", details: null });
  });

  it("keeps the end of very long details", () => {
    const parsed = parseWorkflowQuestion(`${"a".repeat(9_000)}END\n${block(question)}`);
    expect(parsed.details).toHaveLength(8_000);
    expect(parsed.details?.endsWith("END")).toBe(true);
  });
});

describe("workflowQuestionSkipReason", () => {
  it("falls back when the agent gave no reason and caps long reasons", () => {
    expect(workflowQuestionSkipReason(null)).toBe("The agent had no questions.");
    expect(workflowQuestionSkipReason("x".repeat(900))).toHaveLength(500);
  });
});

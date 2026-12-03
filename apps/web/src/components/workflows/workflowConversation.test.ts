import { describe, expect, it } from "vite-plus/test";
import {
  WORKFLOW_CONVERSATION_FINISH,
  type WorkflowInputCheckpoint,
} from "@t3tools/contracts/workflows";
import {
  defaultWorkflowConversationChoice,
  workflowConversationCheckpoint,
  workflowConversationResponse,
} from "./workflowConversation";

const question = {
  checkpointId: "question",
  kind: "input",
  stepId: "grill",
  generation: 0,
  role: "member",
  question: "Should the export include archived rows?",
  result: { checkpointId: "result", turnId: "turn", checkpointRef: "ref", checkpointTurnCount: 2 },
  options: [
    { label: "No, export what the table shows", description: "" },
    { label: "Yes, always include them", description: "" },
  ],
  recommended: 1,
} satisfies WorkflowInputCheckpoint;
const closing = {
  ...question,
  question: "Planning looks finished. Carry on?",
  options: [
    { label: "Yes, carry on", description: "", value: WORKFLOW_CONVERSATION_FINISH },
    { label: "Not yet, keep planning", description: "" },
  ],
  recommended: 0,
  closing: true,
} satisfies WorkflowInputCheckpoint;

describe("workflowConversationCheckpoint", () => {
  it("only treats input checkpoints with an Agent result as Conversation questions", () => {
    const { result: _result, ...plainInput } = question;
    expect(workflowConversationCheckpoint(question)).toBe(question);
    expect(workflowConversationCheckpoint(plainInput)).toBeNull();
    expect(workflowConversationCheckpoint(question.result)).toBeNull();
  });
});

describe("defaultWorkflowConversationChoice", () => {
  it("starts on a kept own answer, then the recommendation", () => {
    expect(defaultWorkflowConversationChoice(question, "Only for admins")).toBe("other");
    expect(defaultWorkflowConversationChoice(question, "  ")).toBe(1);
    expect(defaultWorkflowConversationChoice({ ...question, recommended: 4 }, "")).toBeNull();
    const { recommended: _recommended, ...withoutRecommendation } = question;
    expect(defaultWorkflowConversationChoice(withoutRecommendation, "")).toBeNull();
  });
});

describe("workflowConversationResponse", () => {
  it("sends the chosen option, or own text exactly as typed", () => {
    expect(workflowConversationResponse(question, 0, "")).toEqual({
      text: "No, export what the table shows",
    });
    expect(workflowConversationResponse(question, "other", " Only for admins\n")).toEqual({
      text: " Only for admins\n",
    });
    expect(workflowConversationResponse(question, "other", "  ")).toBeNull();
    expect(workflowConversationResponse(question, null, "Only for admins")).toBeNull();
  });

  it("keeps a draft out of the answer while an option is chosen", () => {
    expect(workflowConversationResponse(question, 1, "Only for admins")).toEqual({
      text: "Yes, always include them",
    });
  });

  it("ends the step from the closing question's carry-on option", () => {
    expect(workflowConversationResponse(closing, 0, "")).toEqual({ finish: true });
    expect(workflowConversationResponse(closing, 1, "")).toEqual({
      text: "Not yet, keep planning",
    });
    expect(workflowConversationResponse(closing, "other", "Also cover exports")).toEqual({
      text: "Also cover exports",
    });
  });
});

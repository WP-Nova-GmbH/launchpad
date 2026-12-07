import type { WorkflowDefinition, WorkflowStep } from "@t3tools/contracts/workflows";
import type { BoardStage } from "@t3tools/contracts/boards";

export type StepKind = "agent" | "conversation" | "input" | "review" | "push" | "open_pull_request";

export const stepKinds: ReadonlyArray<{ kind: StepKind; label: string; detail: string }> = [
  { kind: "agent", label: "Agent", detail: "Run an agent with your instructions." },
  {
    kind: "conversation",
    label: "Conversation",
    detail: "The agent asks a person questions until planning is done.",
  },
  { kind: "input", label: "Human input", detail: "Pause until someone answers a question." },
  { kind: "review", label: "Review", detail: "Pause for approval or requested changes." },
  { kind: "push", label: "Push branch", detail: "Commit the changes and push the card branch." },
  { kind: "open_pull_request", label: "Open PR", detail: "Open a pull request on GitHub." },
];

export function newStep(kind: StepKind, id: string): WorkflowStep {
  if (kind === "push" || kind === "open_pull_request")
    return {
      id,
      kind: "action",
      title: kind === "push" ? "Push branch" : "Open PR",
      action: kind === "push" ? "push" : "open_pull_request",
    };
  if (kind === "agent")
    return {
      id,
      kind,
      title: "Agent",
      instruction: "Implement the requested change and verify it.",
      modelSelection: null,
    };
  if (kind === "conversation")
    return {
      id,
      kind: "agent",
      title: "Conversation",
      instruction:
        "Interview the person about this issue until you both share a clear understanding of what to build.",
      modelSelection: null,
      conversation: { role: "member" },
    };
  if (kind === "input")
    return {
      id,
      kind,
      title: "Human input",
      question: "What should the agent know before continuing?",
      role: "member",
    };
  return { id, kind, title: "Review changes", role: "maintainer" };
}

export const stageDefinition = (
  stage: BoardStage,
  baseBranch: string | null,
): WorkflowDefinition => ({
  name: stage.name.trim() || "Stage",
  target: { kind: "vm", baseBranch },
  steps: stage.steps,
});

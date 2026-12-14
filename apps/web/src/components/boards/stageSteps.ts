import type { StepKind } from "@t3tools/client-runtime/relay/board";
import type { WorkflowDefinition } from "@t3tools/contracts/workflows";
import type { BoardStage } from "@t3tools/contracts/boards";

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

export const stageDefinition = (
  stage: BoardStage,
  baseBranch: string | null,
): WorkflowDefinition => ({
  name: stage.name.trim() || "Stage",
  target: { kind: "vm", baseBranch },
  steps: stage.steps,
});

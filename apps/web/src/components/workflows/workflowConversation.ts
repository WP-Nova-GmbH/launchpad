import type { WorkflowCheckpoint, WorkflowInputCheckpoint } from "@t3tools/contracts/workflows";
import { workflowConversationAnswer } from "@t3tools/client-runtime/relay/workflow-responses";

/** An option index, the person's own answer, or nothing chosen yet. */
export type WorkflowConversationChoice = number | "other" | null;

/** Conversation questions carry the Agent turn that asked them; plain Input checkpoints do not. */
export const workflowConversationCheckpoint = (
  checkpoint: WorkflowCheckpoint | null | undefined,
) => (checkpoint?.kind === "input" && checkpoint.result ? checkpoint : null);

/** Start on a kept own answer, otherwise on the agent's recommendation. */
export function defaultWorkflowConversationChoice(
  checkpoint: WorkflowInputCheckpoint,
  draft: string,
): WorkflowConversationChoice {
  if (draft.trim()) return "other";
  const recommended = checkpoint.recommended;
  return recommended !== undefined && checkpoint.options?.[recommended] ? recommended : null;
}

/**
 * What answering sends. Own text goes out as typed, like an Input answer, so its
 * draft clears once the relay acknowledges it; a kept draft never overrides a chosen option.
 */
export function workflowConversationResponse(
  checkpoint: WorkflowInputCheckpoint,
  choice: WorkflowConversationChoice,
  draft: string,
) {
  if (choice === null) return null;
  if (choice === "other") return draft.trim() ? { text: draft } : null;
  return workflowConversationAnswer(checkpoint, choice, "");
}

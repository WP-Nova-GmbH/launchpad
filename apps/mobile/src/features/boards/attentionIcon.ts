import type { BoardAttentionCard } from "@t3tools/contracts/boards";

export function attentionIcon(card: Pick<BoardAttentionCard, "stopReason" | "jobStatus">) {
  if (card.stopReason) return "exclamationmark.circle";
  if (card.jobStatus === "awaiting_review") return "eye";
  if (card.jobStatus === "awaiting_input") return "text.bubble";
  return "exclamationmark.triangle";
}

import type { BoardAttentionCard, BoardAttentionList, CardStop } from "@t3tools/contracts/boards";
import { WAITING_FOR_YOU } from "./selectors.ts";

export const attentionStopReasons: Record<CardStop["reason"], string> = {
  job_failed: "Failed",
  job_cancelled: "Cancelled",
  route_invalid: "Invalid route",
  needs_attention: "Sent back too many times",
};

export function attentionReason(card: Pick<BoardAttentionCard, "stopReason" | "jobStatus">) {
  if (card.stopReason) return attentionStopReasons[card.stopReason];
  if (card.jobStatus === "awaiting_review") return "Review waiting";
  if (card.jobStatus === "awaiting_input") return "Input waiting";
  return WAITING_FOR_YOU;
}

export const attentionCardTitle = (card: Pick<BoardAttentionCard, "issueIdentifier" | "title">) =>
  [card.issueIdentifier, card.title].filter(Boolean).join(" · ");

export interface AttentionStageGroup {
  readonly stageId: string;
  readonly stageName: string;
  readonly cards: ReadonlyArray<BoardAttentionCard>;
}

export interface AttentionRepositoryGroup {
  readonly repositoryId: string;
  readonly repositoryName: string;
  readonly stages: ReadonlyArray<AttentionStageGroup>;
}

const arrival = (card: BoardAttentionCard) => {
  const at = Date.parse(card.since);
  return Number.isNaN(at) ? Number.MAX_SAFE_INTEGER : at;
};

function groupBy(
  cards: ReadonlyArray<BoardAttentionCard>,
  key: (card: BoardAttentionCard) => string,
) {
  const groups = new Map<string, Array<BoardAttentionCard>>();
  for (const card of cards) {
    const group = groups.get(key(card));
    if (group) group.push(card);
    else groups.set(key(card), [card]);
  }
  return [...groups.values()].flatMap(([first, ...rest]) => (first ? [{ first, rest }] : []));
}

function groupStages(cards: ReadonlyArray<BoardAttentionCard>): ReadonlyArray<AttentionStageGroup> {
  return groupBy(cards, (card) => card.stageId)
    .sort((left, right) => left.first.stagePosition - right.first.stagePosition)
    .map(({ first, rest }) => ({
      stageId: first.stageId,
      stageName: first.stageName,
      cards: [first, ...rest].sort((left, right) => arrival(left) - arrival(right)),
    }));
}

export function groupAttentionCards(
  cards: ReadonlyArray<BoardAttentionCard>,
): ReadonlyArray<AttentionRepositoryGroup> {
  return groupBy(cards, (card) => card.repositoryId)
    .map(({ first, rest }) => ({
      repositoryId: first.repositoryId,
      repositoryName: first.repositoryName,
      stages: groupStages([first, ...rest]),
    }))
    .sort(
      (left, right) =>
        left.repositoryName.localeCompare(right.repositoryName) ||
        left.repositoryId.localeCompare(right.repositoryId),
    );
}

export function workflowRunsTitle(
  runs: number | null,
  attention: Pick<BoardAttentionList, "cards" | "truncated"> | null,
) {
  if (runs === null && attention === null) return "Workflow Runs";
  const count = (runs ?? 0) + (attention?.cards.length ?? 0);
  return `Workflow Runs (${count}${attention?.truncated ? "+" : ""})`;
}

import type { BoardCard, BoardCardJob, BoardStage } from "@t3tools/contracts/boards";
import {
  boardJobState,
  boardJobStateLabels,
  canRunStageAgain,
  cardAction,
  cardStopLabels,
} from "./selectors.ts";

export type CardNowTone = "attention" | "active" | "waiting" | "stopped" | "idle" | "closed";

export type CardNowAction =
  | { readonly kind: "open_review" | "open_job" | "watch_job"; readonly jobId: string }
  | { readonly kind: "run_again" };

export interface CardNow {
  readonly tone: CardNowTone;
  readonly title: string;
  readonly detail: string | null;
  readonly since: string | null;
  readonly action: CardNowAction | null;
}

export const cardNowActionLabels: Record<CardNowAction["kind"], string> = {
  open_review: "Open review",
  open_job: "Open job",
  watch_job: "Watch job",
  run_again: "Run this stage again",
};

const closedCardReturn =
  "It reopens in the landing stage when its Linear issue matches the board's intake again.";

const newCardNow = (
  tone: CardNowTone,
  title: string,
  rest: Partial<Pick<CardNow, "detail" | "since" | "action">> = {},
): CardNow => ({ tone, title, detail: null, since: null, action: null, ...rest });

export function cardNow(
  card: Pick<BoardCard, "state" | "stop" | "closedAt">,
  job: BoardCardJob | null,
  stage: Pick<BoardStage, "name" | "steps"> | undefined,
): CardNow {
  if (card.state === "closed")
    return newCardNow("closed", "Closed", { detail: closedCardReturn, since: card.closedAt });
  if (card.stop)
    return newCardNow("stopped", cardStopLabels[card.stop.reason], {
      detail: card.stop.detail,
      since: card.stop.at,
      action: canRunStageAgain({ ...card, job }, stage) ? { kind: "run_again" } : null,
    });
  const state = boardJobState(job);
  if (!job || state === null || state === "done" || state === "failed" || state === "cancelled")
    return newCardNow("idle", stage ? `Waiting in ${stage.name}` : "Waiting");
  if (state === "needs_you")
    return newCardNow("attention", boardJobStateLabels.needs_you, {
      detail: cardAction({ stop: null, job }),
      action: {
        kind: job.status === "awaiting_review" ? "open_review" : "open_job",
        jobId: job.jobId,
      },
    });
  if (state === "running")
    return newCardNow("active", stage ? `Running in ${stage.name}` : boardJobStateLabels.running, {
      action: { kind: "watch_job", jobId: job.jobId },
    });
  return newCardNow("waiting", boardJobStateLabels[state]);
}

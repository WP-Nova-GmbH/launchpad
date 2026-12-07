import {
  boardRequestError,
  moveBoardCard,
  moveCancellation,
  moveCancellationLabels,
  runBoardStageAgain,
  type BoardChange,
  type PolledStore,
} from "@t3tools/client-runtime/relay/board";
import type { BoardCardSummary, BoardSnapshot, BoardStage } from "@t3tools/contracts/boards";
import type { RelayRepositoryId } from "@t3tools/contracts/relay";
import { useState } from "react";
import { AccessibilityInfo, Alert } from "react-native";
import type { BoardCall } from "./boardRelay";

export interface CardNotice {
  readonly tone: "warning" | "error";
  readonly title: string;
  readonly message: string;
}

const STALE_CARD_NOTICE =
  "It changed while you were looking at it and now shows the latest version.";

interface ChangeOutcomes {
  readonly failure: string;
  readonly success: string;
}

const cardName = (card: BoardCardSummary) =>
  card.issue.identifier || card.issue.title || "the card";

async function settleChange(outcomes: ChangeOutcomes, change: () => Promise<BoardChange>) {
  try {
    const outcome = await change();
    if (outcome.kind === "changed") return { notice: null, announcement: outcomes.success };
    const notice: CardNotice = {
      tone: "warning",
      title: "This card changed",
      message: STALE_CARD_NOTICE,
    };
    return { notice, announcement: `${notice.title}. ${notice.message}` };
  } catch (cause) {
    const notice: CardNotice = {
      tone: "error",
      title: outcomes.failure,
      message: boardRequestError(cause, "Check your connection and try again."),
    };
    return { notice, announcement: `${notice.title}. ${notice.message}` };
  }
}

export function useCardActions(
  call: BoardCall | null,
  store: PolledStore<BoardSnapshot> | null,
  repositoryId: RelayRepositoryId,
  reloadCard: () => Promise<void> | undefined,
) {
  const [pending, setPending] = useState(false);
  const [notice, setNotice] = useState<CardNotice | null>(null);
  const settle = async (
    board: PolledStore<BoardSnapshot>,
    outcomes: ChangeOutcomes,
    change: () => Promise<BoardChange>,
  ) => {
    setPending(true);
    setNotice(null);
    const settled = await settleChange(outcomes, change);
    setNotice(settled.notice);
    await Promise.all([board.refresh(), reloadCard()]);
    setPending(false);
    AccessibilityInfo.announceForAccessibility(settled.announcement);
  };
  const send = (card: BoardCardSummary, stage: BoardStage, cancelRunningJob: boolean) => {
    if (!call || !store) return;
    const outcomes = {
      failure: "Could not move the card",
      success: `Moved ${cardName(card)} to ${stage.name}.`,
    };
    void settle(store, outcomes, () =>
      moveBoardCard(
        store,
        (payload) =>
          call((client, clerkToken) =>
            client.moveBoardCard({ clerkToken, repositoryId, cardId: card.cardId, payload }),
          ),
        { card, stageId: stage.stageId, cancelRunningJob },
      ),
    );
  };
  const requestMove = (card: BoardCardSummary, stage: BoardStage) => {
    if (pending || card.stageId === stage.stageId) return;
    const cancels = moveCancellation(card);
    if (!cancels) return send(card, stage, false);
    Alert.alert(
      `Move ${cardName(card)} to ${stage.name}?`,
      `Moving this card cancels ${moveCancellationLabels[cancels]}. The card's history keeps what has been done so far.`,
      [
        { text: "Keep it here", style: "cancel" },
        {
          text: "Cancel and move",
          style: "destructive",
          onPress: () => send(card, stage, true),
        },
      ],
    );
  };
  const runAgain = (card: BoardCardSummary) => {
    if (pending || !call || !store) return;
    const outcomes = {
      failure: "Could not run the stage again",
      success: "This stage is running again.",
    };
    void settle(store, outcomes, () =>
      runBoardStageAgain(
        store,
        (payload) =>
          call((client, clerkToken) =>
            client.runBoardStageAgain({ clerkToken, repositoryId, cardId: card.cardId, payload }),
          ),
        card,
      ),
    );
  };
  return { pending, notice, dismissNotice: () => setNotice(null), requestMove, runAgain };
}

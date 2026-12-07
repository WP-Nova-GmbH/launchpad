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
import { Alert } from "react-native";
import type { BoardCall } from "./boardRelay";

export interface CardNotice {
  readonly tone: "warning" | "error";
  readonly title: string;
  readonly message: string;
}

export function useCardActions(
  call: BoardCall | null,
  store: PolledStore<BoardSnapshot> | null,
  repositoryId: RelayRepositoryId,
  onSettled: () => void,
) {
  const [pending, setPending] = useState(false);
  const [notice, setNotice] = useState<CardNotice | null>(null);
  const settle = async (failure: string, change: () => Promise<BoardChange>) => {
    setPending(true);
    setNotice(null);
    try {
      const outcome = await change();
      if (outcome.kind === "stale")
        setNotice({
          tone: "warning",
          title: "This card changed",
          message: "It changed while you were looking at it and now shows the latest version.",
        });
    } catch (cause) {
      setNotice({
        tone: "error",
        title: failure,
        message: boardRequestError(cause, "Check your connection and try again."),
      });
    } finally {
      setPending(false);
      onSettled();
    }
  };
  const send = (card: BoardCardSummary, stageId: string, cancelRunningJob: boolean) => {
    if (!call || !store) return;
    void settle("Could not move the card", () =>
      moveBoardCard(
        store,
        (payload) =>
          call((client, clerkToken) =>
            client.moveBoardCard({ clerkToken, repositoryId, cardId: card.cardId, payload }),
          ),
        { card, stageId, cancelRunningJob },
      ),
    );
  };
  const requestMove = (card: BoardCardSummary, stage: BoardStage) => {
    if (pending || card.stageId === stage.stageId) return;
    const cancels = moveCancellation(card);
    if (!cancels) return send(card, stage.stageId, false);
    Alert.alert(
      `Move ${card.issue.identifier} to ${stage.name}?`,
      `Moving this card cancels ${moveCancellationLabels[cancels]}. The card's history keeps what has been done so far.`,
      [
        { text: "Keep it here", style: "cancel" },
        {
          text: "Cancel and move",
          style: "destructive",
          onPress: () => send(card, stage.stageId, true),
        },
      ],
    );
  };
  const runAgain = (card: BoardCardSummary) => {
    if (pending || !call || !store) return;
    void settle("Could not run the stage again", () =>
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

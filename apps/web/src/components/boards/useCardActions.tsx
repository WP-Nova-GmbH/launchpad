import {
  boardRequestError,
  moveBoardCard,
  moveCancellation,
  moveCancellationLabels,
  runBoardStageAgain,
  type BoardChange,
  type MoveCancellation,
  type PolledStore,
} from "@t3tools/client-runtime/relay/board";
import type { WorkflowScope } from "@t3tools/client-runtime/relay/workflow-session";
import type {
  BoardCard,
  BoardCardSummary,
  BoardSnapshot,
  BoardStage,
} from "@t3tools/contracts/boards";
import { useState } from "react";
import {
  AlertDialog,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "../ui/alert-dialog";
import { Button } from "../ui/button";
import { toastManager } from "../ui/toast";
import type { BoardCall } from "./boardHooks";

type PendingMove = {
  readonly card: BoardCardSummary;
  readonly stage: BoardStage;
  readonly cancels: MoveCancellation;
  readonly settle: (moved: boolean | Promise<boolean>) => void;
};

async function reportCardChange(failure: string, change: () => Promise<BoardChange>) {
  try {
    const outcome = await change();
    if (outcome.kind === "stale")
      toastManager.add({
        type: "warning",
        title: "This card changed",
        description: outcome.message,
      });
    return outcome.kind;
  } catch (cause) {
    toastManager.add({
      type: "error",
      title: failure,
      description: boardRequestError(cause, "Check your connection and try again."),
    });
    return "failed" as const;
  }
}

export function useCardActions({
  scope,
  call,
  store,
  onChanged,
}: {
  scope: WorkflowScope;
  call: BoardCall;
  store: PolledStore<BoardSnapshot>;
  onChanged?: () => void;
}) {
  const [confirm, setConfirm] = useState<PendingMove | null>(null);
  const [confirming, setConfirming] = useState(false);
  const [pendingCardIds, setPendingCardIds] = useState<ReadonlySet<string>>(new Set());
  const { repositoryId } = scope;
  const settle = async (cardId: string, failure: string, change: () => Promise<BoardChange>) => {
    setPendingCardIds((ids) => new Set(ids).add(cardId));
    const outcome = await reportCardChange(failure, change);
    setPendingCardIds((ids) => new Set([...ids].filter((id) => id !== cardId)));
    if (outcome !== "failed") onChanged?.();
    return outcome === "changed";
  };
  const send = (card: BoardCardSummary, stageId: string, cancelRunningJob: boolean) =>
    settle(card.cardId, "Could not move the card", () =>
      moveBoardCard(
        store,
        (payload) =>
          call((client, token) =>
            client.moveBoardCard({ clerkToken: token, repositoryId, cardId: card.cardId, payload }),
          ),
        { card, stageId, cancelRunningJob },
      ),
    );
  const requestMove = (card: BoardCardSummary, stage: BoardStage) => {
    if (pendingCardIds.has(card.cardId) || card.stageId === stage.stageId)
      return Promise.resolve(false);
    const cancels = moveCancellation(card);
    if (!cancels) return send(card, stage.stageId, false);
    return new Promise<boolean>((settle) => {
      setConfirm({ card, stage, cancels, settle });
      setConfirming(true);
    });
  };
  const runAgain = (card: Pick<BoardCard, "cardId" | "revision">) => {
    if (pendingCardIds.has(card.cardId)) return;
    void settle(card.cardId, "Could not run the stage again", () =>
      runBoardStageAgain(
        store,
        (payload) =>
          call((client, token) =>
            client.runBoardStageAgain({
              clerkToken: token,
              repositoryId,
              cardId: card.cardId,
              payload,
            }),
          ),
        card,
      ),
    );
  };
  const dialog = (
    <MoveConfirmDialog
      move={confirm}
      open={confirming}
      onKeep={() => {
        setConfirming(false);
        confirm?.settle(false);
      }}
      onConfirm={(move) => {
        setConfirming(false);
        move.settle(send(move.card, move.stage.stageId, true));
      }}
    />
  );
  return { requestMove, runAgain, pendingCardIds, dialog };
}

function MoveConfirmDialog({
  move,
  open,
  onKeep,
  onConfirm,
}: {
  move: PendingMove | null;
  open: boolean;
  onKeep: () => void;
  onConfirm: (move: PendingMove) => void;
}) {
  return (
    <AlertDialog
      open={open && move !== null}
      onOpenChange={(open) => {
        if (!open) onKeep();
      }}
    >
      <AlertDialogPopup>
        <AlertDialogHeader>
          <AlertDialogTitle>
            Move {move?.card.issue.identifier} to {move?.stage.name}?
          </AlertDialogTitle>
          <AlertDialogDescription>
            Moving this card cancels {move ? moveCancellationLabels[move.cancels] : ""}. The card's
            history keeps what has been done so far.
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <Button variant="outline" onClick={onKeep}>
            Keep it here
          </Button>
          <Button
            variant="destructive"
            onClick={() => {
              if (open && move) onConfirm(move);
            }}
          >
            Cancel and move
          </Button>
        </AlertDialogFooter>
      </AlertDialogPopup>
    </AlertDialog>
  );
}

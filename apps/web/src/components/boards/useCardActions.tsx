import {
  boardRequestError,
  moveBoardCard,
  moveCancellation,
  moveCancellationLabels,
  resetBoardCard,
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
import { CardResetDialog, firstStageName, type PendingReset } from "./CardResetDialog";

type PendingMove = {
  readonly card: BoardCardSummary;
  readonly stage: BoardStage;
  readonly cancels: MoveCancellation;
};

type CardActionsInput = {
  scope: WorkflowScope;
  call: BoardCall;
  store: PolledStore<BoardSnapshot>;
  onChanged?: () => void;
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

function useConfirmation<A>() {
  const [asked, setAsked] = useState<{
    readonly value: A;
    readonly settle: (done: boolean | Promise<boolean>) => void;
  } | null>(null);
  const [open, setOpen] = useState(false);
  return {
    value: asked?.value ?? null,
    open: open && asked !== null,
    ask: (value: A) =>
      new Promise<boolean>((settle) => {
        setAsked({ value, settle });
        setOpen(true);
      }),
    keep: () => {
      setOpen(false);
      asked?.settle(false);
    },
    confirm: (act: (value: A) => Promise<boolean>) => {
      if (!open || !asked) return;
      setOpen(false);
      asked.settle(act(asked.value));
    },
  };
}

function useCardChanges({ scope, call, store, onChanged }: CardActionsInput) {
  const [pendingCardIds, setPendingCardIds] = useState<ReadonlySet<string>>(new Set());
  const { repositoryId } = scope;
  const settle = async (cardId: string, failure: string, change: () => Promise<BoardChange>) => {
    setPendingCardIds((ids) => new Set(ids).add(cardId));
    const outcome = await reportCardChange(failure, change);
    setPendingCardIds((ids) => new Set([...ids].filter((id) => id !== cardId)));
    if (outcome !== "failed") onChanged?.();
    return outcome === "changed";
  };
  return {
    pendingCardIds,
    move: (card: BoardCardSummary, stageId: string, cancelRunningJob: boolean) =>
      settle(card.cardId, "Could not move the card", () =>
        moveBoardCard(
          store,
          (payload) =>
            call((client, token) =>
              client.moveBoardCard({
                clerkToken: token,
                repositoryId,
                cardId: card.cardId,
                payload,
              }),
            ),
          { card, stageId, cancelRunningJob },
        ),
      ),
    runAgain: (card: Pick<BoardCard, "cardId" | "revision">) =>
      settle(card.cardId, "Could not run the stage again", () =>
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
      ),
    reset: (card: BoardCardSummary) =>
      settle(card.cardId, "Could not reset the card", () =>
        resetBoardCard(
          store,
          (payload) =>
            call((client, token) =>
              client.resetBoardCard({
                clerkToken: token,
                repositoryId,
                cardId: card.cardId,
                payload,
              }),
            ),
          card,
        ),
      ),
  };
}

export function useCardActions(input: CardActionsInput) {
  const changes = useCardChanges(input);
  const moves = useConfirmation<PendingMove>();
  const resets = useConfirmation<PendingReset>();
  const { pendingCardIds } = changes;
  const requestMove = (card: BoardCardSummary, stage: BoardStage) => {
    if (pendingCardIds.has(card.cardId) || card.stageId === stage.stageId)
      return Promise.resolve(false);
    const cancels = moveCancellation(card);
    return cancels ? moves.ask({ card, stage, cancels }) : changes.move(card, stage.stageId, false);
  };
  const runAgain = (card: Pick<BoardCard, "cardId" | "revision">) => {
    if (!pendingCardIds.has(card.cardId)) void changes.runAgain(card);
  };
  const requestReset = (card: BoardCardSummary) => {
    if (pendingCardIds.has(card.cardId)) return Promise.resolve(false);
    return resets.ask({ card, firstStage: firstStageName(input.store.getSnapshot().value) });
  };
  const dialog = (
    <>
      <MoveConfirmDialog
        move={moves.value}
        open={moves.open}
        onKeep={moves.keep}
        onConfirm={() => moves.confirm((move) => changes.move(move.card, move.stage.stageId, true))}
      />
      <CardResetDialog
        reset={resets.value}
        open={resets.open}
        onKeep={resets.keep}
        onConfirm={() => resets.confirm(({ card }) => changes.reset(card))}
      />
    </>
  );
  return { requestMove, runAgain, requestReset, pendingCardIds, dialog };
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
  onConfirm: () => void;
}) {
  return (
    <AlertDialog
      open={open}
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
          <Button variant="destructive" onClick={onConfirm}>
            Cancel and move
          </Button>
        </AlertDialogFooter>
      </AlertDialogPopup>
    </AlertDialog>
  );
}

import { moveCancellationLabels, type MoveCancellation } from "@t3tools/client-runtime/relay/board";
import type { BoardCardSummary, BoardSnapshot } from "@t3tools/contracts/boards";
import {
  AlertDialog,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "../ui/alert-dialog";
import { Button } from "../ui/button";

export type PendingReset = {
  readonly card: BoardCardSummary;
  readonly firstStage: string;
  readonly cancels: MoveCancellation | null;
};

export function firstStageName(snapshot: BoardSnapshot | null) {
  const board = snapshot?.board;
  const landing = board?.stages.find(({ stageId }) => stageId === board.landingStageId);
  return landing?.name ?? "the first stage";
}

export function CardResetDialog({
  reset,
  open,
  onKeep,
  onConfirm,
}: {
  reset: PendingReset | null;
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
          <AlertDialogTitle>Reset {reset?.card.issue.identifier}?</AlertDialogTitle>
          <AlertDialogDescription>
            {reset?.cancels ? `Resetting cancels ${moveCancellationLabels[reset.cancels]}. ` : null}
            The card's VM and unpushed work are deleted, and notes from before the reset no longer
            reach its agents. It starts again in {reset?.firstStage}. Its history, branch and pull
            request stay.
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <Button variant="outline" onClick={onKeep}>
            Don't reset
          </Button>
          <Button variant="destructive" onClick={onConfirm}>
            Reset card
          </Button>
        </AlertDialogFooter>
      </AlertDialogPopup>
    </AlertDialog>
  );
}

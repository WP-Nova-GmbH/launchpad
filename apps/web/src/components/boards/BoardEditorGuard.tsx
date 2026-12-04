import {
  boardDraftOf,
  boardEditorAtom,
  boardEditorDirty,
  boardEditorKey,
  intakeEditorDirty,
  updateBoardEditors,
  updateBoardIntakeEditors,
} from "@t3tools/client-runtime/relay/board";
import type { WorkflowScope } from "@t3tools/client-runtime/relay/workflow-session";
import { useBlocker } from "@tanstack/react-router";
import { useRef } from "react";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import {
  AlertDialog,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "../ui/alert-dialog";
import { Button } from "../ui/button";

const unsavedBoardChanges = (scope: WorkflowScope) => {
  const state = appAtomRegistry.get(boardEditorAtom);
  if (state.accountId !== scope.accountId) return false;
  const key = boardEditorKey(scope);
  return boardEditorDirty(state.editors[key]) || intakeEditorDirty(state.intake[key]);
};

export function BoardEditorGuard({ scope }: { scope: WorkflowScope }) {
  const stayButton = useRef<HTMLButtonElement>(null);
  const blocker = useBlocker({
    withResolver: true,
    enableBeforeUnload: false,
    shouldBlockFn: ({ current, next }) => {
      const staying =
        current.pathname === next.pathname &&
        "view" in next.search &&
        next.search.view === "settings";
      const leaving = !staying;
      return leaving && unsavedBoardChanges(scope);
    },
  });
  const leave = () => {
    if (blocker.status !== "blocked") return;
    const key = boardEditorKey(scope);
    updateBoardEditors(appAtomRegistry, scope.accountId, (editors) => {
      const editor = editors[key];
      if (!editor || editor.saving) return editors;
      return {
        ...editors,
        [key]: { ...editor, draft: boardDraftOf(editor.baseline), error: null, latest: null },
      };
    });
    updateBoardIntakeEditors(appAtomRegistry, scope.accountId, (editors) => {
      const { [key]: editor, ...others } = editors;
      return !editor || editor.saving ? editors : others;
    });
    blocker.proceed();
  };
  return (
    <AlertDialog
      open={blocker.status === "blocked"}
      onOpenChange={(open) => {
        if (!open && blocker.status === "blocked") blocker.reset();
      }}
    >
      <AlertDialogPopup initialFocus={stayButton}>
        <AlertDialogHeader>
          <AlertDialogTitle>Discard unsaved board changes?</AlertDialogTitle>
          <AlertDialogDescription>
            Your changes to this board's stages or intake have not been saved. Leaving discards
            them.
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <Button
            ref={stayButton}
            variant="outline"
            onClick={() => {
              if (blocker.status === "blocked") blocker.reset();
            }}
          >
            Keep editing
          </Button>
          <Button variant="destructive" onClick={leave}>
            Discard and leave
          </Button>
        </AlertDialogFooter>
      </AlertDialogPopup>
    </AlertDialog>
  );
}

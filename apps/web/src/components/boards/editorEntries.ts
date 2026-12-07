import { useAtomValue } from "@effect/atom-react";
import {
  boardEditorAtom,
  boardEditorKey,
  openBoardEditor,
  updateBoardEditors,
  updateBoardIntakeEditors,
  type BoardEditor as BoardEditorEntry,
  type BoardIntakeEditor,
} from "@t3tools/client-runtime/relay/board";
import type { WorkflowScope } from "@t3tools/client-runtime/relay/workflow-session";
import type { Board } from "@t3tools/contracts/boards";
import { useEffect } from "react";
import { appAtomRegistry } from "../../rpc/atomRegistry";

export function useBoardEditorEntry(scope: WorkflowScope, board: Board | null) {
  const key = boardEditorKey(scope);
  const state = useAtomValue(boardEditorAtom);
  useEffect(() => {
    if (!board) return;
    updateBoardEditors(appAtomRegistry, scope.accountId, (editors) => {
      const next = openBoardEditor(editors[key], board);
      return next === editors[key] ? editors : { ...editors, [key]: next };
    });
  }, [board, key, scope.accountId]);
  const entry = state.accountId === scope.accountId ? state.editors[key] : undefined;
  const change = (update: (entry: BoardEditorEntry) => BoardEditorEntry) =>
    updateBoardEditors(appAtomRegistry, scope.accountId, (editors) => {
      const current = editors[key];
      return current ? { ...editors, [key]: update(current) } : editors;
    });
  return { entry, change };
}

export function useIntakeEditorEntry(scope: WorkflowScope) {
  const key = boardEditorKey(scope);
  const state = useAtomValue(boardEditorAtom);
  const editor = state.accountId === scope.accountId ? state.intake[key] : undefined;
  const change = (update: (editor: BoardIntakeEditor) => BoardIntakeEditor) =>
    updateBoardIntakeEditors(appAtomRegistry, scope.accountId, (editors) => {
      const current = editors[key];
      return current ? { ...editors, [key]: update(current) } : editors;
    });
  return { editor, change };
}

export type IntakeEditorChange = ReturnType<typeof useIntakeEditorEntry>["change"];

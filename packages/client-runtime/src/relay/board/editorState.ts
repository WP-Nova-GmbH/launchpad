import type { Board } from "@t3tools/contracts/boards";
import { Atom, type AtomRegistry } from "effect/unstable/reactivity";
import { boardDraftOf, sameBoardDraft, type BoardDraft } from "./draft.ts";

export interface BoardEditor {
  readonly baseline: Board;
  readonly draft: BoardDraft;
  readonly saving: boolean;
  readonly error: string | null;
  readonly latest: Board | null;
}

export interface BoardEditorState {
  readonly accountId: string | null;
  readonly editors: Readonly<Record<string, BoardEditor>>;
}

export const boardEditorAtom = Atom.make<BoardEditorState>({ accountId: null, editors: {} }).pipe(
  Atom.keepAlive,
);

export const boardEditorKey = (scope: {
  readonly organizationId: string;
  readonly repositoryId: string;
}) => `${scope.organizationId}/${scope.repositoryId}`;

export const boardEditorDirty = (editor: BoardEditor | undefined) =>
  !!editor && (editor.saving || !sameBoardDraft(boardDraftOf(editor.baseline), editor.draft));

export const hasUnsavedBoardWork = (state: BoardEditorState) =>
  Object.values(state.editors).some(boardEditorDirty);

export function openBoardEditor(editor: BoardEditor | undefined, board: Board): BoardEditor {
  if (editor && boardEditorDirty(editor)) return editor;
  if (editor?.baseline.revision === board.revision) return editor;
  return { baseline: board, draft: boardDraftOf(board), saving: false, error: null, latest: null };
}

export function settleBoardSave(
  editor: BoardEditor,
  outcome:
    | { readonly kind: "saved"; readonly board: Board }
    | { readonly kind: "stale"; readonly latest: Board | null; readonly error: string }
    | { readonly kind: "refused"; readonly error: string },
): BoardEditor {
  if (outcome.kind === "saved")
    return {
      baseline: outcome.board,
      draft: boardDraftOf(outcome.board),
      saving: false,
      error: null,
      latest: null,
    };
  if (outcome.kind === "stale")
    return { ...editor, saving: false, error: outcome.error, latest: outcome.latest };
  return { ...editor, saving: false, error: outcome.error };
}

export function reloadBoardEditor(editor: BoardEditor, keepEdits: boolean): BoardEditor {
  const latest = editor.latest;
  if (!latest) return editor;
  return {
    baseline: latest,
    draft: keepEdits ? editor.draft : boardDraftOf(latest),
    saving: false,
    error: null,
    latest: null,
  };
}

export function updateBoardEditors(
  registry: AtomRegistry.AtomRegistry,
  accountId: string,
  update: (editors: BoardEditorState["editors"]) => BoardEditorState["editors"],
) {
  const state = registry.get(boardEditorAtom);
  const editors = state.accountId === accountId ? state.editors : {};
  registry.set(boardEditorAtom, { accountId, editors: update(editors) });
}

export function setBoardEditorAccount(
  registry: AtomRegistry.AtomRegistry,
  accountId: string | null,
) {
  if (registry.get(boardEditorAtom).accountId === accountId) return;
  registry.set(boardEditorAtom, { accountId, editors: {} });
}

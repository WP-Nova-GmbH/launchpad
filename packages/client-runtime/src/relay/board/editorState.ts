import type { Board } from "@t3tools/contracts/boards";
import { Atom, type AtomRegistry } from "effect/unstable/reactivity";
import { boardDraftOf, sameBoardDraft, type BoardDraft } from "./draft.ts";
import { intakeEditorDirty, type BoardIntakeEditor } from "./intakeDraft.ts";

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
  readonly intake: Readonly<Record<string, BoardIntakeEditor>>;
}

const signedOut: BoardEditorState = { accountId: null, editors: {}, intake: {} };

export const boardEditorAtom = Atom.make<BoardEditorState>(signedOut).pipe(Atom.keepAlive);

export const boardEditorKey = (scope: {
  readonly organizationId: string;
  readonly repositoryId: string;
}) => `${scope.organizationId}/${scope.repositoryId}`;

export const changedBoard = (editor: BoardEditor | undefined): editor is BoardEditor =>
  !!editor && !sameBoardDraft(boardDraftOf(editor.baseline), editor.draft);

export const boardEditorDirty = (editor: BoardEditor | undefined): boolean =>
  !!editor && (editor.saving || changedBoard(editor));

export const hasUnsavedBoardWork = (state: BoardEditorState) =>
  Object.values(state.editors).some(boardEditorDirty) ||
  Object.values(state.intake).some(intakeEditorDirty);

const keepsDefinition = (editor: BoardEditor, board: Board) =>
  board.revision > editor.baseline.revision &&
  sameBoardDraft(boardDraftOf(editor.baseline), boardDraftOf(board));

const moveBaseline = (editor: BoardEditor, board: Board): BoardEditor =>
  editor.latest && board.revision >= editor.latest.revision
    ? { ...editor, baseline: board, latest: null, error: null }
    : { ...editor, baseline: board };

export function openBoardEditor(editor: BoardEditor | undefined, board: Board): BoardEditor {
  if (editor && keepsDefinition(editor, board)) return moveBaseline(editor, board);
  if (editor && boardEditorDirty(editor)) return editor;
  if (editor?.baseline.revision === board.revision) return editor;
  return { baseline: board, draft: boardDraftOf(board), saving: false, error: null, latest: null };
}

export type BoardSaveOutcome =
  | { readonly kind: "saved"; readonly board: Board }
  | { readonly kind: "stale"; readonly latest: Board | null; readonly error: string }
  | { readonly kind: "refused"; readonly error: string };

export function settleBoardSave(editor: BoardEditor, outcome: BoardSaveOutcome): BoardEditor {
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

export function discardBoardDraft(editor: BoardEditor, board: Board) {
  const newest = [board, editor.latest].reduce<Board>(
    (left, right) => (right && right.revision > left.revision ? right : left),
    editor.baseline,
  );
  return openBoardEditor(undefined, newest);
}

function accountEditors(registry: AtomRegistry.AtomRegistry, accountId: string) {
  const state = registry.get(boardEditorAtom);
  return state.accountId === accountId ? state : { ...signedOut, accountId };
}

export function updateBoardEditors(
  registry: AtomRegistry.AtomRegistry,
  accountId: string,
  update: (editors: BoardEditorState["editors"]) => BoardEditorState["editors"],
) {
  const state = accountEditors(registry, accountId);
  registry.set(boardEditorAtom, { ...state, editors: update(state.editors) });
}

export function updateBoardIntakeEditors(
  registry: AtomRegistry.AtomRegistry,
  accountId: string,
  update: (intake: BoardEditorState["intake"]) => BoardEditorState["intake"],
) {
  const state = accountEditors(registry, accountId);
  registry.set(boardEditorAtom, { ...state, intake: update(state.intake) });
}

export function setBoardEditorAccount(
  registry: AtomRegistry.AtomRegistry,
  accountId: string | null,
) {
  if (registry.get(boardEditorAtom).accountId === accountId) return;
  registry.set(boardEditorAtom, { ...signedOut, accountId });
}

import type { Board, BoardIntakeSettings } from "@t3tools/contracts/boards";

export type IntakeForm = Omit<BoardIntakeSettings, "grantId" | "teamId" | "stateId"> & {
  readonly grantId: string;
  readonly teamId: string;
  readonly stateId: string;
};

export interface BoardIntakeEditor {
  readonly baseline: IntakeForm;
  readonly draft: IntakeForm;
  readonly saving: boolean;
  readonly error: string | null;
  readonly savedRevision: number | null;
}

export const intakeFormOf = (board: Board, grantId: string): IntakeForm =>
  board.intake
    ? {
        enabled: board.intake.enabled,
        grantId: board.intake.grantId,
        teamId: board.intake.teamId,
        stateId: board.intake.stateId,
        labelIds: board.intake.labelIds,
        inProgressStateId: board.intake.inProgressStateId,
      }
    : { enabled: false, grantId, teamId: "", stateId: "", labelIds: [], inProgressStateId: null };

export const completeIntakeForm = (form: IntakeForm): BoardIntakeSettings | null =>
  form.grantId && form.teamId && form.stateId ? form : null;

export function intakeFormProblem(
  form: IntakeForm,
  grantAvailable: boolean,
): { readonly message: string; readonly field: keyof IntakeForm } | null {
  if (!form.grantId || (form.enabled && !grantAvailable))
    return { message: "Choose a Linear workspace.", field: "grantId" };
  if (!form.teamId) return { message: "Choose a team.", field: "teamId" };
  if (!form.stateId) return { message: "Choose an intake status.", field: "stateId" };
  if (form.inProgressStateId === form.stateId)
    return {
      message: "Choose an In Progress status other than the intake status.",
      field: "inProgressStateId",
    };
  return null;
}

export const sameIntakeForm = (left: IntakeForm, right: IntakeForm) =>
  left.enabled === right.enabled &&
  left.grantId === right.grantId &&
  left.teamId === right.teamId &&
  left.stateId === right.stateId &&
  left.inProgressStateId === right.inProgressStateId &&
  left.labelIds.length === right.labelIds.length &&
  left.labelIds.every((labelId, index) => right.labelIds[index] === labelId);

export const intakeEditorDirty = (editor: BoardIntakeEditor | undefined) =>
  !!editor && (editor.saving || !sameIntakeForm(editor.baseline, editor.draft));

export function openIntakeEditor(
  editor: BoardIntakeEditor | undefined,
  saved: IntakeForm,
): BoardIntakeEditor {
  if (editor && intakeEditorDirty(editor)) return editor;
  if (editor && sameIntakeForm(editor.baseline, saved)) return editor;
  return {
    baseline: saved,
    draft: saved,
    saving: false,
    error: editor?.error ?? null,
    savedRevision: editor?.savedRevision ?? null,
  };
}

export function discardIntakeDraft(editor: BoardIntakeEditor, saved: IntakeForm) {
  return { ...openIntakeEditor(undefined, saved), savedRevision: editor.savedRevision };
}

export function settleIntakeSave(
  editor: BoardIntakeEditor,
  outcome:
    | { readonly kind: "saved"; readonly saved: IntakeForm; readonly revision: number | null }
    | { readonly kind: "refused"; readonly error: string },
): BoardIntakeEditor {
  if (outcome.kind === "refused") return { ...editor, saving: false, error: outcome.error };
  return {
    baseline: outcome.saved,
    draft: outcome.saved,
    saving: false,
    error: null,
    savedRevision: outcome.revision,
  };
}

import type { Board, BoardIntakeSettings } from "@t3tools/contracts/boards";
import { intakeStatus } from "./selectors.ts";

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

export type IntakeFormProblem = { readonly message: string; readonly field: keyof IntakeForm };

export function intakeFormProblem(
  form: IntakeForm,
  grantAvailable: boolean,
): IntakeFormProblem | null {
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

export const changedIntake = (editor: BoardIntakeEditor | undefined): editor is BoardIntakeEditor =>
  !!editor && !sameIntakeForm(editor.baseline, editor.draft);

export const intakeEditorDirty = (editor: BoardIntakeEditor | undefined): boolean =>
  !!editor && (editor.saving || changedIntake(editor));

export function intakeDraftStatus(
  saved: Board["intake"],
  editor: BoardIntakeEditor | undefined,
  grantAvailable: (grantId: string) => boolean,
) {
  if (!editor || !intakeEditorDirty(editor)) return intakeStatus(saved);
  const { draft } = editor;
  if (intakeFormProblem(draft, grantAvailable(draft.grantId))) return intakeStatus(saved);
  const needsGrant = saved?.grantId === draft.grantId && saved.needsGrant;
  return intakeStatus({ enabled: draft.enabled, needsGrant });
}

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
  };
}

export const discardIntakeDraft = (editor: BoardIntakeEditor, board: Board) =>
  openIntakeEditor(undefined, intakeFormOf(board, editor.baseline.grantId));

export type IntakeSaveOutcome =
  | { readonly kind: "saved"; readonly saved: IntakeForm }
  | { readonly kind: "refused"; readonly error: string };

export function settleIntakeSave(
  editor: BoardIntakeEditor,
  outcome: IntakeSaveOutcome,
): BoardIntakeEditor {
  if (outcome.kind === "refused") return { ...editor, saving: false, error: outcome.error };
  return openIntakeEditor(undefined, outcome.saved);
}

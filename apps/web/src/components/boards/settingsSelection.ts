import type { BoardDraft } from "@t3tools/client-runtime/relay/board";

const INTAKE_NODE = "intake";

export type SettingsSelection =
  | { readonly kind: "intake" }
  | { readonly kind: "stage"; readonly stageId: string | null; readonly stepId: string | null };

export type SelectSettings = (selection: SettingsSelection) => Promise<void>;

export const settingsSelectionOf = (search: {
  readonly node?: string | undefined;
  readonly step?: string | undefined;
}): SettingsSelection =>
  search.node === INTAKE_NODE
    ? { kind: "intake" }
    : { kind: "stage", stageId: search.node ?? null, stepId: search.step ?? null };

export const settingsSearch = (selection: SettingsSelection) =>
  selection.kind === "intake"
    ? { node: INTAKE_NODE }
    : {
        ...(selection.stageId ? { node: selection.stageId } : {}),
        ...(selection.stepId ? { step: selection.stepId } : {}),
      };

export function resolvedSelection(draft: BoardDraft, selection: SettingsSelection) {
  if (selection.kind === "intake") return { stage: null, stepId: null };
  const { stageId, stepId: step } = selection;
  const stage =
    draft.stages.find((entry) => entry.stageId === stageId) ??
    draft.stages.find((entry) => entry.stageId === draft.landingStageId) ??
    draft.stages[0];
  const stepId = step && stage?.steps.some((entry) => entry.id === step) ? step : null;
  return { stage: stage ?? null, stepId };
}

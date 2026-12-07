import type { BoardDraft } from "@t3tools/client-runtime/relay/board";

export const INTAKE_NODE = "intake";

export type SettingsSelection = {
  readonly node?: string | undefined;
  readonly step?: string | undefined;
};

export type SelectSettings = (selection: SettingsSelection) => Promise<void>;

export function resolvedSelection(draft: BoardDraft, { node, step }: SettingsSelection) {
  if (node === INTAKE_NODE) return { node, stageId: null, stepId: null };
  const stage =
    draft.stages.find((entry) => entry.stageId === node) ??
    draft.stages.find((entry) => entry.stageId === draft.landingStageId) ??
    draft.stages[0];
  const stepId = step && stage?.steps.some((entry) => entry.id === step) ? step : null;
  return { node: stage?.stageId ?? INTAKE_NODE, stageId: stage?.stageId ?? null, stepId };
}

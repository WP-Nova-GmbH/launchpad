import type { WorkflowSources } from "@t3tools/client-runtime/relay";
import {
  intakeDraftStatus,
  intakeEditorDirty,
  intakeFormOf,
  type IntakeForm,
} from "@t3tools/client-runtime/relay/board";
import type { WorkflowScope } from "@t3tools/client-runtime/relay/workflow-session";
import type { Board } from "@t3tools/contracts/boards";
import { useCallback } from "react";
import { useWorkflowSources } from "../../cloud/workflowSources";
import { useIntakeEditorEntry } from "./editorEntries";

export type IntakeNames = {
  readonly team: string | undefined;
  readonly state: string | undefined;
  readonly labels: ReadonlyMap<string, string>;
};

function useLinearNames(
  scope: WorkflowScope,
  {
    grantId,
    teamId,
    stateId,
    labelIds,
  }: Pick<IntakeForm, "grantId" | "teamId" | "labelIds"> & { readonly stateId: string | null },
  enabled = true,
) {
  const labelKey = labelIds.join(",");
  const read = useCallback(
    (client: WorkflowSources.Client, token: string) =>
      client.selection(token, scope.repositoryId, {
        grantId,
        teamId,
        ...(stateId ? { stateId } : {}),
        labelIds: labelKey ? labelKey.split(",") : [],
      }),
    [scope.repositoryId, grantId, teamId, stateId, labelKey],
  );
  return useWorkflowSources(scope.accountId, read, { enabled: enabled && !!(grantId && teamId) })
    .snapshot;
}

const nameOf = (item: { id: string; name: string } | null | undefined, id: string | null) =>
  item && item.id === id ? item.name : undefined;

function useIntakeNames(scope: WorkflowScope, form: IntakeForm): IntakeNames {
  const { teamId, stateId } = form;
  const chosen = useLinearNames(scope, form);
  return {
    team: nameOf(chosen?.team, teamId),
    state: nameOf(chosen?.state, stateId),
    labels: new Map(chosen?.labels.map((label) => [label.id, label.name]) ?? []),
  };
}

export function useInProgressName(scope: WorkflowScope, form: IntakeForm) {
  const { inProgressStateId } = form;
  const selection = useLinearNames(
    scope,
    { ...form, stateId: inProgressStateId, labelIds: [] },
    !!inProgressStateId,
  );
  return nameOf(selection?.state, inProgressStateId);
}

export function useBoardIntake(
  scope: WorkflowScope,
  board: Board,
  grantAvailable: (grantId: string) => boolean,
) {
  const { editor } = useIntakeEditorEntry(scope);
  const form =
    editor && intakeEditorDirty(editor)
      ? editor.draft
      : intakeFormOf(board, editor?.baseline.grantId ?? "");
  const names = useIntakeNames(scope, form);
  const match = [names.team, names.state, ...form.labelIds.map((id) => names.labels.get(id))]
    .filter(Boolean)
    .join(" · ");
  const status = intakeDraftStatus(board.intake, editor, grantAvailable);
  return { form, names, match, status } as const;
}

export type BoardIntake = ReturnType<typeof useBoardIntake>;

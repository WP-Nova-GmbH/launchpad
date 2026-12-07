import type { WorkflowSources } from "@t3tools/client-runtime/relay";
import {
  intakeEditorDirty,
  intakeFormOf,
  type IntakeForm,
} from "@t3tools/client-runtime/relay/board";
import type { WorkflowScope } from "@t3tools/client-runtime/relay/workflow-session";
import type { Board } from "@t3tools/contracts/boards";
import type { WorkflowSourceSelection } from "@t3tools/contracts/relay";
import * as Effect from "effect/Effect";
import { useCallback } from "react";
import { useWorkflowSources } from "../../cloud/workflowSources";
import { useIntakeEditorEntry } from "./editorEntries";

export type IntakeNames = {
  readonly team: string | undefined;
  readonly state: string | undefined;
  readonly labels: ReadonlyMap<string, string>;
};

function useSelection(
  scope: WorkflowScope,
  grantId: string,
  teamId: string,
  stateId: string,
  labelKey: string,
) {
  const read = useCallback(
    (client: WorkflowSources.Client, token: string) =>
      grantId && teamId
        ? client.selection(token, scope.repositoryId, {
            grantId,
            teamId,
            ...(stateId ? { stateId } : {}),
            labelIds: labelKey ? labelKey.split(",") : [],
          })
        : Effect.succeed<WorkflowSourceSelection | null>(null),
    [scope.repositoryId, grantId, teamId, stateId, labelKey],
  );
  return useWorkflowSources(scope.accountId, read).snapshot;
}

const nameOf = (item: { id: string; name: string } | null | undefined, id: string | null) =>
  item && item.id === id ? item.name : undefined;

function useIntakeNames(scope: WorkflowScope, form: IntakeForm): IntakeNames {
  const { grantId, teamId, stateId } = form;
  const chosen = useSelection(scope, grantId, teamId, stateId, form.labelIds.join(","));
  return {
    team: nameOf(chosen?.team, teamId),
    state: nameOf(chosen?.state, stateId),
    labels: new Map(chosen?.labels.map((label) => [label.id, label.name]) ?? []),
  };
}

export function useInProgressName(scope: WorkflowScope, form: IntakeForm) {
  const { grantId, teamId, inProgressStateId } = form;
  const selection = useSelection(
    scope,
    inProgressStateId ? grantId : "",
    teamId,
    inProgressStateId ?? "",
    "",
  );
  return nameOf(selection?.state, inProgressStateId);
}

export function useBoardIntake(scope: WorkflowScope, board: Board) {
  const { editor } = useIntakeEditorEntry(scope);
  const form =
    editor && intakeEditorDirty(editor)
      ? editor.draft
      : intakeFormOf(board, editor?.baseline.grantId ?? "");
  const names = useIntakeNames(scope, form);
  const match = [names.team, names.state, ...form.labelIds.map((id) => names.labels.get(id))]
    .filter(Boolean)
    .join(" · ");
  return { form, names, match };
}

export type BoardIntake = ReturnType<typeof useBoardIntake>;

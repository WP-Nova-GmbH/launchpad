import { useAtomValue } from "@effect/atom-react";
import type { WorkflowSources } from "@t3tools/client-runtime/relay";
import {
  boardEditorAtom,
  boardEditorKey,
  intakeFormOf,
  type IntakeForm,
} from "@t3tools/client-runtime/relay/board";
import type { WorkflowScope } from "@t3tools/client-runtime/relay/workflow-session";
import type { Board } from "@t3tools/contracts/boards";
import type { WorkflowSourceSelection } from "@t3tools/contracts/relay";
import * as Effect from "effect/Effect";
import { useCallback } from "react";
import { useWorkflowSources } from "../../cloud/workflowSources";

export type IntakeNames = {
  readonly team: string | undefined;
  readonly state: string | undefined;
  readonly inProgress: string | undefined;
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
  const { grantId, teamId, stateId, inProgressStateId } = form;
  const chosen = useSelection(scope, grantId, teamId, stateId, form.labelIds.join(","));
  const inProgress = useSelection(
    scope,
    inProgressStateId ? grantId : "",
    teamId,
    inProgressStateId ?? "",
    "",
  );
  return {
    team: nameOf(chosen?.team, teamId),
    state: nameOf(chosen?.state, stateId),
    inProgress: nameOf(inProgress?.state, inProgressStateId),
    labels: new Map(chosen?.labels.map((label) => [label.id, label.name]) ?? []),
  };
}

export function useBoardIntake(scope: WorkflowScope, board: Board) {
  const state = useAtomValue(boardEditorAtom);
  const editor =
    state.accountId === scope.accountId ? state.intake[boardEditorKey(scope)] : undefined;
  const form = editor?.draft ?? intakeFormOf(board, "");
  const names = useIntakeNames(scope, form);
  const match = [names.team, names.state, ...form.labelIds.map((id) => names.labels.get(id))]
    .filter(Boolean)
    .join(" · ");
  return { form, names, match };
}

export type BoardIntake = ReturnType<typeof useBoardIntake>;

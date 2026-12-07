import type { WorkflowSources } from "@t3tools/client-runtime/relay";
import {
  intakeFormOf,
  setLandingStage,
  stageDisplayName,
  type BoardDraft,
  type IntakeForm,
} from "@t3tools/client-runtime/relay/board";
import type { WorkflowScope } from "@t3tools/client-runtime/relay/workflow-session";
import type { Board } from "@t3tools/contracts/boards";
import type { WorkflowRepositorySources, WorkflowSourceSelection } from "@t3tools/contracts/relay";
import * as Effect from "effect/Effect";
import { XIcon } from "lucide-react";
import { useCallback, useId, type ReactNode } from "react";
import { useWorkflowSources } from "../../cloud/workflowSources";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Label } from "../ui/label";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { MetadataPicker } from "./MetadataPicker";
import type { RegisterField } from "./useFieldFocus";

export type PickerAccess = {
  readonly scope: WorkflowScope;
  readonly grantId: string;
  readonly disabled: boolean;
  readonly checkingAccess: boolean;
  readonly refreshSource: () => Promise<void>;
  readonly onReconnectRequired: () => void;
};

export type Grants = WorkflowRepositorySources["sources"];

export const intakeField = (field: keyof IntakeForm) => `intake:${field}`;

type FieldRef = (field: keyof IntakeForm) => (node: HTMLElement | null) => void;

export function IntakePickers({
  grants,
  grantAvailable,
  pickerProps,
  form,
  names,
  registerField,
  edit,
}: {
  grants: Grants;
  grantAvailable: boolean;
  pickerProps: PickerAccess;
  form: IntakeForm;
  names: IntakeNames;
  registerField: RegisterField;
  edit: (change: Partial<IntakeForm>) => void;
}) {
  const fieldRef: FieldRef = (field) => (node) => registerField(intakeField(field), node);
  return (
    <>
      {grants.length > 1 || !grantAvailable ? (
        <WorkspaceSelect
          grants={grants}
          value={form.grantId}
          disabled={pickerProps.disabled}
          triggerRef={fieldRef("grantId")}
          onChange={(next) =>
            edit({ grantId: next, teamId: "", stateId: "", labelIds: [], inProgressStateId: null })
          }
        />
      ) : null}
      {grantAvailable ? (
        <>
          <MetadataPicker
            {...pickerProps}
            kind="teams"
            label="Team"
            value={form.teamId}
            triggerRef={fieldRef("teamId")}
            onChoose={(teamId) =>
              edit({ teamId, stateId: "", labelIds: [], inProgressStateId: null })
            }
          />
          {form.teamId ? (
            <TeamPickers
              pickerProps={pickerProps}
              form={form}
              labelNames={names.labels}
              fieldRef={fieldRef}
              edit={edit}
            />
          ) : null}
        </>
      ) : null}
    </>
  );
}

function WorkspaceSelect({
  grants,
  value,
  disabled,
  triggerRef,
  onChange,
}: {
  grants: Grants;
  value: string;
  disabled: boolean;
  triggerRef: (node: HTMLElement | null) => void;
  onChange: (grantId: string) => void;
}) {
  const id = useId();
  return (
    <div className="grid gap-1.5">
      <Label id={id}>Linear workspace</Label>
      <Select
        value={value}
        disabled={disabled}
        onValueChange={(grantId) => {
          if (typeof grantId === "string") onChange(grantId);
        }}
      >
        <SelectTrigger ref={triggerRef} aria-labelledby={id}>
          <SelectValue>
            {grants.find(({ grant }) => grant.grantId === value)?.source.workspaceName ??
              "Choose a workspace"}
          </SelectValue>
        </SelectTrigger>
        <SelectPopup>
          {grants.map(({ grant, source }) => (
            <SelectItem key={grant.grantId} value={grant.grantId}>
              {source.workspaceName}
            </SelectItem>
          ))}
        </SelectPopup>
      </Select>
    </div>
  );
}

function TeamPickers({
  pickerProps,
  form,
  labelNames,
  fieldRef,
  edit,
}: {
  pickerProps: PickerAccess;
  form: IntakeForm;
  labelNames: ReadonlyMap<string, string>;
  fieldRef: FieldRef;
  edit: (change: Partial<IntakeForm>) => void;
}) {
  return (
    <>
      <MetadataPicker
        {...pickerProps}
        teamId={form.teamId}
        kind="states"
        label="Intake status"
        value={form.stateId}
        triggerRef={fieldRef("stateId")}
        onChoose={(stateId) =>
          edit(
            stateId === form.inProgressStateId ? { stateId, inProgressStateId: null } : { stateId },
          )
        }
      />
      <IntakeLabels
        form={form}
        disabled={pickerProps.disabled}
        names={labelNames}
        picker={
          <MetadataPicker
            {...pickerProps}
            teamId={form.teamId}
            kind="labels"
            label="Add labels"
            value=""
            addedIds={form.labelIds}
            onChoose={(labelId) => edit({ labelIds: [...form.labelIds, labelId] })}
          />
        }
        onRemove={(labelId) =>
          edit({ labelIds: form.labelIds.filter((label) => label !== labelId) })
        }
      />
      <InProgressStatus pickerProps={pickerProps} form={form} fieldRef={fieldRef} edit={edit} />
    </>
  );
}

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

export function useIntakeNames(scope: WorkflowScope, form: IntakeForm): IntakeNames {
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

export function useIntakeMatch(scope: WorkflowScope, board: Board) {
  const form = intakeFormOf(board, "");
  const names = useIntakeNames(scope, form);
  return [names.team, names.state, ...form.labelIds.map((labelId) => names.labels.get(labelId))]
    .filter(Boolean)
    .join(" · ");
}

function IntakeLabels({
  form,
  disabled,
  names,
  picker,
  onRemove,
}: {
  form: IntakeForm;
  disabled: boolean;
  names: ReadonlyMap<string, string>;
  picker: ReactNode;
  onRemove: (labelId: string) => void;
}) {
  return (
    <div className="grid gap-1.5">
      <p className="text-sm font-medium">Labels</p>
      <p className="text-xs text-muted-foreground">
        {form.labelIds.length === 0
          ? "Every issue in the intake status becomes a card."
          : "Only issues with all of these labels become cards."}
      </p>
      <div className="flex flex-wrap items-center gap-1.5">
        {form.labelIds.map((labelId) => (
          <Badge key={labelId} variant="outline" size="control">
            {names.get(labelId) ?? "Label"}
            <button
              type="button"
              aria-label={`Remove ${names.get(labelId) ?? "label"}`}
              className="cursor-pointer"
              disabled={disabled}
              onClick={(event) => {
                const row = [
                  ...(event.currentTarget.closest("div")?.querySelectorAll("button") ?? []),
                ];
                row[row.indexOf(event.currentTarget) + 1]?.focus();
                onRemove(labelId);
              }}
            >
              <XIcon aria-hidden />
            </button>
          </Badge>
        ))}
        {picker}
      </div>
    </div>
  );
}

function InProgressStatus({
  pickerProps,
  form,
  fieldRef,
  edit,
}: {
  pickerProps: PickerAccess;
  form: IntakeForm;
  fieldRef: FieldRef;
  edit: (change: Partial<IntakeForm>) => void;
}) {
  return (
    <div className="grid gap-1.5">
      <MetadataPicker
        {...pickerProps}
        teamId={form.teamId}
        kind="states"
        label="In Progress status (optional)"
        placeholder="Leave the issue's status alone"
        value={form.inProgressStateId ?? ""}
        triggerRef={fieldRef("inProgressStateId")}
        excludedIds={[form.stateId]}
        onChoose={(inProgressStateId) => edit({ inProgressStateId })}
      />
      <p className="text-xs text-muted-foreground">
        When an agent first starts on a card, its issue moves to this status.
      </p>
      {form.inProgressStateId ? (
        <Button
          type="button"
          size="xs"
          variant="ghost"
          className="self-start"
          disabled={pickerProps.disabled}
          onClick={() => edit({ inProgressStateId: null })}
        >
          Don't change the issue's status
        </Button>
      ) : null}
    </div>
  );
}

export function LandsIn({
  draft,
  disabled,
  onChange,
}: {
  draft: BoardDraft;
  disabled: boolean;
  onChange: (draft: BoardDraft) => void;
}) {
  const id = useId();
  const landing = draft.stages.find((stage) => stage.stageId === draft.landingStageId);
  return (
    <div className="grid gap-1.5">
      <Label id={id}>Lands in</Label>
      <Select
        value={draft.landingStageId}
        disabled={disabled}
        onValueChange={(value) => {
          if (typeof value === "string") onChange(setLandingStage(draft, value));
        }}
      >
        <SelectTrigger aria-labelledby={id} aria-describedby={`${id}-help`}>
          <SelectValue>{landing ? stageDisplayName(landing.name) : "Choose a stage"}</SelectValue>
        </SelectTrigger>
        <SelectPopup>
          {draft.stages.map((stage) => (
            <SelectItem key={stage.stageId} value={stage.stageId}>
              {stageDisplayName(stage.name)}
            </SelectItem>
          ))}
        </SelectPopup>
      </Select>
      <p id={`${id}-help`} className="text-xs text-muted-foreground">
        New cards from Linear start here. You can also drag the intake arrow onto a stage.
      </p>
    </div>
  );
}

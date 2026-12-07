import type { WorkflowSources } from "@t3tools/client-runtime/relay";
import type { IntakeForm } from "@t3tools/client-runtime/relay/board";
import type { WorkflowScope } from "@t3tools/client-runtime/relay/workflow-session";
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

export type PickerAccess = {
  readonly scope: WorkflowScope;
  readonly grantId: string;
  readonly disabled: boolean;
  readonly checkingAccess: boolean;
  readonly refreshSource: () => Promise<void>;
  readonly onReconnectRequired: () => void;
};

export type Grants = WorkflowRepositorySources["sources"];

export function IntakePickers({
  grants,
  grantAvailable,
  pickerProps,
  form,
  edit,
}: {
  grants: Grants;
  grantAvailable: boolean;
  pickerProps: PickerAccess;
  form: IntakeForm;
  edit: (change: Partial<IntakeForm>) => void;
}) {
  return (
    <>
      {grants.length > 1 || !grantAvailable ? (
        <WorkspaceSelect
          grants={grants}
          value={form.grantId}
          disabled={pickerProps.disabled}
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
            onChoose={(teamId) =>
              edit({ teamId, stateId: "", labelIds: [], inProgressStateId: null })
            }
          />
          {form.teamId ? <TeamPickers pickerProps={pickerProps} form={form} edit={edit} /> : null}
        </>
      ) : null}
    </>
  );
}

function WorkspaceSelect({
  grants,
  value,
  disabled,
  onChange,
}: {
  grants: Grants;
  value: string;
  disabled: boolean;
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
        <SelectTrigger aria-labelledby={id}>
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
  edit,
}: {
  pickerProps: PickerAccess;
  form: IntakeForm;
  edit: (change: Partial<IntakeForm>) => void;
}) {
  const labelNames = useLabelNames(pickerProps.scope, form);
  return (
    <>
      <MetadataPicker
        {...pickerProps}
        teamId={form.teamId}
        kind="states"
        label="Intake status"
        value={form.stateId}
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
      <InProgressStatus pickerProps={pickerProps} form={form} edit={edit} />
    </>
  );
}

function useLabelNames(scope: WorkflowScope, form: IntakeForm) {
  const { grantId, teamId, labelIds } = form;
  const read = useCallback(
    (client: WorkflowSources.Client, token: string) =>
      grantId && teamId && labelIds.length > 0
        ? client.selection(token, scope.repositoryId, { grantId, teamId, labelIds })
        : Effect.succeed<WorkflowSourceSelection | null>(null),
    [scope.repositoryId, grantId, teamId, labelIds],
  );
  const { snapshot } = useWorkflowSources(scope.accountId, read);
  return new Map(snapshot?.labels.map((label) => [label.id, label.name]) ?? []);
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
              onClick={() => onRemove(labelId)}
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
  edit,
}: {
  pickerProps: PickerAccess;
  form: IntakeForm;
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

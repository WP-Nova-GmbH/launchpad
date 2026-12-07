import type { IntakeForm } from "@t3tools/client-runtime/relay/board";
import type { WorkflowScope } from "@t3tools/client-runtime/relay/workflow-session";
import type { WorkflowRepositorySources } from "@t3tools/contracts/relay";
import { XIcon } from "lucide-react";
import { useId, type ReactNode } from "react";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Label } from "../ui/label";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import type { IntakeNames } from "./intakeNames";
import { MetadataPicker } from "./MetadataPicker";
import type { FieldFocus } from "./useFieldFocus";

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

const labelField = (labelId: string) => `intake:label:${labelId}`;

const registerAs = (fields: FieldFocus, field: string) => (node: HTMLElement | null) =>
  fields.registerField(field, node);

export function IntakePickers({
  grants,
  grantAvailable,
  pickerProps,
  form,
  names,
  inProgressName,
  fields,
  edit,
}: {
  grants: Grants;
  grantAvailable: boolean;
  pickerProps: PickerAccess;
  form: IntakeForm;
  names: IntakeNames;
  inProgressName: string | undefined;
  fields: FieldFocus;
  edit: (change: Partial<IntakeForm>) => void;
}) {
  return (
    <>
      {grants.length > 1 || !grantAvailable ? (
        <WorkspaceSelect
          grants={grants}
          value={form.grantId}
          disabled={pickerProps.disabled}
          triggerRef={registerAs(fields, intakeField("grantId"))}
          onChange={(next) => {
            edit({ grantId: next, teamId: "", stateId: "", labelIds: [], inProgressStateId: null });
            fields.requestFocus(intakeField("grantId"), intakeField("teamId"));
          }}
        />
      ) : null}
      {grantAvailable ? (
        <>
          <MetadataPicker
            {...pickerProps}
            kind="teams"
            label="Team"
            value={form.teamId}
            selectedName={names.team}
            triggerRef={registerAs(fields, intakeField("teamId"))}
            onChoose={(teamId) =>
              edit({ teamId, stateId: "", labelIds: [], inProgressStateId: null })
            }
          />
          {form.teamId ? (
            <TeamPickers
              pickerProps={pickerProps}
              form={form}
              names={names}
              inProgressName={inProgressName}
              fields={fields}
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
  names,
  inProgressName,
  fields,
  edit,
}: {
  pickerProps: PickerAccess;
  form: IntakeForm;
  names: IntakeNames;
  inProgressName: string | undefined;
  fields: FieldFocus;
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
        selectedName={names.state}
        triggerRef={registerAs(fields, intakeField("stateId"))}
        onChoose={(stateId) =>
          edit(
            stateId === form.inProgressStateId ? { stateId, inProgressStateId: null } : { stateId },
          )
        }
      />
      <IntakeLabels
        form={form}
        disabled={pickerProps.disabled}
        names={names.labels}
        fields={fields}
        picker={
          <MetadataPicker
            {...pickerProps}
            teamId={form.teamId}
            kind="labels"
            label="Add labels"
            value=""
            addedIds={form.labelIds}
            triggerRef={registerAs(fields, intakeField("labelIds"))}
            onChoose={(labelId) => edit({ labelIds: [...form.labelIds, labelId] })}
          />
        }
        onRemove={(labelId) =>
          edit({ labelIds: form.labelIds.filter((label) => label !== labelId) })
        }
      />
      <InProgressStatus
        pickerProps={pickerProps}
        form={form}
        name={inProgressName}
        fields={fields}
        edit={edit}
      />
    </>
  );
}

function IntakeLabels({
  form,
  disabled,
  names,
  fields,
  picker,
  onRemove,
}: {
  form: IntakeForm;
  disabled: boolean;
  names: ReadonlyMap<string, string>;
  fields: FieldFocus;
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
              ref={registerAs(fields, labelField(labelId))}
              onClick={() => {
                const next = form.labelIds[form.labelIds.indexOf(labelId) + 1];
                onRemove(labelId);
                fields.requestFocus(...(next ? [labelField(next)] : []), intakeField("labelIds"));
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
  name,
  fields,
  edit,
}: {
  pickerProps: PickerAccess;
  form: IntakeForm;
  name: string | undefined;
  fields: FieldFocus;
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
        selectedName={name}
        triggerRef={registerAs(fields, intakeField("inProgressStateId"))}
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
          onClick={() => {
            edit({ inProgressStateId: null });
            fields.requestFocus(intakeField("inProgressStateId"));
          }}
        >
          Don't change the issue's status
        </Button>
      ) : null}
    </div>
  );
}

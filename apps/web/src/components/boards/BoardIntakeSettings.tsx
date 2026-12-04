import { boardRequestError, type PolledStore } from "@t3tools/client-runtime/relay/board";
import type { WorkflowSources } from "@t3tools/client-runtime/relay";
import type { WorkflowScope } from "@t3tools/client-runtime/relay/workflow-session";
import type {
  Board,
  BoardIntakeSettings as IntakeSettings,
  BoardSnapshot,
} from "@t3tools/contracts/boards";
import type { WorkflowRepositorySources, WorkflowSourceSelection } from "@t3tools/contracts/relay";
import { Link } from "@tanstack/react-router";
import * as Effect from "effect/Effect";
import { XIcon } from "lucide-react";
import { useCallback, useId, useState, type ReactNode } from "react";
import { useWorkflowSources } from "../../cloud/workflowSources";
import { searchableSetting } from "../settings/settingsSearch";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Label } from "../ui/label";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Spinner } from "../ui/spinner";
import { Switch } from "../ui/switch";
import { WorkflowAlert } from "../workflows/WorkflowAlert";
import { MetadataPicker } from "../workflows/WorkflowTriggerInspector";
import type { BoardCall } from "./boardHooks";

type IntakeForm = Omit<IntakeSettings, "grantId" | "teamId" | "stateId"> & {
  readonly grantId: string;
  readonly teamId: string;
  readonly stateId: string;
};

const formOf = (board: Board, grantId: string): IntakeForm =>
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

type PickerAccess = {
  readonly scope: WorkflowScope;
  readonly grantId: string;
  readonly checkingAccess: boolean;
  readonly refreshSource: () => Promise<void>;
  readonly onReconnectRequired: () => void;
};

const completeForm = (form: IntakeForm): IntakeSettings | null =>
  form.grantId && form.teamId && form.stateId ? form : null;

export function BoardIntakeSettings({
  scope,
  call,
  store,
  board,
}: {
  scope: WorkflowScope;
  call: BoardCall;
  store: PolledStore<BoardSnapshot>;
  board: Board;
}) {
  const read = useCallback(
    (client: WorkflowSources.Client, token: string) => client.repository(token, scope.repositoryId),
    [scope.repositoryId],
  );
  const sources = useWorkflowSources<WorkflowRepositorySources>(scope.accountId, read);
  const [savedRevision, setSavedRevision] = useState<number | null>(null);
  const grants =
    sources.snapshot?.sources.filter(
      ({ source, grant }) => source.organizationId === scope.organizationId && !grant.revoked,
    ) ?? [];
  if (!sources.snapshot && sources.loading) return <Spinner />;
  if (grants.length === 0) return <MissingGrant needsGrant={board.intake?.needsGrant === true} />;
  return (
    <>
      {board.intake?.needsGrant ? <MissingGrant needsGrant /> : null}
      <IntakeForm
        key={`${board.revision}-${grants.length}`}
        scope={scope}
        call={call}
        store={store}
        board={board}
        grants={grants}
        savedRevision={savedRevision}
        onSaved={setSavedRevision}
        refreshSources={sources.refresh}
      />
    </>
  );
}

function MissingGrant({ needsGrant }: { needsGrant: boolean }) {
  return (
    <WorkflowAlert
      title={
        needsGrant ? "Intake lost its Linear access" : "No Linear workspace for this repository"
      }
      variant="warning"
      actions={
        <Button
          size="sm"
          variant="outline"
          render={
            <Link to="/settings/organization" hash={searchableSetting("workflow-sources").id} />
          }
        >
          Open workflow sources
        </Button>
      }
    >
      An organization admin must grant this repository access to a Linear workspace before issues
      can become cards.
    </WorkflowAlert>
  );
}

function useIntakeForm({
  scope,
  call,
  store,
  board,
  grantId,
  savedRevision,
  onSaved,
}: {
  scope: WorkflowScope;
  call: BoardCall;
  store: PolledStore<BoardSnapshot>;
  board: Board;
  grantId: string;
  savedRevision: number | null;
  onSaved: (revision: number | null) => void;
}) {
  const [form, setForm] = useState(() => formOf(board, grantId));
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [edited, setEdited] = useState(false);
  const edit = (change: Partial<IntakeForm>) => {
    setForm((current) => ({ ...current, ...change }));
    setEdited(true);
    setError(null);
  };
  const complete = completeForm(form);
  const save = async () => {
    if (!complete || saving) return;
    setSaving(true);
    try {
      const snapshot = await call((client, token) =>
        client.saveBoardIntake({
          clerkToken: token,
          repositoryId: scope.repositoryId,
          payload: { expectedRevision: board.revision, intake: complete },
        }),
      );
      onSaved(snapshot.board?.revision ?? null);
      setEdited(false);
      store.update(() => snapshot);
    } catch (cause) {
      setError(boardRequestError(cause, "Could not save intake. Try again."));
    } finally {
      setSaving(false);
      void store.refresh();
    }
  };
  const saved = !edited && savedRevision === board.revision;
  return { form, edit, save, saving, error, saved, complete: complete !== null };
}

function IntakeForm({
  scope,
  call,
  store,
  board,
  grants,
  savedRevision,
  onSaved,
  refreshSources,
}: {
  scope: WorkflowScope;
  call: BoardCall;
  store: PolledStore<BoardSnapshot>;
  board: Board;
  grants: WorkflowRepositorySources["sources"];
  savedRevision: number | null;
  onSaved: (revision: number | null) => void;
  refreshSources: () => Promise<void>;
}) {
  const grantId = grants[0]?.grant.grantId ?? "";
  const { form, edit, save, saving, error, saved, complete } = useIntakeForm({
    scope,
    call,
    store,
    board,
    grantId,
    savedRevision,
    onSaved,
  });
  const pickerProps: PickerAccess = {
    scope,
    grantId: form.grantId,
    checkingAccess: saving,
    refreshSource: refreshSources,
    onReconnectRequired: () => void refreshSources(),
  };
  return (
    <form
      noValidate
      className="flex flex-col gap-4"
      onSubmit={(event) => {
        event.preventDefault();
        void save();
      }}
    >
      {error ? <WorkflowAlert title="Could not save intake">{error}</WorkflowAlert> : null}
      <label className="flex min-h-7 cursor-pointer items-center gap-3 text-sm font-medium pointer-coarse:min-h-11">
        <Switch size="sm" checked={form.enabled} onCheckedChange={(enabled) => edit({ enabled })} />
        Create cards from Linear issues
      </label>
      {grants.length > 1 ? (
        <WorkspaceSelect
          grants={grants}
          value={form.grantId}
          onChange={(next) =>
            edit({ grantId: next, teamId: "", stateId: "", labelIds: [], inProgressStateId: null })
          }
        />
      ) : null}
      <MetadataPicker
        {...pickerProps}
        kind="teams"
        label="Team"
        value={form.teamId}
        onChoose={(teamId) => edit({ teamId, stateId: "", labelIds: [], inProgressStateId: null })}
      />
      {form.teamId ? <TeamPickers pickerProps={pickerProps} form={form} edit={edit} /> : null}
      <IntakeFooter board={board} saved={saved} saving={saving} complete={complete} />
    </form>
  );
}

function WorkspaceSelect({
  grants,
  value,
  onChange,
}: {
  grants: WorkflowRepositorySources["sources"];
  value: string;
  onChange: (grantId: string) => void;
}) {
  const id = useId();
  return (
    <div className="grid gap-1.5">
      <Label id={id}>Linear workspace</Label>
      <Select
        value={value}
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
        onChoose={(stateId) => edit({ stateId })}
      />
      <IntakeLabels
        form={form}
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
  names,
  picker,
  onRemove,
}: {
  form: IntakeForm;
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
          onClick={() => edit({ inProgressStateId: null })}
        >
          Don't change the issue's status
        </Button>
      ) : null}
    </div>
  );
}

function IntakeFooter({
  board,
  saved,
  saving,
  complete,
}: {
  board: Board;
  saved: boolean;
  saving: boolean;
  complete: boolean;
}) {
  const backfill = board.intake?.backfill;
  return (
    <div className="flex flex-wrap items-center justify-between gap-3 border-t pt-3">
      <p role="status" className="text-xs text-muted-foreground">
        {saved
          ? "Intake saved."
          : backfill
            ? backfill.outcome === "done"
              ? `The last catch-up created ${backfill.cards} cards.`
              : `The last catch-up failed: ${backfill.detail}`
            : null}
      </p>
      <Button type="submit" disabled={!complete || saving}>
        {saving ? "Saving…" : "Save intake"}
      </Button>
    </div>
  );
}

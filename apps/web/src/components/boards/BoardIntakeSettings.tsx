import { useAtomValue } from "@effect/atom-react";
import {
  boardEditorAtom,
  boardEditorKey,
  boardRequestError,
  completeIntakeForm,
  discardIntakeDraft,
  intakeEditorDirty,
  intakeFormOf,
  openIntakeEditor,
  settleIntakeSave,
  updateBoardIntakeEditors,
  type BoardIntakeEditor,
  type IntakeForm,
  type PolledStore,
} from "@t3tools/client-runtime/relay/board";
import type { WorkflowSources } from "@t3tools/client-runtime/relay";
import type { WorkflowScope } from "@t3tools/client-runtime/relay/workflow-session";
import type { Board, BoardSnapshot } from "@t3tools/contracts/boards";
import type { WorkflowRepositorySources, WorkflowSourceSelection } from "@t3tools/contracts/relay";
import { Link } from "@tanstack/react-router";
import * as Effect from "effect/Effect";
import { XIcon } from "lucide-react";
import { useCallback, useEffect, useId, type ReactNode } from "react";
import { useWorkflowSources } from "../../cloud/workflowSources";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { searchableSetting } from "../settings/settingsSearch";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Label } from "../ui/label";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Spinner } from "../ui/spinner";
import { Switch } from "../ui/switch";
import { WorkflowAlert } from "../workflows/WorkflowAlert";
import { MetadataPicker } from "./MetadataPicker";
import type { BoardCall } from "./boardHooks";

type PickerAccess = {
  readonly scope: WorkflowScope;
  readonly grantId: string;
  readonly checkingAccess: boolean;
  readonly refreshSource: () => Promise<void>;
  readonly onReconnectRequired: () => void;
};

type Grants = WorkflowRepositorySources["sources"];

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
  const grants =
    sources.snapshot?.sources.filter(
      ({ source, grant }) => source.organizationId === scope.organizationId && !grant.revoked,
    ) ?? [];
  const sourcesError = sources.error ? (
    <SourcesError
      error={sources.error}
      stale={!!sources.snapshot}
      retrying={sources.loading}
      onRetry={() => void sources.refresh()}
    />
  ) : null;
  if (!sources.snapshot) return sourcesError ?? <Spinner />;
  const needsGrant = board.intake?.needsGrant === true;
  const offOnly = grants.length === 0;
  if (offOnly && board.intake?.enabled !== true)
    return (
      <>
        {sourcesError}
        <MissingGrant needsGrant={needsGrant} />
      </>
    );
  return (
    <>
      {sourcesError}
      {offOnly || needsGrant ? <MissingGrant needsGrant={needsGrant} /> : null}
      <IntakeSettingsForm
        scope={scope}
        call={call}
        store={store}
        board={board}
        grants={grants}
        offOnly={offOnly}
        refreshSources={sources.refresh}
      />
    </>
  );
}

function SourcesError({
  error,
  stale,
  retrying,
  onRetry,
}: {
  error: string;
  stale: boolean;
  retrying: boolean;
  onRetry: () => void;
}) {
  return (
    <WorkflowAlert
      title="Could not load Linear workspaces"
      variant={stale ? "warning" : "error"}
      actions={
        <Button size="sm" variant="outline" disabled={retrying} onClick={onRetry}>
          Retry
        </Button>
      }
    >
      {error}
      {stale ? " Showing the last loaded workspaces." : null}
    </WorkflowAlert>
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

function useIntakeEditor(scope: WorkflowScope, board: Board, grantId: string) {
  const key = boardEditorKey(scope);
  const state = useAtomValue(boardEditorAtom);
  useEffect(() => {
    updateBoardIntakeEditors(appAtomRegistry, scope.accountId, (editors) => {
      const next = openIntakeEditor(editors[key], intakeFormOf(board, grantId));
      return next === editors[key] ? editors : { ...editors, [key]: next };
    });
  }, [board, grantId, key, scope.accountId]);
  const editor = state.accountId === scope.accountId ? state.intake[key] : undefined;
  const change = (update: (editor: BoardIntakeEditor) => BoardIntakeEditor) =>
    updateBoardIntakeEditors(appAtomRegistry, scope.accountId, (editors) => {
      const current = editors[key];
      return current ? { ...editors, [key]: update(current) } : editors;
    });
  return { editor, change };
}

type IntakeChange = ReturnType<typeof useIntakeEditor>["change"];

async function saveIntake({
  scope,
  call,
  store,
  board,
  grantId,
  draft,
  change,
}: {
  scope: WorkflowScope;
  call: BoardCall;
  store: PolledStore<BoardSnapshot>;
  board: Board;
  grantId: string;
  draft: IntakeForm;
  change: IntakeChange;
}) {
  const intake = completeIntakeForm(draft);
  if (!intake) return;
  change((current) => ({ ...current, saving: true, error: null }));
  try {
    const snapshot = await call((client, token) =>
      client.saveBoardIntake({
        clerkToken: token,
        repositoryId: scope.repositoryId,
        payload: { expectedRevision: board.revision, intake },
      }),
    );
    const saved = snapshot.board ? intakeFormOf(snapshot.board, grantId) : draft;
    const revision = snapshot.board?.revision ?? null;
    change((current) => settleIntakeSave(current, { kind: "saved", saved, revision }));
    store.update(() => snapshot);
  } catch (cause) {
    const error = boardRequestError(cause, "Could not save intake. Try again.");
    change((current) => settleIntakeSave(current, { kind: "refused", error }));
  } finally {
    void store.refresh();
  }
}

function IntakeSettingsForm({
  scope,
  call,
  store,
  board,
  grants,
  offOnly,
  refreshSources,
}: {
  scope: WorkflowScope;
  call: BoardCall;
  store: PolledStore<BoardSnapshot>;
  board: Board;
  grants: Grants;
  offOnly: boolean;
  refreshSources: () => Promise<void>;
}) {
  const grantId = grants[0]?.grant.grantId ?? "";
  const { editor, change } = useIntakeEditor(scope, board, grantId);
  if (!editor) return <Spinner />;
  const { draft: form, saving, error } = editor;
  const dirty = intakeEditorDirty(editor);
  const edit = (patch: Partial<IntakeForm>) =>
    change((current) => ({ ...current, draft: { ...current.draft, ...patch }, error: null }));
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
        if (saving) return;
        void saveIntake({ scope, call, store, board, grantId, draft: form, change });
      }}
    >
      {error ? <WorkflowAlert title="Could not save intake">{error}</WorkflowAlert> : null}
      <label className="flex min-h-7 cursor-pointer items-center gap-3 text-sm font-medium pointer-coarse:min-h-11">
        <Switch
          size="sm"
          checked={form.enabled}
          disabled={offOnly && !editor.baseline.enabled}
          onCheckedChange={(enabled) => edit({ enabled })}
        />
        Create cards from Linear issues
      </label>
      {offOnly ? null : (
        <IntakePickers grants={grants} pickerProps={pickerProps} form={form} edit={edit} />
      )}
      <IntakeFooter
        board={board}
        saved={!dirty && editor.savedRevision === board.revision}
        saving={saving}
        dirty={dirty}
        canSave={completeIntakeForm(form) !== null && (!offOnly || !form.enabled)}
        onDiscard={() =>
          change((current) => discardIntakeDraft(current, intakeFormOf(board, grantId)))
        }
      />
    </form>
  );
}

function IntakePickers({
  grants,
  pickerProps,
  form,
  edit,
}: {
  grants: Grants;
  pickerProps: PickerAccess;
  form: IntakeForm;
  edit: (change: Partial<IntakeForm>) => void;
}) {
  return (
    <>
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
    </>
  );
}

function WorkspaceSelect({
  grants,
  value,
  onChange,
}: {
  grants: Grants;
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
  dirty,
  canSave,
  onDiscard,
}: {
  board: Board;
  saved: boolean;
  saving: boolean;
  dirty: boolean;
  canSave: boolean;
  onDiscard: () => void;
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
      <div className="flex flex-wrap items-center gap-2">
        <Button type="button" variant="outline" disabled={!dirty || saving} onClick={onDiscard}>
          Discard changes
        </Button>
        <Button type="submit" disabled={!canSave || saving}>
          {saving ? "Saving…" : "Save intake"}
        </Button>
      </div>
    </div>
  );
}

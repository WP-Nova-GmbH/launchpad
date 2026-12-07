import { useAtomValue } from "@effect/atom-react";
import {
  boardEditorAtom,
  boardEditorKey,
  boardRequestError,
  completeIntakeForm,
  discardIntakeDraft,
  intakeEditorDirty,
  intakeFormOf,
  intakeFormProblem,
  openIntakeEditor,
  settleIntakeSave,
  updateBoardIntakeEditors,
  type BoardDraft,
  type BoardIntakeEditor,
  type IntakeForm,
  type PolledStore,
} from "@t3tools/client-runtime/relay/board";
import type { WorkflowSources } from "@t3tools/client-runtime/relay";
import type { WorkflowScope } from "@t3tools/client-runtime/relay/workflow-session";
import type { Board, BoardIntakeBackfill, BoardSnapshot } from "@t3tools/contracts/boards";
import type { WorkflowRepositorySources } from "@t3tools/contracts/relay";
import { Link } from "@tanstack/react-router";
import { useCallback, useEffect, useId, type ReactNode, type Ref } from "react";
import { useWorkflowSources } from "../../cloud/workflowSources";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { searchableSetting } from "../settings/settingsSearch";
import { Button } from "../ui/button";
import { Spinner } from "../ui/spinner";
import { Switch } from "../ui/switch";
import { WorkflowAlert } from "../workflows/WorkflowAlert";
import type { BoardCall } from "./boardHooks";
import { IntakeFlow } from "./IntakeFlow";
import {
  IntakePickers,
  LandsIn,
  useIntakeNames,
  type Grants,
  type IntakeNames,
  type PickerAccess,
} from "./IntakePickers";

export type IntakeFrame = {
  readonly scope: WorkflowScope;
  readonly landing: { draft: BoardDraft; disabled: boolean; onChange: (draft: BoardDraft) => void };
  readonly heading: { id: string; ref: Ref<HTMLHeadingElement> };
};

function IntakeLayout({
  frame,
  form,
  children,
}: {
  frame: IntakeFrame;
  form: IntakeForm;
  children: (names: IntakeNames) => ReactNode;
}) {
  const names = useIntakeNames(frame.scope, form);
  const { draft } = frame.landing;
  const landing = draft.stages.find((stage) => stage.stageId === draft.landingStageId);
  return (
    <div className="grid items-start gap-4 lg:grid-cols-[minmax(0,1fr)_minmax(20rem,26rem)]">
      <IntakeFlow
        form={form}
        names={names}
        landingName={landing?.name.trim() || "Untitled stage"}
        headingId={frame.heading.id}
        headingRef={frame.heading.ref}
      />
      <div className="flex min-w-0 flex-col gap-4 rounded-xl border p-4">{children(names)}</div>
    </div>
  );
}

export function BoardIntakeSettings({
  frame,
  call,
  store,
  board,
}: {
  frame: IntakeFrame;
  call: BoardCall;
  store: PolledStore<BoardSnapshot>;
  board: Board;
}) {
  const { scope } = frame;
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
  const needsGrant = board.intake?.needsGrant === true;
  const offOnly = grants.length === 0;
  if (!sources.snapshot || (offOnly && board.intake?.enabled !== true))
    return (
      <IntakeLayout frame={frame} form={intakeFormOf(board, "")}>
        {() =>
          sources.snapshot ? (
            <>
              {sourcesError}
              <MissingGrant needsGrant={needsGrant} granted={false} />
              <LandsIn {...frame.landing} />
            </>
          ) : (
            (sourcesError ?? <Spinner />)
          )
        }
      </IntakeLayout>
    );
  return (
    <IntakeSettingsForm
      frame={frame}
      call={call}
      store={store}
      board={board}
      grants={grants}
      offOnly={offOnly}
      alerts={
        <>
          {sourcesError}
          {offOnly || needsGrant ? (
            <MissingGrant needsGrant={needsGrant} granted={!offOnly} />
          ) : null}
        </>
      }
      refreshSources={sources.refresh}
    />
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

function MissingGrant({ needsGrant, granted }: { needsGrant: boolean; granted: boolean }) {
  if (granted)
    return (
      <WorkflowAlert title="Intake lost its Linear access" variant="warning">
        The Linear connection intake used is no longer allowed for this repository. Choose a Linear
        workspace below, pick the team and statuses again, and save.
      </WorkflowAlert>
    );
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
      {needsGrant
        ? "An organization admin must allow a Linear connection for this repository again before issues can become cards."
        : "An organization admin must grant this repository access to a Linear workspace before issues can become cards."}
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

type IntakeFormProps = {
  frame: IntakeFrame;
  call: BoardCall;
  store: PolledStore<BoardSnapshot>;
  board: Board;
  grants: Grants;
  offOnly: boolean;
  alerts: ReactNode;
  refreshSources: () => Promise<void>;
};

function IntakeSettingsForm(props: IntakeFormProps) {
  const grantId = props.grants[0]?.grant.grantId ?? "";
  const { editor, change } = useIntakeEditor(props.frame.scope, props.board, grantId);
  return (
    <IntakeLayout frame={props.frame} form={editor?.draft ?? intakeFormOf(props.board, grantId)}>
      {(names) =>
        editor ? (
          <IntakeEditorForm
            {...props}
            grantId={grantId}
            editor={editor}
            change={change}
            names={names}
          />
        ) : (
          <Spinner />
        )
      }
    </IntakeLayout>
  );
}

function IntakeEditorForm({
  frame,
  call,
  store,
  board,
  grants,
  offOnly,
  alerts,
  refreshSources,
  grantId,
  editor,
  change,
  names,
}: IntakeFormProps & {
  grantId: string;
  editor: BoardIntakeEditor;
  change: IntakeChange;
  names: IntakeNames;
}) {
  const { scope } = frame;
  const { draft: form, saving, error } = editor;
  const dirty = intakeEditorDirty(editor);
  const grant = grants.find((entry) => entry.grant.grantId === form.grantId);
  const edit = (patch: Partial<IntakeForm>) =>
    change((current) => ({ ...current, draft: { ...current.draft, ...patch }, error: null }));
  const problem = intakeFormProblem(form, !!grant);
  const pickerProps: PickerAccess = {
    scope,
    grantId: form.grantId,
    disabled: saving,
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
        if (saving || !dirty || problem) return;
        void saveIntake({ scope, call, store, board, grantId, draft: form, change });
      }}
    >
      {alerts}
      {error ? <WorkflowAlert title="Could not save intake">{error}</WorkflowAlert> : null}
      <IntakeSwitch
        enabled={form.enabled}
        disabled={saving || (offOnly && !editor.baseline.enabled)}
        onChange={(enabled) => edit({ enabled })}
      />
      {offOnly ? null : (
        <IntakePickers
          grants={grants}
          grantAvailable={!!grant}
          pickerProps={pickerProps}
          form={form}
          names={names}
          edit={edit}
        />
      )}
      <LandsIn {...frame.landing} />
      <IntakeFooter
        board={board}
        saved={!dirty && editor.savedRevision === board.revision}
        saving={saving}
        dirty={dirty}
        problem={dirty ? problem : null}
        onDiscard={() =>
          change((current) => discardIntakeDraft(current, intakeFormOf(board, grantId)))
        }
      />
      {grant && grants.length === 1 ? <WorkspaceFooter name={grant.source.workspaceName} /> : null}
    </form>
  );
}

function WorkspaceFooter({ name }: { name: string }) {
  return (
    <div className="flex items-center justify-between gap-3 border-t pt-3 text-xs">
      <span className="min-w-0 truncate text-muted-foreground">Linear workspace: {name}</span>
      <Button
        size="xs"
        variant="ghost"
        render={
          <Link to="/settings/organization" hash={searchableSetting("workflow-sources").id} />
        }
      >
        Change
      </Button>
    </div>
  );
}

function IntakeSwitch({
  enabled,
  disabled,
  onChange,
}: {
  enabled: boolean;
  disabled: boolean;
  onChange: (enabled: boolean) => void;
}) {
  return (
    <label className="flex min-h-7 cursor-pointer items-center gap-3 text-sm font-medium pointer-coarse:min-h-11">
      <Switch size="sm" checked={enabled} disabled={disabled} onCheckedChange={onChange} />
      Create cards from Linear issues
    </label>
  );
}

function IntakeFooter({
  board,
  saved,
  saving,
  dirty,
  problem,
  onDiscard,
}: {
  board: Board;
  saved: boolean;
  saving: boolean;
  dirty: boolean;
  problem: string | null;
  onDiscard: () => void;
}) {
  const problemId = useId();
  const backfill = board.intake?.enabled ? board.intake.backfill : null;
  return (
    <div className="flex flex-wrap items-center justify-between gap-3 border-t pt-3">
      <div className="grid gap-0.5 text-xs">
        {problem ? (
          <p id={problemId} className="text-muted-foreground">
            {problem}
          </p>
        ) : null}
        <IntakeStatus saved={saved} backfill={backfill} />
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <Button type="button" variant="outline" disabled={!dirty || saving} onClick={onDiscard}>
          Discard changes
        </Button>
        <Button
          type="submit"
          disabled={!dirty || saving || problem !== null}
          aria-describedby={problem ? problemId : undefined}
        >
          {saving ? "Saving…" : "Save intake"}
        </Button>
      </div>
    </div>
  );
}

function IntakeStatus({
  saved,
  backfill,
}: {
  saved: boolean;
  backfill: BoardIntakeBackfill | null;
}) {
  return (
    <div role="status" className="grid gap-0.5">
      {saved ? <p className="text-muted-foreground">Intake saved.</p> : null}
      {backfill ? (
        <p
          className={
            backfill.outcome === "failed" ? "text-warning-foreground" : "text-muted-foreground"
          }
        >
          {backfill.detail}
        </p>
      ) : null}
    </div>
  );
}

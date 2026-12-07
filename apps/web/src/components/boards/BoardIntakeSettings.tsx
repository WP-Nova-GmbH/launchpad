import { useAtomValue } from "@effect/atom-react";
import {
  boardEditorAtom,
  boardEditorKey,
  intakeFormOf,
  openIntakeEditor,
  setLandingStage,
  stageDisplayName,
  updateBoardIntakeEditors,
  type BoardDraft,
  type BoardIntakeEditor,
  type IntakeForm,
} from "@t3tools/client-runtime/relay/board";
import type { WorkflowSources } from "@t3tools/client-runtime/relay";
import type { WorkflowScope } from "@t3tools/client-runtime/relay/workflow-session";
import type { Board } from "@t3tools/contracts/boards";
import type { WorkflowRepositorySources } from "@t3tools/contracts/relay";
import { Link } from "@tanstack/react-router";
import { useCallback, useEffect, useId, type ReactNode, type Ref } from "react";
import { useWorkflowSources } from "../../cloud/workflowSources";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { searchableSetting } from "../settings/settingsSearch";
import { Button } from "../ui/button";
import { Label } from "../ui/label";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Spinner } from "../ui/spinner";
import { Switch } from "../ui/switch";
import { WorkflowAlert } from "../workflows/WorkflowAlert";
import { changeIntakeEditor } from "./BoardSaveBar";
import { IntakeFlow } from "./IntakeFlow";
import type { RegisterField } from "./useFieldFocus";
import { IntakePickers, type Grants, type PickerAccess } from "./IntakePickers";
import { useIntakeNames, type IntakeNames } from "./intakeNames";

type IntakeFrame = {
  readonly scope: WorkflowScope;
  readonly landing: { draft: BoardDraft; disabled: boolean; onChange: (draft: BoardDraft) => void };
  readonly heading: { id: string; ref: Ref<HTMLHeadingElement> };
  readonly registerField: RegisterField;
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
        landingName={stageDisplayName(landing?.name ?? "")}
        headingId={frame.heading.id}
        headingRef={frame.heading.ref}
      />
      <div className="flex min-w-0 flex-col gap-4 rounded-xl border p-4">{children(names)}</div>
    </div>
  );
}

export function useIntakeSources(scope: WorkflowScope) {
  const read = useCallback(
    (client: WorkflowSources.Client, token: string) => client.repository(token, scope.repositoryId),
    [scope.repositoryId],
  );
  const sources = useWorkflowSources<WorkflowRepositorySources>(scope.accountId, read);
  const grants =
    sources.snapshot?.sources.filter(
      ({ source, grant }) => source.organizationId === scope.organizationId && !grant.revoked,
    ) ?? [];
  return { ...sources, grants };
}

type IntakeSources = ReturnType<typeof useIntakeSources>;

export function BoardIntakeSettings({
  frame,
  board,
  sources,
}: {
  frame: IntakeFrame;
  board: Board;
  sources: IntakeSources;
}) {
  const { grants } = sources;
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
        {() => (
          <>
            {sourcesError ?? (sources.snapshot ? null : <Spinner />)}
            {sources.snapshot ? <MissingGrant needsGrant={needsGrant} granted={false} /> : null}
            <LandsIn {...frame.landing} />
          </>
        )}
      </IntakeLayout>
    );
  return (
    <IntakeSettingsForm
      frame={frame}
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
    changeIntakeEditor(scope, update);
  return { editor, change };
}

type IntakeChange = ReturnType<typeof useIntakeEditor>["change"];

type IntakeFormProps = {
  frame: IntakeFrame;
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
          <IntakeInspector {...props} editor={editor} change={change} names={names} />
        ) : (
          <Spinner />
        )
      }
    </IntakeLayout>
  );
}

function IntakeInspector({
  frame,
  board,
  grants,
  offOnly,
  alerts,
  refreshSources,
  editor,
  change,
  names,
}: IntakeFormProps & {
  editor: BoardIntakeEditor;
  change: IntakeChange;
  names: IntakeNames;
}) {
  const { scope } = frame;
  const { draft: form, saving } = editor;
  const grant = grants.find((entry) => entry.grant.grantId === form.grantId);
  const edit = (patch: Partial<IntakeForm>) =>
    change((current) => ({ ...current, draft: { ...current.draft, ...patch }, error: null }));
  const pickerProps: PickerAccess = {
    scope,
    grantId: form.grantId,
    disabled: saving,
    checkingAccess: saving,
    refreshSource: refreshSources,
    onReconnectRequired: () => void refreshSources(),
  };
  const backfill = board.intake?.enabled ? board.intake.backfill : null;
  return (
    <>
      {alerts}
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
          registerField={frame.registerField}
          edit={edit}
        />
      )}
      <LandsIn {...frame.landing} />
      {backfill ? (
        <p
          role="status"
          className={
            backfill.outcome === "failed"
              ? "text-xs text-warning-foreground"
              : "text-xs text-muted-foreground"
          }
        >
          {backfill.detail}
        </p>
      ) : null}
      {grant && grants.length === 1 ? <WorkspaceFooter name={grant.source.workspaceName} /> : null}
    </>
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

function LandsIn({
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

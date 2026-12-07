import { useAtomValue } from "@effect/atom-react";
import {
  boardDraftOf,
  boardDraftProblem,
  boardEditorAtom,
  boardEditorDirty,
  boardEditorKey,
  boardRequestError,
  isBoardConflict,
  normalizedBoardDraft,
  openBoardEditor,
  reloadBoardEditor,
  setBaseBranch,
  setLandingStage,
  settleBoardSave,
  updateBoardEditors,
  type BoardDraft,
  type BoardDraftProblem,
  type BoardEditor as BoardEditorEntry,
  type PolledStore,
} from "@t3tools/client-runtime/relay/board";
import type { WorkflowScope } from "@t3tools/client-runtime/relay/workflow-session";
import type { Board, BoardCardSummary, BoardSnapshot } from "@t3tools/contracts/boards";
import { useEffect, useId, type ReactNode } from "react";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { workflowVmModelState } from "../settings/workflowModels";
import { Button } from "../ui/button";
import { Label } from "../ui/label";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Spinner } from "../ui/spinner";
import { WorkflowAlert } from "../workflows/WorkflowAlert";
import { BASE_BRANCH_FIELDS, BoardBaseBranch } from "./BoardBaseBranch";
import type { BoardCall } from "./boardHooks";
import { BoardMap, INTAKE_NODE, type SelectSettings, type SettingsSelection } from "./BoardMap";
import { stageField } from "./BoardMapStageMenu";
import { openCardCounts } from "./BoardMapNodes";
import { StageFlow } from "./StageFlow";
import { stageDefinition } from "./stageSteps";
import { useFieldFocus } from "./useFieldFocus";
import { useVmModels, VmModelsError, type VmModels } from "./vmModels";

export function useBoardEditorEntry(scope: WorkflowScope, board: Board | null) {
  const key = boardEditorKey(scope);
  const state = useAtomValue(boardEditorAtom);
  useEffect(() => {
    if (!board) return;
    updateBoardEditors(appAtomRegistry, scope.accountId, (editors) => {
      const next = openBoardEditor(editors[key], board);
      return next === editors[key] ? editors : { ...editors, [key]: next };
    });
  }, [board, key, scope.accountId]);
  const entry = state.accountId === scope.accountId ? state.editors[key] : undefined;
  const change = (update: (entry: BoardEditorEntry) => BoardEditorEntry) =>
    updateBoardEditors(appAtomRegistry, scope.accountId, (editors) => {
      const current = editors[key];
      return current ? { ...editors, [key]: update(current) } : editors;
    });
  return { entry, change };
}

type EditorChange = ReturnType<typeof useBoardEditorEntry>["change"];

async function saveBoardDraft({
  scope,
  call,
  store,
  entry,
  change,
}: {
  scope: WorkflowScope;
  call: BoardCall;
  store: PolledStore<BoardSnapshot>;
  entry: BoardEditorEntry;
  change: EditorChange;
}) {
  const { repositoryId } = scope;
  change((current) => ({ ...current, saving: true, error: null }));
  try {
    const saved = await call((client, token) =>
      client.saveBoard({
        clerkToken: token,
        repositoryId,
        payload: {
          expectedRevision: entry.baseline.revision,
          definition: normalizedBoardDraft(entry.draft),
        },
      }),
    );
    const savedBoard = saved.board;
    if (savedBoard)
      change((current) => settleBoardSave(current, { kind: "saved", board: savedBoard }));
    store.update(() => saved);
    void store.refresh();
  } catch (cause) {
    const error = boardRequestError(cause, "Could not save the board. Try again.");
    if (!isBoardConflict(cause)) {
      change((current) => settleBoardSave(current, { kind: "refused", error }));
      return;
    }
    const latest = await call((client, token) =>
      client.readBoard({ clerkToken: token, repositoryId }),
    ).then(
      (snapshot) => snapshot.board,
      () => null,
    );
    change((current) => settleBoardSave(current, { kind: "stale", latest, error }));
  }
}

const draftProblem = (draft: BoardDraft, models: VmModels) =>
  boardDraftProblem(
    draft,
    (stage) =>
      workflowVmModelState(stageDefinition(stage, draft.baseBranch), models.catalog, models.loading)
        .issues[0] ?? null,
  );

const problemFields = ({ stageId, stepId, field }: BoardDraftProblem) => {
  if (field === "baseBranch" || !stageId) return BASE_BRANCH_FIELDS;
  const stage = stageField(stageId, "select");
  return stepId ? [`step:${stepId}:model`, `step:${stepId}:title`, stage] : [stage];
};

const showProblemLabel = ({ stepId, field }: BoardDraftProblem) =>
  field === "baseBranch" ? "Show base branch" : stepId ? "Show step" : "Show stage";

type Selection = { readonly stageId: string | null; readonly stepId: string | null };

type FieldFocus = ReturnType<typeof useFieldFocus>;

function resolvedSelection(draft: BoardDraft, { node, step }: SettingsSelection) {
  if (node === INTAKE_NODE) return { node, stageId: null, stepId: null };
  const stage =
    draft.stages.find((entry) => entry.stageId === node) ??
    draft.stages.find((entry) => entry.stageId === draft.landingStageId) ??
    draft.stages[0];
  const stepId = step && stage?.steps.some((entry) => entry.id === step) ? step : null;
  return { node: stage?.stageId ?? INTAKE_NODE, stageId: stage?.stageId ?? null, stepId };
}

function selectionActions(
  draft: BoardDraft,
  selection: SettingsSelection,
  onSelect: SelectSettings,
  fields: FieldFocus,
) {
  const select = (next: Selection) =>
    onSelect({ node: next.stageId ?? undefined, step: next.stepId ?? undefined });
  const showProblem = (shown: BoardDraftProblem) => {
    const focus = () => fields.requestFocus(...problemFields(shown));
    if (!shown.stageId) return focus();
    void select({ stageId: shown.stageId, stepId: shown.stepId }).then(focus);
  };
  return { selected: resolvedSelection(draft, selection), select, showProblem };
}

export function BoardEditor({
  scope,
  call,
  store,
  board,
  cards,
  selection,
  onSelect,
  intakePanel,
}: {
  scope: WorkflowScope;
  call: BoardCall;
  store: PolledStore<BoardSnapshot>;
  board: Board;
  cards: ReadonlyArray<BoardCardSummary>;
  selection: SettingsSelection;
  onSelect: SelectSettings;
  intakePanel: ReactNode;
}) {
  const vmModels = useVmModels(call, scope.repositoryId);
  const { entry, change } = useBoardEditorEntry(scope, board);
  const fields = useFieldFocus();
  if (!entry) return <Spinner />;
  const { draft, saving } = entry;
  const problem = draftProblem(draft, vmModels);
  const shownProblem = boardEditorDirty(entry) && !entry.latest && !entry.error ? problem : null;
  const actions = selectionActions(draft, selection, onSelect, fields);
  const edit = (next: BoardDraft) =>
    change((current) => ({ ...current, draft: next, error: null }));
  const intakeSelected = actions.selected.node === INTAKE_NODE;
  const shared = { draft, cards, disabled: saving, fields, onChange: edit };
  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-col gap-2">
        <BoardBaseBranch
          baseBranch={draft.baseBranch}
          disabled={saving}
          registerField={fields.registerField}
          onChange={(branch) => edit(setBaseBranch(draft, branch))}
        />
        <BoardMap
          {...shared}
          intake={board.intake}
          selectedNode={actions.selected.node}
          problemStageId={shownProblem?.stageId ?? null}
          onSelect={(node) => onSelect({ node })}
        />
      </div>
      {intakeSelected ? intakePanel : null}
      <BoardForm
        save={() => void saveBoardDraft({ scope, call, store, entry, change })}
        entry={entry}
        change={change}
        vmModels={vmModels}
        problem={problem}
        shownProblem={shownProblem}
        onShowProblem={actions.showProblem}
      >
        {intakeSelected ? (
          <LandsIn draft={draft} disabled={saving} onChange={edit} />
        ) : (
          <StagePanel
            {...shared}
            organizationId={scope.organizationId}
            problem={shownProblem}
            vmModels={vmModels}
            selection={actions.selected}
            onSelect={actions.select}
          />
        )}
      </BoardForm>
    </div>
  );
}

function BoardForm({
  save,
  entry,
  change,
  vmModels,
  problem,
  shownProblem,
  onShowProblem,
  children,
}: {
  save: () => void;
  entry: BoardEditorEntry;
  change: EditorChange;
  vmModels: VmModels;
  problem: BoardDraftProblem | null;
  shownProblem: BoardDraftProblem | null;
  onShowProblem: (problem: BoardDraftProblem) => void;
  children: ReactNode;
}) {
  const problemId = useId();
  const { saving } = entry;
  const dirty = boardEditorDirty(entry);
  return (
    <form
      noValidate
      className="flex flex-col gap-4"
      onSubmit={(event) => {
        event.preventDefault();
        if (!saving && !problem && dirty) save();
      }}
    >
      <EditorStatus
        entry={entry}
        problem={shownProblem}
        problemId={problemId}
        onShowProblem={onShowProblem}
        onReload={(keep) => change((current) => reloadBoardEditor(current, keep))}
      />
      <VmModelsError models={vmModels} />
      {children}
      <EditorActions
        dirty={dirty}
        saving={saving}
        blocked={problem !== null}
        describedBy={shownProblem ? problemId : undefined}
        onDiscard={() =>
          change((current) => ({ ...current, draft: boardDraftOf(current.baseline), error: null }))
        }
      />
    </form>
  );
}

function StagePanel({
  organizationId,
  draft,
  cards,
  problem,
  vmModels,
  selection,
  disabled,
  fields,
  onSelect,
  onChange,
}: {
  organizationId: string;
  draft: BoardDraft;
  cards: ReadonlyArray<BoardCardSummary>;
  problem: BoardDraftProblem | null;
  vmModels: VmModels;
  selection: Selection;
  disabled: boolean;
  fields: FieldFocus;
  onSelect: (selection: Selection) => Promise<void>;
  onChange: (draft: BoardDraft) => void;
}) {
  const selected =
    draft.stages.find((stage) => stage.stageId === selection.stageId) ?? draft.stages[0];
  if (!selected) return null;
  return (
    <StageFlow
      key={selected.stageId}
      organizationId={organizationId}
      stage={selected}
      selectedStepId={selection.stepId}
      problem={problem?.stageId === selected.stageId ? problem : null}
      vmModels={vmModels}
      menu={{
        draft,
        openCards: openCardCounts(cards).get(selected.stageId) ?? 0,
        disabled,
        selected: true,
        ...fields,
        onSelect: (stageId) => onSelect({ stageId, stepId: null }),
        onChange,
      }}
      onSelectStep={(stepId) => onSelect({ stageId: selected.stageId, stepId })}
    />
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
    <div className="grid max-w-sm content-start gap-1.5">
      <Label id={id}>Lands in</Label>
      <Select
        value={draft.landingStageId}
        disabled={disabled}
        onValueChange={(value) => {
          if (typeof value === "string") onChange(setLandingStage(draft, value));
        }}
      >
        <SelectTrigger aria-labelledby={id} aria-describedby={`${id}-help`}>
          <SelectValue>{landing?.name || "Choose a stage"}</SelectValue>
        </SelectTrigger>
        <SelectPopup>
          {draft.stages.map((stage) => (
            <SelectItem key={stage.stageId} value={stage.stageId}>
              {stage.name || "Untitled stage"}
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

function EditorActions({
  dirty,
  saving,
  blocked,
  describedBy,
  onDiscard,
}: {
  dirty: boolean;
  saving: boolean;
  blocked: boolean;
  describedBy: string | undefined;
  onDiscard: () => void;
}) {
  return (
    <div className="flex flex-wrap items-center justify-end gap-2 border-t pt-3">
      <Button type="button" variant="outline" disabled={!dirty || saving} onClick={onDiscard}>
        Discard changes
      </Button>
      <Button type="submit" disabled={!dirty || saving || blocked} aria-describedby={describedBy}>
        {saving ? "Saving…" : "Save board"}
      </Button>
    </div>
  );
}

function EditorStatus({
  entry,
  problem,
  problemId,
  onShowProblem,
  onReload,
}: {
  entry: BoardEditorEntry;
  problem: BoardDraftProblem | null;
  problemId: string;
  onShowProblem: (problem: BoardDraftProblem) => void;
  onReload: (keepEdits: boolean) => void;
}) {
  if (entry.latest)
    return (
      <WorkflowAlert
        title="This board changed since you started editing"
        variant="warning"
        actions={
          <>
            <Button type="button" size="sm" onClick={() => onReload(true)}>
              Reload and keep my edits
            </Button>
            <Button type="button" size="sm" variant="outline" onClick={() => onReload(false)}>
              Reload and discard my edits
            </Button>
          </>
        }
      >
        Keeping your edits puts them on top of the latest board, so saving again replaces the other
        changes with yours.
      </WorkflowAlert>
    );
  if (entry.error)
    return <WorkflowAlert title="Could not save the board">{entry.error}</WorkflowAlert>;
  if (problem)
    return (
      <WorkflowAlert
        title="Fix this before saving"
        variant="warning"
        announce={false}
        actions={
          problem.stageId || problem.field ? (
            <Button
              type="button"
              size="sm"
              variant="outline"
              onClick={() => onShowProblem(problem)}
            >
              {showProblemLabel(problem)}
            </Button>
          ) : null
        }
      >
        <span id={problemId}>{problem.message}</span>
      </WorkflowAlert>
    );
  return null;
}

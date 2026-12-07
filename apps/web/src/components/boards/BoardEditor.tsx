import { useAtomValue } from "@effect/atom-react";
import {
  boardDraftProblem,
  boardEditorAtom,
  boardEditorDirty,
  boardEditorKey,
  openBoardEditor,
  reloadBoardEditor,
  setBaseBranch,
  updateBoardEditors,
  type BoardDraft,
  type BoardDraftProblem,
  type BoardEditor as BoardEditorEntry,
  type IntakeForm,
  type PolledStore,
} from "@t3tools/client-runtime/relay/board";
import type { WorkflowScope } from "@t3tools/client-runtime/relay/workflow-session";
import type { Board, BoardCardSummary, BoardSnapshot } from "@t3tools/contracts/boards";
import { useEffect, type ReactNode } from "react";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { workflowVmModelState } from "../settings/workflowModels";
import { Button } from "../ui/button";
import { Spinner } from "../ui/spinner";
import { WorkflowAlert } from "../workflows/WorkflowAlert";
import { BASE_BRANCH_FIELDS, BoardBaseBranch } from "./BoardBaseBranch";
import type { BoardCall } from "./boardHooks";
import { BoardSaveBar, useBoardSave, type SaveProblem } from "./BoardSaveBar";
import { intakeField } from "./IntakePickers";
import { useBoardIntake, type BoardIntake } from "./intakeNames";
import { BoardMap, INTAKE_NODE, type SelectSettings, type SettingsSelection } from "./BoardMap";
import { stageField } from "./BoardMapStageMenu";
import { openCardCounts } from "./BoardMapNodes";
import { StageFlow } from "./StageFlow";
import { stageDefinition } from "./stageSteps";
import { useFieldFocus, type RegisterField } from "./useFieldFocus";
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
  const showIntake = (field: keyof IntakeForm) =>
    void onSelect({ node: INTAKE_NODE }).then(() =>
      fields.requestFocus(intakeField(field), INTAKE_NODE),
    );
  const selected = resolvedSelection(draft, selection);
  const returnFocus = (...nodes: ReadonlyArray<HTMLElement>) =>
    fields.requestFocus(
      ...nodes,
      ...(selected.stageId ? [stageField(selected.stageId, "select")] : []),
      INTAKE_NODE,
    );
  return { selected, select, showProblem, showIntake, returnFocus };
}

function saveProblemOf(
  boardProblem: BoardDraftProblem | null,
  intakeProblem: ReturnType<typeof useBoardSave>["intakeProblem"],
  showProblem: (problem: BoardDraftProblem) => void,
  showIntake: (field: keyof IntakeForm) => void,
): SaveProblem | null {
  if (boardProblem)
    return {
      message: boardProblem.message,
      show: boardProblem.stageId || boardProblem.field ? () => showProblem(boardProblem) : null,
    };
  return intakeProblem
    ? { message: intakeProblem.message, show: () => showIntake(intakeProblem.field) }
    : null;
}

type BoardEditorProps = {
  scope: WorkflowScope;
  call: BoardCall;
  store: PolledStore<BoardSnapshot>;
  board: Board;
  cards: ReadonlyArray<BoardCardSummary>;
  selection: SettingsSelection;
  onSelect: SelectSettings;
  intakeGrantAvailable: (grantId: string) => boolean;
  renderIntake: (
    landing: { draft: BoardDraft; disabled: boolean; onChange: (draft: BoardDraft) => void },
    registerField: RegisterField,
    intake: BoardIntake,
  ) => ReactNode;
};

export function BoardEditor(props: BoardEditorProps) {
  const { scope, call, board, cards, selection, onSelect, renderIntake } = props;
  const vmModels = useVmModels(call, scope.repositoryId);
  const { entry, change } = useBoardEditorEntry(scope, board);
  const fields = useFieldFocus();
  const intake = useBoardIntake(scope, board);
  const saveState = useBoardSave({ ...props, entry, change });
  if (!entry) return <Spinner />;
  const { draft } = entry;
  const { saving } = saveState;
  const problem = draftProblem(draft, vmModels);
  const boardDirty = boardEditorDirty(entry);
  const shownProblem = boardDirty && !entry.latest && !entry.error ? problem : null;
  const actions = selectionActions(draft, selection, onSelect, fields);
  const edit = (next: BoardDraft) =>
    change((current) => ({ ...current, draft: next, error: null }));
  const saveProblem = saveProblemOf(
    boardDirty && !entry.saving ? problem : null,
    saveState.intakeProblem,
    actions.showProblem,
    actions.showIntake,
  );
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
          intakeMatch={intake.match}
          selectedNode={actions.selected.node}
          problemStageId={shownProblem?.stageId ?? null}
          onSelect={(node) => onSelect({ node })}
        />
      </div>
      <BoardForm
        entry={entry}
        change={change}
        vmModels={vmModels}
        saveState={saveState}
        problem={saveProblem}
        returnFocus={actions.returnFocus}
      >
        {actions.selected.node === INTAKE_NODE ? (
          renderIntake({ draft, disabled: saving, onChange: edit }, fields.registerField, intake)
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
  entry,
  change,
  vmModels,
  saveState,
  problem,
  returnFocus,
  children,
}: {
  entry: BoardEditorEntry;
  change: ReturnType<typeof useBoardEditorEntry>["change"];
  vmModels: VmModels;
  saveState: ReturnType<typeof useBoardSave>;
  problem: SaveProblem | null;
  returnFocus: (...nodes: ReadonlyArray<HTMLElement>) => void;
  children: ReactNode;
}) {
  const { saving, parts } = saveState;
  return (
    <form
      noValidate
      className="flex flex-col gap-4"
      onSubmit={(event) => {
        event.preventDefault();
        if (saving || problem || parts.length === 0) return;
        const doc = event.currentTarget.ownerDocument;
        const focused = doc.activeElement;
        void saveState.save().then(() => {
          if (doc.activeElement !== doc.body) return;
          returnFocus(...(focused instanceof HTMLElement ? [focused] : []));
        });
      }}
    >
      <StaleBoard
        entry={entry}
        onReload={(keep) => change((current) => reloadBoardEditor(current, keep))}
      />
      <VmModelsError models={vmModels} />
      {children}
      <BoardSaveBar
        parts={parts}
        saving={saving}
        problem={problem}
        error={saveState.error}
        notice={saveState.notice}
        onDiscard={() => {
          saveState.discard();
          returnFocus();
        }}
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

function StaleBoard({
  entry,
  onReload,
}: {
  entry: BoardEditorEntry;
  onReload: (keepEdits: boolean) => void;
}) {
  if (!entry.latest) return null;
  return (
    <WorkflowAlert
      title="This board changed since you started editing"
      variant="warning"
      actions={
        <>
          <Button size="sm" onClick={() => onReload(true)}>
            Reload and keep my edits
          </Button>
          <Button size="sm" variant="outline" onClick={() => onReload(false)}>
            Reload and discard my edits
          </Button>
        </>
      }
    >
      Keeping your edits puts them on top of the latest board, so saving again replaces the other
      changes with yours.
    </WorkflowAlert>
  );
}

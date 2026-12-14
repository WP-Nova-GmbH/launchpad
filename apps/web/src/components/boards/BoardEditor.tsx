import {
  boardDraftProblem,
  boardEditorDirty,
  changedBoard,
  reloadBoardEditor,
  setBaseBranch,
  type BoardDraft,
  type BoardDraftProblem,
  type BoardEditor as BoardEditorEntry,
  type IntakeForm,
  type PolledStore,
} from "@t3tools/client-runtime/relay/board";
import type { WorkflowScope } from "@t3tools/client-runtime/relay/workflow-session";
import type { Board, BoardCardSummary, BoardSnapshot, BoardStage } from "@t3tools/contracts/boards";
import type { ReactNode } from "react";
import { workflowVmModelState } from "../settings/workflowModels";
import { Button } from "../ui/button";
import { Spinner } from "../ui/spinner";
import { WorkflowAlert } from "../workflows/WorkflowAlert";
import { BoardBaseBranch } from "./BoardBaseBranch";
import type { BoardCall } from "./boardHooks";
import { BoardSaveBar, useBoardSave } from "./BoardSaveBar";
import { useBoardEditorEntry, type BoardEditorChange } from "./editorEntries";
import { useBoardIntake, type BoardIntake } from "./intakeNames";
import { BoardMap } from "./BoardMap";
import {
  BASE_BRANCH_FIELDS,
  INTAKE_NODE_FIELD,
  intakeField,
  stageField,
  stepField,
} from "./fieldKeys";
import { saveProblemOf, type SaveProblem } from "./saveProblem";
import { StageFlow } from "./StageFlow";
import { stageDefinition } from "./stageSteps";
import {
  INTAKE_NODE,
  resolvedSelection,
  type SelectSettings,
  type SettingsSelection,
} from "./settingsSelection";
import { useFieldFocus, type FieldFocus } from "./useFieldFocus";
import { useVmModels, VmModelsError, type VmModels } from "./vmModels";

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
  return stepId ? [stepField(stepId, "model"), stepField(stepId, "title"), stage] : [stage];
};

function openCardCounts(cards: ReadonlyArray<BoardCardSummary>) {
  const counts = new Map<string, number>();
  for (const card of cards)
    if (card.state === "open") counts.set(card.stageId, (counts.get(card.stageId) ?? 0) + 1);
  return counts;
}

type Selection = { readonly stageId: string | null; readonly stepId: string | null };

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
      fields.requestFocus(intakeField(field), INTAKE_NODE_FIELD),
    );
  const selected = resolvedSelection(draft, selection);
  const returnFocus = (...nodes: ReadonlyArray<HTMLElement>) =>
    fields.requestFocus(
      ...nodes,
      ...(selected.stage ? [stageField(selected.stage.stageId, "select")] : []),
      INTAKE_NODE_FIELD,
    );
  return { selected, select, showProblem, showIntake, returnFocus };
}

type BoardEditorProps = {
  scope: WorkflowScope;
  call: BoardCall;
  store: PolledStore<BoardSnapshot>;
  board: Board;
  cards: ReadonlyArray<BoardCardSummary>;
  selection: SettingsSelection;
  onSelect: SelectSettings;
  intake: {
    grantAvailable: (grantId: string) => boolean;
    render: (frame: {
      landing: { draft: BoardDraft; disabled: boolean; onChange: (draft: BoardDraft) => void };
      fields: FieldFocus;
      intake: BoardIntake;
    }) => ReactNode;
  };
};

export function BoardEditor(props: BoardEditorProps) {
  const { scope, call, board, cards, selection, onSelect } = props;
  const vmModels = useVmModels(call, scope.repositoryId);
  const { entry, change } = useBoardEditorEntry(scope, board);
  const fields = useFieldFocus();
  const intake = useBoardIntake(scope, board);
  const saveState = useBoardSave({
    ...props,
    intakeGrantAvailable: props.intake.grantAvailable,
    entry,
    change,
  });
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
    { problem: !entry.saving && changedBoard(entry) ? problem : null, changed: boardDirty },
    saveState.intakeProblem,
    { problem: actions.showProblem, intake: actions.showIntake },
  );
  const openCards = openCardCounts(cards);
  const shared = { draft, openCards, disabled: saving, fields, onChange: edit };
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
        {actions.selected.stage ? (
          <StagePanel
            {...shared}
            organizationId={scope.organizationId}
            problem={shownProblem}
            vmModels={vmModels}
            stage={actions.selected.stage}
            stepId={actions.selected.stepId}
            onSelect={actions.select}
          />
        ) : (
          props.intake.render({
            landing: { draft, disabled: saving, onChange: edit },
            fields,
            intake,
          })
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
  change: BoardEditorChange;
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
        if (saving || problem?.blocksSave || parts.length === 0) return;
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
        onReload={(keep) => {
          change((current) => reloadBoardEditor(current, keep));
          returnFocus();
        }}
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
  openCards,
  problem,
  vmModels,
  stage,
  stepId,
  disabled,
  fields,
  onSelect,
  onChange,
}: {
  organizationId: string;
  draft: BoardDraft;
  openCards: ReadonlyMap<string, number>;
  problem: BoardDraftProblem | null;
  vmModels: VmModels;
  stage: BoardStage;
  stepId: string | null;
  disabled: boolean;
  fields: FieldFocus;
  onSelect: (selection: Selection) => Promise<void>;
  onChange: (draft: BoardDraft) => void;
}) {
  return (
    <StageFlow
      key={stage.stageId}
      organizationId={organizationId}
      stage={stage}
      selectedStepId={stepId}
      problem={problem?.stageId === stage.stageId ? problem : null}
      vmModels={vmModels}
      edit={{
        draft,
        openCards: openCards.get(stage.stageId) ?? 0,
        disabled,
        selected: true,
        ...fields,
        onSelect: (stageId) => onSelect({ stageId, stepId: null }),
        onChange,
      }}
      onSelectStep={(stepId) => onSelect({ stageId: stage.stageId, stepId })}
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
          <Button size="sm" disabled={entry.saving} onClick={() => onReload(true)}>
            Reload and keep my edits
          </Button>
          <Button
            size="sm"
            variant="outline"
            disabled={entry.saving}
            onClick={() => onReload(false)}
          >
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

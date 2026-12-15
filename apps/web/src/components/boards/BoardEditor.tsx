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
  type IntakeFormProblem,
  type PolledStore,
} from "@t3tools/client-runtime/relay/board";
import type { WorkflowScope } from "@t3tools/client-runtime/relay/workflow-session";
import type { Board, BoardCardSummary, BoardSnapshot } from "@t3tools/contracts/boards";
import type { ComponentProps, ReactNode } from "react";
import { workflowVmModelState } from "../settings/workflowModels";
import { Button } from "../ui/button";
import { Spinner } from "../ui/spinner";
import { WorkflowAlert } from "../workflows/WorkflowAlert";
import { BoardBaseBranch } from "./BoardBaseBranch";
import { BoardIntakeSettings } from "./BoardIntakeSettings";
import type { BoardCall } from "./boardHooks";
import { BoardSaveBar, useBoardSave } from "./BoardSaveBar";
import { useBoardEditorEntry, type BoardEditorChange } from "./editorEntries";
import { useBoardIntake } from "./intakeNames";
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
  resolvedSelection,
  type SelectSettings,
  type SettingsSelection,
} from "./settingsSelection";
import { useFieldFocus, type FieldFocus } from "./useFieldFocus";
import { useVmModels, VmModelsError, type VmModels } from "./vmModels";

type IntakeSettingsProps = ComponentProps<typeof BoardIntakeSettings>;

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
  if (field === "stageName") return [stageField(stageId, "name"), stage];
  if (!stepId) return [stage];
  const names = field ? [field, "title"] : ["rework", "repair", "repair-warning", "model", "title"];
  return [...names.map((name) => stepField(stepId, name)), stage];
};

function openCardCounts(cards: ReadonlyArray<BoardCardSummary>) {
  const counts = new Map<string, number>();
  for (const card of cards)
    if (card.state === "open") counts.set(card.stageId, (counts.get(card.stageId) ?? 0) + 1);
  return counts;
}

const grantAvailable =
  ({ snapshot, grants }: IntakeSettingsProps["sources"]) =>
  (grantId: string) =>
    !snapshot || grants.some(({ grant }) => grant.grantId === grantId);

function selectionActions(
  draft: BoardDraft,
  selection: SettingsSelection,
  onSelect: SelectSettings,
  fields: FieldFocus,
) {
  const selectStage = (stageId: string, stepId: string | null = null) =>
    onSelect({ kind: "stage", stageId, stepId });
  const showProblem = (shown: BoardDraftProblem) => {
    const focus = () => fields.requestFocus(...problemFields(shown));
    if (!shown.stageId) return focus();
    void selectStage(shown.stageId, shown.stepId).then(focus);
  };
  const showIntake = (field: keyof IntakeForm) =>
    void onSelect({ kind: "intake" }).then(() =>
      fields.requestFocus(intakeField(field), INTAKE_NODE_FIELD),
    );
  const selected = resolvedSelection(draft, selection);
  const returnFocus = (...nodes: ReadonlyArray<HTMLElement>) =>
    fields.requestFocus(
      ...nodes,
      ...(selected.stage ? [stageField(selected.stage.stageId, "select")] : []),
      INTAKE_NODE_FIELD,
    );
  return { selected, selectStage, showProblem, showIntake, returnFocus };
}

function editorProblems(
  entry: BoardEditorEntry,
  models: VmModels,
  intakeProblem: IntakeFormProblem | null,
  actions: ReturnType<typeof selectionActions>,
) {
  const problem = draftProblem(entry.draft, models);
  const changed = boardEditorDirty(entry);
  return {
    shown: changed && !entry.latest && !entry.error ? problem : null,
    save: saveProblemOf(
      { problem: !entry.saving && changedBoard(entry) ? problem : null, changed },
      intakeProblem,
      { problem: actions.showProblem, intake: actions.showIntake },
    ),
  };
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
    sources: IntakeSettingsProps["sources"];
    heading: IntakeSettingsProps["frame"]["heading"];
  };
};

export function BoardEditor(props: BoardEditorProps) {
  const { scope, call, board, cards, selection, onSelect } = props;
  const vmModels = useVmModels(call, scope.repositoryId);
  const { entry, change } = useBoardEditorEntry(scope, board);
  const fields = useFieldFocus();
  const intakeGrantAvailable = grantAvailable(props.intake.sources);
  const intake = useBoardIntake(scope, board, intakeGrantAvailable);
  const saveState = useBoardSave({ ...props, intakeGrantAvailable, entry, change });
  if (!entry) return <Spinner />;
  const { draft } = entry;
  const actions = selectionActions(draft, selection, onSelect, fields);
  const problems = editorProblems(entry, vmModels, saveState.intakeProblem, actions);
  const { stage, stepId } = actions.selected;
  const openCards = openCardCounts(cards);
  const editing = {
    draft,
    disabled: saveState.saving,
    onChange: (next: BoardDraft) => change((current) => ({ ...current, draft: next, error: null })),
  };
  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-col gap-2">
        <BoardBaseBranch
          baseBranch={draft.baseBranch}
          disabled={editing.disabled}
          registerField={fields.registerField}
          onChange={(branch) => editing.onChange(setBaseBranch(draft, branch))}
        />
        <BoardMap
          {...editing}
          openCards={openCards}
          fields={fields}
          intakeStatus={intake.status}
          intakeMatch={intake.match}
          selectedStageId={stage?.stageId ?? null}
          problemStageId={problems.shown?.stageId ?? null}
          onSelect={onSelect}
        />
      </div>
      <BoardForm
        entry={entry}
        change={change}
        vmModels={vmModels}
        saveState={saveState}
        problem={problems.save}
        returnFocus={actions.returnFocus}
      >
        {stage ? (
          <StageFlow
            key={stage.stageId}
            organizationId={scope.organizationId}
            stage={stage}
            selectedStepId={stepId}
            problem={problems.shown?.stageId === stage.stageId ? problems.shown : null}
            vmModels={vmModels}
            edit={{
              ...editing,
              ...fields,
              openCards: openCards.get(stage.stageId) ?? 0,
              selected: true,
              onSelect: actions.selectStage,
            }}
            onSelectStep={(next) => actions.selectStage(stage.stageId, next)}
          />
        ) : (
          <BoardIntakeSettings
            frame={{ scope, landing: editing, fields, intake, heading: props.intake.heading }}
            board={board}
            sources={props.intake.sources}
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
        shownNotice={saveState.shownNotice}
        onDiscard={() => {
          saveState.discard();
          returnFocus();
        }}
      />
    </form>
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

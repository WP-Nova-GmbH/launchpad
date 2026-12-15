import {
  describeStage,
  renameStage,
  newStep,
  setStageSteps,
  stageDisplayName,
  type BoardDraftProblem,
  type StepKind,
} from "@t3tools/client-runtime/relay/board";
import { BOARD_STAGE_DESCRIPTION_LIMIT, type BoardStage } from "@t3tools/contracts/boards";
import {
  WORKFLOW_MAX_STEPS,
  type WorkflowDefinition,
  type WorkflowStep,
} from "@t3tools/contracts/workflows";
import { useId } from "react";
import { randomUUID } from "../../lib/utils";
import { Badge } from "../ui/badge";
import {
  WorkflowStepEditor,
  useWorkflowEditorModels,
  type StepMenuFocus,
} from "../workflows/WorkflowStepEditor";
import {
  BoardMapStageMenu,
  cardCount,
  type StageEdit,
  type StageMenuProps,
} from "./BoardMapStageMenu";
import { stageField, stepField } from "./fieldKeys";
import styles from "./stageFlow.module.css";
import { StageExits } from "./StageExits";
import { FlowSteps } from "./StageFlowSteps";
import { stageDefinition } from "./stageSteps";
import type { RegisterField } from "./useFieldFocus";
import type { VmModels } from "./vmModels";

type SelectStep = (stepId: string | null) => Promise<void>;

function stageStepActions(stage: BoardStage, edit: StageEdit, onSelectStep: SelectStep) {
  const { draft, requestFocus, onChange } = edit;
  const setSteps = (steps: ReadonlyArray<WorkflowStep>) =>
    onChange(setStageSteps(draft, stage.stageId, steps));
  const insert = (kind: StepKind, index = stage.steps.length) => {
    if (stage.steps.length >= WORKFLOW_MAX_STEPS) return;
    const step = newStep(kind, randomUUID());
    setSteps([...stage.steps.slice(0, index), step, ...stage.steps.slice(index)]);
    void onSelectStep(step.id).then(() => requestFocus(stepField(step.id, "title")));
  };
  const remove = (step: WorkflowStep): StepMenuFocus => {
    const index = stage.steps.indexOf(step);
    const next = stage.steps[index + 1] ?? stage.steps[index - 1] ?? null;
    setSteps(stage.steps.filter((entry) => entry.id !== step.id));
    void onSelectStep(next?.id ?? null).then(() =>
      requestFocus(
        ...(next ? [stepField(next.id, "title")] : []),
        stageField(stage.stageId, "add-step"),
      ),
    );
    return "handed-off";
  };
  const move = (step: WorkflowStep, offset: -1 | 1): StepMenuFocus => {
    const index = stage.steps.indexOf(step);
    const target = index + offset;
    if (index < 0 || target < 0 || target >= stage.steps.length) return "back-to-trigger";
    const steps = stage.steps.filter((entry) => entry.id !== step.id);
    steps.splice(target, 0, step);
    setSteps(steps);
    return "back-to-trigger";
  };
  const close = (step: WorkflowStep) =>
    void onSelectStep(null).then(() => requestFocus(stepField(step.id, "node")));
  return { setSteps, insert, remove, move, close };
}

const DESCRIPTION_COUNTER_FROM = BOARD_STAGE_DESCRIPTION_LIMIT - 100;

function StageHeader({ stage, edit }: { stage: BoardStage; edit: StageMenuProps }) {
  const id = useId();
  const { draft, disabled, openCards, registerField, onChange } = edit;
  const counted = stage.description.length >= DESCRIPTION_COUNTER_FROM;
  return (
    <header className={styles.header}>
      <div className="grid min-w-0 flex-1 gap-0.5">
        <input
          className={styles.name}
          aria-label="Stage name"
          ref={(node) => registerField(stageField(stage.stageId, "name"), node)}
          placeholder="Untitled stage"
          value={stage.name}
          maxLength={120}
          disabled={disabled}
          onChange={(event) => onChange(renameStage(draft, stage.stageId, event.target.value))}
        />
        <textarea
          className={styles.description}
          aria-label="When cards belong here"
          placeholder="Describe when cards belong here"
          rows={1}
          value={stage.description}
          maxLength={BOARD_STAGE_DESCRIPTION_LIMIT}
          aria-describedby={counted ? `${id}-count` : undefined}
          disabled={disabled}
          onChange={(event) => onChange(describeStage(draft, stage.stageId, event.target.value))}
        />
        {counted ? (
          <p id={`${id}-count`} className="text-muted-foreground text-xs tabular-nums">
            {stage.description.length}/{BOARD_STAGE_DESCRIPTION_LIMIT} characters
          </p>
        ) : null}
      </div>
      <div className="flex items-center gap-1">
        <Badge variant="outline" size="sm">
          {cardCount(openCards)}
        </Badge>
        <BoardMapStageMenu stageId={stage.stageId} {...edit} />
      </div>
    </header>
  );
}

function StageInspector({
  organizationId,
  stage,
  selected,
  definition,
  models,
  vmModels,
  disabled,
  steps,
  registerField,
}: {
  organizationId: string;
  stage: BoardStage;
  selected: WorkflowStep | undefined;
  definition: WorkflowDefinition;
  models: ReturnType<typeof useWorkflowEditorModels>;
  vmModels: Pick<VmModels, "catalog" | "loading">;
  disabled: boolean;
  steps: ReturnType<typeof stageStepActions>;
  registerField: RegisterField;
}) {
  if (!selected)
    return (
      <p className={styles.inspectorEmpty}>
        {stage.steps.length === 0
          ? "Add a first step to start work when a card arrives here."
          : `Each card that arrives here runs ${stage.steps.length === 1 ? "this stage's step" : `this stage's ${stage.steps.length} steps`} in its VM. Select a step to edit it.`}
      </p>
    );
  return (
    <div className="min-w-0 rounded-xl border">
      <WorkflowStepEditor
        key={selected.id}
        organizationId={organizationId}
        definition={definition}
        selectedId={selected.id}
        models={models}
        vmModels={vmModels.catalog}
        disabled={disabled}
        close={() => steps.close(selected)}
        insertPushBranch={() => steps.insert("push", stage.steps.indexOf(selected))}
        registerField={(field, node) => registerField(stepField(selected.id, field), node)}
        change={steps.setSteps}
        onRequestRemove={steps.remove}
        onRequestMove={steps.move}
      />
    </div>
  );
}

export function StageFlow({
  organizationId,
  stage,
  selectedStepId,
  problem,
  vmModels,
  edit,
  onSelectStep,
}: {
  organizationId: string;
  stage: BoardStage;
  selectedStepId: string | null;
  problem: BoardDraftProblem | null;
  vmModels: Pick<VmModels, "catalog" | "loading">;
  edit: StageMenuProps;
  onSelectStep: SelectStep;
}) {
  const { draft, disabled, registerField } = edit;
  const definition = stageDefinition(stage, draft.baseBranch);
  const models = useWorkflowEditorModels(definition, vmModels.catalog, vmModels.loading);
  const steps = stageStepActions(stage, edit, onSelectStep);
  const selected = stage.steps.find((step) => step.id === selectedStepId);
  const warningFor = (step: WorkflowStep) =>
    (problem?.stepId === step.id ? problem.message : undefined) ??
    models.issues.find((issue) => issue.stepId === step.id)?.detail;
  return (
    <div className="grid items-start gap-4 lg:grid-cols-[minmax(0,1fr)_minmax(20rem,26rem)]">
      <section className={styles.panel} aria-label={`${stageDisplayName(stage.name)} flow`}>
        <StageHeader stage={stage} edit={edit} />
        <div className={styles.canvas}>
          <p className={styles.start}>When a card enters {stageDisplayName(stage.name)}</p>
          <FlowSteps
            steps={stage.steps}
            selectedStepId={selectedStepId}
            warningFor={warningFor}
            models={models}
            disabled={disabled}
            registerAddStep={(node) => registerField(stageField(stage.stageId, "add-step"), node)}
            registerStep={(stepId, node) => registerField(stepField(stepId, "node"), node)}
            onSelectStep={(stepId) => void onSelectStep(stepId)}
            onInsert={steps.insert}
            onReorder={steps.setSteps}
          />
          {stage.steps.length >= WORKFLOW_MAX_STEPS ? (
            <p className={styles.limit}>A stage holds {WORKFLOW_MAX_STEPS} steps at most.</p>
          ) : null}
          {stage.steps.length > 0 ? <StageExits stage={stage} edit={edit} /> : null}
        </div>
      </section>
      <StageInspector
        organizationId={organizationId}
        stage={stage}
        selected={selected}
        definition={definition}
        models={models}
        vmModels={vmModels}
        disabled={disabled}
        steps={steps}
        registerField={registerField}
      />
    </div>
  );
}

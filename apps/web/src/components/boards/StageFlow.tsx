import {
  describeStage,
  renameStage,
  setDefaultRoute,
  setStageRoutes,
  setStageSteps,
  type BoardDraft,
  type BoardDraftProblem,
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
import { Checkbox } from "../ui/checkbox";
import { Label } from "../ui/label";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { WorkflowStepEditor, useWorkflowEditorModels } from "../workflows/WorkflowStepEditor";
import { BoardMapStageMenu, cardCount, type StageMenuProps } from "./BoardMapStageMenu";
import styles from "./stageFlow.module.css";
import { FlowSteps } from "./StageFlowSteps";
import { newStep, stageDefinition, type StepKind } from "./stageSteps";
import type { RegisterField } from "./useFieldFocus";
import type { VmModels } from "./vmModels";

type SelectStep = (stepId: string | null) => Promise<void>;

function stageStepActions(stage: BoardStage, menu: StageMenuProps, onSelectStep: SelectStep) {
  const { draft, requestFocus, onChange } = menu;
  const setSteps = (steps: ReadonlyArray<WorkflowStep>) =>
    onChange(setStageSteps(draft, stage.stageId, steps));
  const insert = (kind: StepKind, index = stage.steps.length) => {
    if (stage.steps.length >= WORKFLOW_MAX_STEPS) return;
    const step = newStep(kind, randomUUID());
    setSteps([...stage.steps.slice(0, index), step, ...stage.steps.slice(index)]);
    void onSelectStep(step.id).then(() => requestFocus(`step:${step.id}:title`));
  };
  const remove = (step: WorkflowStep) => {
    const index = stage.steps.indexOf(step);
    const next = stage.steps[index + 1] ?? stage.steps[index - 1] ?? null;
    setSteps(stage.steps.filter((entry) => entry.id !== step.id));
    void onSelectStep(next?.id ?? null).then(() =>
      requestFocus(...(next ? [`step:${next.id}:title`] : []), `stage:${stage.stageId}:add-step`),
    );
    return true;
  };
  const move = (step: WorkflowStep, offset: -1 | 1) => {
    const index = stage.steps.indexOf(step);
    const target = index + offset;
    if (index < 0 || target < 0 || target >= stage.steps.length) return false;
    const steps = stage.steps.filter((entry) => entry.id !== step.id);
    steps.splice(target, 0, step);
    setSteps(steps);
    return false;
  };
  return { setSteps, insert, remove, move };
}

const DESCRIPTION_COUNTER_FROM = BOARD_STAGE_DESCRIPTION_LIMIT - 100;

function StageHeader({ stage, menu }: { stage: BoardStage; menu: StageMenuProps }) {
  const id = useId();
  const { draft, disabled, openCards, onChange } = menu;
  const counted = stage.description.length >= DESCRIPTION_COUNTER_FROM;
  return (
    <header className={styles.header}>
      <div className="grid min-w-0 flex-1 gap-0.5">
        <input
          className={styles.name}
          aria-label="Stage name"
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
        <BoardMapStageMenu stageId={stage.stageId} {...menu} />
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
  onSelectStep,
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
  onSelectStep: SelectStep;
}) {
  if (!selected)
    return (
      <p className={styles.inspectorEmpty}>
        {stage.steps.length === 0
          ? "Add a first step to start work when a card arrives here."
          : "Select a step to edit it."}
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
        close={() => void onSelectStep(null)}
        insertPushBranch={() => steps.insert("push", stage.steps.indexOf(selected))}
        registerField={(field, node) => registerField(`step:${selected.id}:${field}`, node)}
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
  menu,
  onSelectStep,
}: {
  organizationId: string;
  stage: BoardStage;
  selectedStepId: string | null;
  problem: BoardDraftProblem | null;
  vmModels: Pick<VmModels, "catalog" | "loading">;
  menu: StageMenuProps;
  onSelectStep: SelectStep;
}) {
  const { draft, disabled, registerField, onChange } = menu;
  const definition = stageDefinition(stage, draft.baseBranch);
  const models = useWorkflowEditorModels(definition, vmModels.catalog, vmModels.loading);
  const steps = stageStepActions(stage, menu, onSelectStep);
  const selected = stage.steps.find((step) => step.id === selectedStepId);
  const warningFor = (step: WorkflowStep) =>
    (problem?.stepId === step.id ? problem.message : undefined) ??
    models.issues.find((issue) => issue.stepId === step.id)?.detail;
  return (
    <div className="grid items-start gap-4 lg:grid-cols-[minmax(0,1fr)_minmax(20rem,26rem)]">
      <section
        className={styles.panel}
        aria-label={`${stage.name.trim() || "Untitled stage"} flow`}
      >
        <StageHeader stage={stage} menu={menu} />
        <div className={styles.canvas}>
          <p className={styles.start}>When a card enters {stage.name.trim() || "this stage"}</p>
          <FlowSteps
            steps={stage.steps}
            selectedStepId={selectedStepId}
            warningFor={warningFor}
            models={models}
            disabled={disabled}
            registerAddStep={(node) => registerField(`stage:${stage.stageId}:add-step`, node)}
            onSelectStep={(stepId) => void onSelectStep(stepId)}
            onInsert={steps.insert}
            onReorder={steps.setSteps}
          />
          {stage.steps.length >= WORKFLOW_MAX_STEPS ? (
            <p className={styles.limit}>A stage holds {WORKFLOW_MAX_STEPS} steps at most.</p>
          ) : null}
          <div className={styles.exits}>
            <StageRoutes draft={draft} stage={stage} disabled={disabled} onChange={onChange} />
          </div>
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
        onSelectStep={onSelectStep}
      />
    </div>
  );
}

function StageRoutes({
  draft,
  stage,
  disabled,
  onChange,
}: {
  draft: BoardDraft;
  stage: BoardStage;
  disabled: boolean;
  onChange: (draft: BoardDraft) => void;
}) {
  const id = useId();
  const others = draft.stages.filter((other) => other.stageId !== stage.stageId);
  const holding = stage.steps.length === 0;
  const names = new Map(draft.stages.map((entry) => [entry.stageId, entry.name]));
  return (
    <fieldset className="flex flex-col gap-2" disabled={disabled || holding}>
      <legend className="text-sm font-medium">Routes</legend>
      <p className="text-xs text-muted-foreground">
        {holding
          ? "Add a step to let agents send cards on. People can move cards to any stage."
          : "Where an agent may send a card next. People can still move cards to any stage."}
      </p>
      <div className="flex flex-col gap-1.5">
        {others.map((other) => (
          <label key={other.stageId} className="flex cursor-pointer items-center gap-2 text-sm">
            <Checkbox
              checked={!holding && stage.routes.includes(other.stageId)}
              disabled={disabled || holding}
              onCheckedChange={(checked) =>
                onChange(
                  setStageRoutes(
                    draft,
                    stage.stageId,
                    checked
                      ? [...stage.routes, other.stageId]
                      : stage.routes.filter((route) => route !== other.stageId),
                  ),
                )
              }
            />
            {other.name || "Untitled stage"}
          </label>
        ))}
      </div>
      {!holding && stage.routes.length > 0 ? (
        <div className="grid gap-1.5">
          <Label id={`${id}-default`}>Default route</Label>
          <Select
            value={stage.defaultRoute ?? ""}
            onValueChange={(value) => {
              if (typeof value === "string" && value)
                onChange(setDefaultRoute(draft, stage.stageId, value));
            }}
          >
            <SelectTrigger aria-labelledby={`${id}-default`}>
              <SelectValue>
                {names.get(stage.defaultRoute ?? "") ?? "Choose a default route"}
              </SelectValue>
            </SelectTrigger>
            <SelectPopup>
              {stage.routes.map((route) => (
                <SelectItem key={route} value={route}>
                  {names.get(route) ?? route}
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
        </div>
      ) : null}
    </fieldset>
  );
}

import { DndContext, KeyboardSensor, PointerSensor, useSensor, useSensors } from "@dnd-kit/core";
import { restrictToVerticalAxis } from "@dnd-kit/modifiers";
import {
  arrayMove,
  SortableContext,
  sortableKeyboardCoordinates,
  useSortable,
  verticalListSortingStrategy,
} from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import { stepDisplayName } from "@t3tools/client-runtime/relay/board";
import {
  isAutomaticWorkflowStep,
  WORKFLOW_MAX_STEPS,
  workflowZones,
  type WorkflowStep,
} from "@t3tools/contracts/workflows";
import { GripVerticalIcon, TriangleAlertIcon } from "lucide-react";
import { Fragment, useId, type ReactNode } from "react";
import type { useWorkflowEditorModels } from "../workflows/WorkflowStepEditor";
import styles from "./stageFlow.module.css";
import { StageInsertMenu, stepKindIcons, stepKindOf } from "./StageInsertMenu";
import type { StepKind } from "./stageSteps";

type Models = ReturnType<typeof useWorkflowEditorModels>;

const zoneLabels = { agent: "Agent works", review: "You review", answer: "You answer" } as const;

function zoneKind(step: WorkflowStep) {
  if (isAutomaticWorkflowStep(step)) return "agent";
  return step.kind === "review" ? "review" : "answer";
}

const people = (role: "member" | "maintainer") =>
  role === "member" ? "repository members" : "maintainers";

function stepSummary(step: WorkflowStep, models: Models) {
  if (step.kind === "action")
    return step.action === "push" ? "Commit and push the branch" : "Open a pull request";
  if (step.kind === "agent") {
    const model = models.triggerLabel(step) ?? "Managed default";
    return step.conversation ? `Talks with ${people(step.conversation.role)} · ${model}` : model;
  }
  return `${step.kind === "review" ? "Reviewed" : "Answered"} by ${people(step.role)}`;
}

function StepNode({
  step,
  index,
  summary,
  warning,
  selected,
  disabled,
  buttonRef,
  onSelect,
}: {
  step: WorkflowStep;
  index: number;
  summary: string;
  warning: string | undefined;
  selected: boolean;
  disabled: boolean;
  buttonRef: (node: HTMLElement | null) => void;
  onSelect: () => void;
}) {
  const id = useId();
  const {
    setNodeRef,
    setActivatorNodeRef,
    attributes,
    listeners,
    transform,
    transition,
    isDragging,
  } = useSortable({ id: step.id, disabled });
  const kind = stepKindOf(step);
  const Icon = stepKindIcons[kind];
  const title = stepDisplayName(step.title);
  return (
    <div
      ref={setNodeRef}
      className={styles.node}
      data-kind={kind}
      data-dragging={isDragging || undefined}
      style={{ transform: CSS.Translate.toString(transform), transition }}
    >
      <button
        type="button"
        ref={buttonRef}
        className={styles.select}
        aria-pressed={selected}
        aria-label={`Step ${index + 1}: ${title}`}
        aria-describedby={warning ? `${id}-summary ${id}-warning` : `${id}-summary`}
        onClick={onSelect}
      >
        <span className={styles.icon}>
          <Icon aria-hidden />
        </span>
        <span className={styles.copy}>
          <strong>{title}</strong>
          <span id={`${id}-summary`}>{summary}</span>
        </span>
        {warning ? <TriangleAlertIcon aria-hidden className={styles.warning} /> : null}
      </button>
      {warning ? (
        <span id={`${id}-warning`} className="sr-only">
          {warning}
        </span>
      ) : null}
      <button
        type="button"
        ref={setActivatorNodeRef}
        className={styles.handle}
        disabled={disabled}
        aria-label={`Reorder ${title}`}
        {...attributes}
        {...listeners}
      >
        <GripVerticalIcon aria-hidden />
      </button>
    </div>
  );
}

type FlowStepsProps = {
  steps: ReadonlyArray<WorkflowStep>;
  selectedStepId: string | null;
  warningFor: (step: WorkflowStep) => string | undefined;
  models: Models;
  disabled: boolean;
  registerAddStep: (node: HTMLElement | null) => void;
  registerStep: (stepId: string, node: HTMLElement | null) => void;
  onSelectStep: (stepId: string) => void;
  onInsert: (kind: StepKind, index: number) => void;
  onReorder: (steps: ReadonlyArray<WorkflowStep>) => void;
};

export function FlowSteps(props: FlowStepsProps) {
  const { steps, disabled, registerAddStep, onInsert, onReorder } = props;
  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 6 } }),
    useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates }),
  );
  const full = disabled || steps.length >= WORKFLOW_MAX_STEPS;
  if (steps.length === 0)
    return (
      <>
        <div className={styles.slot} />
        <div className={styles.holding}>
          <p>People move cards on from here.</p>
          <StageInsertMenu
            steps={steps}
            afterId={null}
            disabled={disabled}
            label="Add a first step"
            first
            triggerRef={registerAddStep}
            onInsert={onInsert}
          />
        </div>
      </>
    );
  const insertAfter = (step: WorkflowStep | null) => (
    <div className={styles.slot}>
      <StageInsertMenu
        steps={steps}
        afterId={step?.id ?? null}
        disabled={full}
        label={step ? `Add a step after ${stepDisplayName(step.title)}` : "Add a first step"}
        triggerRef={step ? undefined : registerAddStep}
        onInsert={onInsert}
      />
    </div>
  );
  return (
    <DndContext
      sensors={sensors}
      modifiers={[restrictToVerticalAxis]}
      onDragEnd={({ active, over }) => {
        const from = steps.findIndex((step) => step.id === active.id);
        const to = steps.findIndex((step) => step.id === over?.id);
        if (from >= 0 && to >= 0 && from !== to) onReorder(arrayMove([...steps], from, to));
      }}
    >
      <SortableContext items={steps.map((step) => step.id)} strategy={verticalListSortingStrategy}>
        {insertAfter(null)}
        <FlowZones {...props} insertAfter={insertAfter} />
      </SortableContext>
    </DndContext>
  );
}

function FlowZones({
  steps,
  selectedStepId,
  warningFor,
  models,
  disabled,
  registerStep,
  onSelectStep,
  insertAfter,
}: FlowStepsProps & { insertAfter: (step: WorkflowStep) => ReactNode }) {
  return workflowZones(steps).map((zone) => {
    const [first] = zone;
    const last = zone.at(-1);
    if (!first || !last) return null;
    const kind = zoneKind(first);
    return (
      <Fragment key={first.id}>
        <section className={styles.zone} data-kind={kind} aria-label={zoneLabels[kind]}>
          <span className={styles.zoneLabel} aria-hidden>
            {zoneLabels[kind]}
          </span>
          {zone.map((step) => (
            <Fragment key={step.id}>
              <StepNode
                step={step}
                index={steps.indexOf(step)}
                summary={stepSummary(step, models)}
                warning={warningFor(step)}
                selected={step.id === selectedStepId}
                disabled={disabled}
                buttonRef={(node) => registerStep(step.id, node)}
                onSelect={() => onSelectStep(step.id)}
              />
              {step === last ? null : insertAfter(step)}
            </Fragment>
          ))}
        </section>
        {insertAfter(last)}
      </Fragment>
    );
  });
}

import {
  describeStage,
  renameStage,
  setDefaultRoute,
  setStageRoutes,
  setStageSteps,
  type BoardDraft,
} from "@t3tools/client-runtime/relay/board";
import {
  WORKFLOW_MAX_STEPS,
  type WorkflowDefinition,
  type WorkflowStep,
} from "@t3tools/contracts/workflows";
import { BOARD_STAGE_DESCRIPTION_LIMIT, type BoardStage } from "@t3tools/contracts/boards";
import { PlusIcon } from "lucide-react";
import { useId } from "react";
import { cn, randomUUID } from "../../lib/utils";
import { Button } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
import { Input } from "../ui/input";
import { Label } from "../ui/label";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "../ui/menu";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Textarea } from "../ui/textarea";
import { WorkflowStepEditor, useWorkflowEditorModels } from "../workflows/WorkflowStepEditor";
import type { RegisterField, RequestFocus } from "./useFieldFocus";
import type { VmModels } from "./vmModels";

type StepKind = "agent" | "conversation" | "input" | "review" | "push" | "open_pull_request";

const stepKinds: ReadonlyArray<{ kind: StepKind; label: string }> = [
  { kind: "agent", label: "Agent" },
  { kind: "conversation", label: "Conversation" },
  { kind: "input", label: "Human input" },
  { kind: "review", label: "Review" },
  { kind: "push", label: "Push branch" },
  { kind: "open_pull_request", label: "Open PR" },
];

function newStep(kind: StepKind, id: string): WorkflowStep {
  if (kind === "push" || kind === "open_pull_request")
    return {
      id,
      kind: "action",
      title: kind === "push" ? "Push branch" : "Open PR",
      action: kind === "push" ? "push" : "open_pull_request",
    };
  if (kind === "agent")
    return {
      id,
      kind,
      title: "Agent",
      instruction: "Implement the requested change and verify it.",
      modelSelection: null,
    };
  if (kind === "conversation")
    return {
      id,
      kind: "agent",
      title: "Conversation",
      instruction:
        "Interview the person about this issue until you both share a clear understanding of what to build.",
      modelSelection: null,
      conversation: { role: "member" },
    };
  if (kind === "input")
    return {
      id,
      kind,
      title: "Human input",
      question: "What should the agent know before continuing?",
      role: "member",
    };
  return { id, kind, title: "Review changes", role: "maintainer" };
}

export const stageDefinition = (
  stage: BoardStage,
  baseBranch: string | null,
): WorkflowDefinition => ({
  name: stage.name.trim() || "Stage",
  target: { kind: "vm", baseBranch },
  steps: stage.steps,
});

const stepKindLabel = (step: WorkflowStep) =>
  step.kind === "action"
    ? step.action === "push"
      ? "Push branch"
      : "Open PR"
    : step.kind === "agent"
      ? step.conversation
        ? "Conversation"
        : "Agent"
      : step.kind === "input"
        ? "Human input"
        : "Review";

function stageStepActions({
  draft,
  stage,
  requestFocus,
  onSelectStep,
  onChange,
}: {
  draft: BoardDraft;
  stage: BoardStage;
  requestFocus: RequestFocus;
  onSelectStep: (stepId: string | null) => void;
  onChange: (draft: BoardDraft) => void;
}) {
  const setSteps = (steps: ReadonlyArray<WorkflowStep>) =>
    onChange(setStageSteps(draft, stage.stageId, steps));
  const insert = (kind: StepKind, index = stage.steps.length) => {
    if (stage.steps.length >= WORKFLOW_MAX_STEPS) return;
    const step = newStep(kind, randomUUID());
    setSteps([...stage.steps.slice(0, index), step, ...stage.steps.slice(index)]);
    onSelectStep(step.id);
  };
  const remove = (step: WorkflowStep) => {
    const index = stage.steps.indexOf(step);
    const next = stage.steps[index + 1] ?? stage.steps[index - 1] ?? null;
    setSteps(stage.steps.filter((entry) => entry.id !== step.id));
    onSelectStep(next?.id ?? null);
    requestFocus(...(next ? [`step:${next.id}:title`] : []), `stage:${stage.stageId}:add-step`);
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

export function StageEditor({
  organizationId,
  draft,
  stage,
  selectedStepId,
  vmModels,
  disabled,
  registerField,
  requestFocus,
  onSelectStep,
  onChange,
}: {
  organizationId: string;
  draft: BoardDraft;
  stage: BoardStage;
  selectedStepId: string | null;
  vmModels: Pick<VmModels, "catalog" | "loading">;
  disabled: boolean;
  registerField: RegisterField;
  requestFocus: RequestFocus;
  onSelectStep: (stepId: string | null) => void;
  onChange: (draft: BoardDraft) => void;
}) {
  const definition = stageDefinition(stage, draft.baseBranch);
  const models = useWorkflowEditorModels(definition, vmModels.catalog, vmModels.loading);
  const selected = stage.steps.find((step) => step.id === selectedStepId);
  const steps = stageStepActions({ draft, stage, requestFocus, onSelectStep, onChange });
  return (
    <div className="flex min-w-0 flex-col gap-4">
      <StageIdentity draft={draft} stage={stage} disabled={disabled} onChange={onChange} />
      <StageSteps
        stage={stage}
        selectedStepId={selectedStepId}
        disabled={disabled}
        registerAddStep={(node) => registerField(`stage:${stage.stageId}:add-step`, node)}
        onSelect={onSelectStep}
        onInsert={(kind) => steps.insert(kind)}
      />
      {selected ? (
        <div className="rounded-lg border">
          <WorkflowStepEditor
            key={selected.id}
            organizationId={organizationId}
            definition={definition}
            selectedId={selected.id}
            models={models}
            vmModels={vmModels.catalog}
            disabled={disabled}
            close={() => onSelectStep(null)}
            insertPushBranch={() => steps.insert("push", stage.steps.indexOf(selected))}
            registerField={(field, node) => registerField(`step:${selected.id}:${field}`, node)}
            change={steps.setSteps}
            onRequestRemove={steps.remove}
            onRequestMove={steps.move}
          />
        </div>
      ) : null}
      <StageRoutes draft={draft} stage={stage} disabled={disabled} onChange={onChange} />
    </div>
  );
}

const DESCRIPTION_COUNTER_FROM = BOARD_STAGE_DESCRIPTION_LIMIT - 100;

function StageIdentity({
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
  const counted = stage.description.length >= DESCRIPTION_COUNTER_FROM;
  return (
    <>
      <div className="grid gap-1.5">
        <Label htmlFor={`${id}-name`}>Stage name</Label>
        <Input
          id={`${id}-name`}
          value={stage.name}
          maxLength={120}
          disabled={disabled}
          onChange={(event) => onChange(renameStage(draft, stage.stageId, event.target.value))}
        />
      </div>
      <div className="grid gap-1.5">
        <Label htmlFor={`${id}-description`}>When cards belong here</Label>
        <Textarea
          id={`${id}-description`}
          value={stage.description}
          maxLength={BOARD_STAGE_DESCRIPTION_LIMIT}
          aria-describedby={counted ? `${id}-description-count` : undefined}
          disabled={disabled}
          onChange={(event) => onChange(describeStage(draft, stage.stageId, event.target.value))}
        />
        {counted ? (
          <p
            id={`${id}-description-count`}
            className="justify-self-end text-xs text-muted-foreground tabular-nums"
          >
            {stage.description.length}/{BOARD_STAGE_DESCRIPTION_LIMIT} characters
          </p>
        ) : null}
      </div>
    </>
  );
}

function StageSteps({
  stage,
  selectedStepId,
  disabled,
  registerAddStep,
  onSelect,
  onInsert,
}: {
  stage: BoardStage;
  selectedStepId: string | null;
  disabled: boolean;
  registerAddStep: (node: HTMLElement | null) => void;
  onSelect: (stepId: string) => void;
  onInsert: (kind: StepKind) => void;
}) {
  return (
    <section aria-label="Steps" className="flex flex-col gap-2">
      <div className="flex items-center justify-between gap-2">
        <h3 className="text-sm font-medium">Steps</h3>
        <Menu>
          <MenuTrigger
            ref={registerAddStep}
            render={
              <Button
                size="xs"
                variant="outline"
                disabled={disabled || stage.steps.length >= WORKFLOW_MAX_STEPS}
              />
            }
          >
            <PlusIcon aria-hidden />
            Add step
          </MenuTrigger>
          <MenuPopup align="end">
            {stepKinds.map(({ kind, label }) => (
              <MenuItem key={kind} onClick={() => onInsert(kind)}>
                {label}
              </MenuItem>
            ))}
          </MenuPopup>
        </Menu>
      </div>
      {stage.steps.length === 0 ? (
        <p className="text-sm text-muted-foreground">
          No steps. Cards wait here until a person moves them.
        </p>
      ) : (
        <ol className="flex flex-col gap-1">
          {stage.steps.map((step, index) => (
            <li key={step.id}>
              <button
                type="button"
                aria-pressed={step.id === selectedStepId}
                onClick={() => onSelect(step.id)}
                className={cn(
                  "flex w-full cursor-pointer items-baseline gap-2 rounded-md border px-2.5 py-1.5 text-left text-sm hover:bg-accent/50 focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none",
                  step.id === selectedStepId && "border-ring bg-accent",
                )}
              >
                <span className="text-xs text-muted-foreground">{index + 1}</span>
                <span className="min-w-0 flex-1 truncate">{step.title}</span>
                <span className="text-xs text-muted-foreground">{stepKindLabel(step)}</span>
              </button>
            </li>
          ))}
        </ol>
      )}
    </section>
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

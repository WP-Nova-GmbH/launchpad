import { useSortable } from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import { stageDisplayName, stepStrip } from "@t3tools/client-runtime/relay/board";
import { BOARD_MAX_STAGES, type BoardStage } from "@t3tools/contracts/boards";
import { PlusIcon, TriangleAlertIcon } from "lucide-react";
import { useId } from "react";
import { LinearIcon } from "../Icons";
import { Badge } from "../ui/badge";
import styles from "./boardMap.module.css";
import {
  addStageAndFocus,
  BoardMapStageMenu,
  cardCount,
  type StageMenuProps,
} from "./BoardMapStageMenu";
import { ADD_STAGE_FIELD, stageField } from "./fieldKeys";
import { HOLDING_STAGE_HINT, LANDING_STAGE_HINT } from "./stageHints";

export const NODE_WIDTH = 152;
export const NODE_HEIGHT = 92;

export type DragKind = "stage" | "intake";

function stageSummary(stage: BoardStage) {
  const description = stage.description.trim().split("\n")[0] ?? "";
  if (stage.steps.length === 0) return description ? `Holding · ${description}` : "Holding";
  const steps = `${stage.steps.length} ${stage.steps.length === 1 ? "step" : "steps"}`;
  return description || steps;
}

type StageFacts = {
  readonly count: number;
  readonly landing: boolean;
  readonly problem: boolean;
};

const STEP_ACTORS = { agent: "Agent", person: "Person", action: "Push or PR" } as const;

function stepActorSummary(stage: BoardStage) {
  const strip = stepStrip(stage);
  if (strip.length === 0) return null;
  return `Steps: ${strip.map(({ actor }) => STEP_ACTORS[actor]).join(", ")}.`;
}

function routeSummary(stage: BoardStage, names: ReadonlyMap<string, string>) {
  if (stage.steps.length === 0) return HOLDING_STAGE_HINT;
  if (stage.routes.length === 0) return "No routes yet.";
  const nameOf = (stageId: string) => stageDisplayName(names.get(stageId) ?? "");
  return `Routes: ${stage.routes.map(nameOf).join(", ")}. Default: ${nameOf(stage.defaultRoute ?? stage.routes[0] ?? "")}.`;
}

export function stageDescription(
  stage: BoardStage,
  names: ReadonlyMap<string, string>,
  facts: StageFacts,
) {
  return [
    facts.landing ? LANDING_STAGE_HINT : null,
    stepActorSummary(stage),
    routeSummary(stage, names),
    `${cardCount(facts.count)}.`,
    facts.problem ? "Needs a fix before saving." : null,
  ]
    .filter(Boolean)
    .join(" ");
}

function StageNodeContent({ stage, facts }: { stage: BoardStage; facts: StageFacts }) {
  const strip = stepStrip(stage);
  return (
    <>
      <span className={styles.title}>
        <span className={styles.name}>{stageDisplayName(stage.name)}</span>
        {facts.problem ? <TriangleAlertIcon aria-hidden className={styles.problem} /> : null}
        {facts.count > 0 ? (
          <Badge variant="outline" size="sm">
            {facts.count}
          </Badge>
        ) : null}
      </span>
      <span className={styles.summary}>{stageSummary(stage)}</span>
      <span className={styles.footer}>
        <span className={styles.strip}>
          {strip.length === 0 ? (
            <span data-actor="none" />
          ) : (
            strip.map(({ stepId, actor }) => <span key={stepId} data-actor={actor} />)
          )}
        </span>
        {facts.landing ? (
          <Badge variant="info" size="sm">
            Landing
          </Badge>
        ) : null}
      </span>
    </>
  );
}

export function StageNode({
  stage,
  description,
  facts,
  menu,
}: {
  stage: BoardStage;
  description: string;
  facts: StageFacts;
  menu: StageMenuProps;
}) {
  const id = useId();
  const {
    setNodeRef,
    setActivatorNodeRef,
    listeners,
    transform,
    transition,
    isDragging,
    isOver,
    active,
  } = useSortable({ id: stage.stageId, data: { kind: "stage" }, disabled: menu.disabled });
  const landingTarget = isOver && active?.data.current?.kind === "intake";
  return (
    <li
      ref={setNodeRef}
      className={styles.stage}
      data-dragging={isDragging || undefined}
      data-drop-target={landingTarget || undefined}
      style={{
        width: NODE_WIDTH,
        height: NODE_HEIGHT,
        transform: CSS.Translate.toString(transform),
        transition,
      }}
    >
      <button
        type="button"
        className={styles.node}
        data-holding={stage.steps.length === 0 || undefined}
        aria-label={stageDisplayName(stage.name)}
        aria-describedby={id}
        aria-pressed={menu.selected}
        ref={(node) => {
          setActivatorNodeRef(node);
          menu.registerField(stageField(stage.stageId, "select"), node);
        }}
        {...listeners}
        onClick={() => void menu.onSelect(stage.stageId)}
      >
        <StageNodeContent stage={stage} facts={facts} />
      </button>
      <span className={styles.menu}>
        <BoardMapStageMenu stageId={stage.stageId} {...menu} />
      </span>
      <span id={id} className="sr-only">
        {description}
      </span>
    </li>
  );
}

const INTAKE_STATUS = {
  missing: { label: "Not set up", variant: "outline" },
  off: { label: "Off", variant: "outline" },
  needs_grant: { label: "Needs Linear access", variant: "warning" },
  on: { label: "On", variant: "success" },
} as const;

export type IntakeNodeStatus = keyof typeof INTAKE_STATUS;

export function IntakeNode({
  status: kind,
  match,
  landingName,
  selected,
  register,
  onSelect,
}: {
  status: IntakeNodeStatus;
  match: string;
  landingName: string;
  selected: boolean;
  register: (node: HTMLButtonElement | null) => void;
  onSelect: () => void;
}) {
  const id = useId();
  const status = INTAKE_STATUS[kind];
  return (
    <li style={{ width: NODE_WIDTH, height: NODE_HEIGHT }}>
      <button
        type="button"
        className={`${styles.node} ${styles.intake}`}
        data-needs-access={kind === "needs_grant" || undefined}
        aria-label="Linear intake"
        aria-describedby={id}
        aria-pressed={selected}
        ref={register}
        onClick={onSelect}
      >
        <span className={styles.title}>
          <LinearIcon aria-hidden className={styles.mark} />
          <span className={styles.name}>Linear intake</span>
        </span>
        <span className={styles.summary}>{match || status.label}</span>
        <span className={styles.footer}>
          {match ? (
            <Badge variant={status.variant} size="sm">
              {status.label}
            </Badge>
          ) : null}
        </span>
      </button>
      <span id={id} className="sr-only">
        {status.label}. {match ? `Matches ${match}. ` : null}New cards land in {landingName}.
      </span>
    </li>
  );
}

export function AddStageNode({
  draft,
  disabled,
  registerField,
  requestFocus,
  onSelect,
  onChange,
}: Pick<
  StageMenuProps,
  "draft" | "disabled" | "registerField" | "requestFocus" | "onSelect" | "onChange"
>) {
  const full = draft.stages.length >= BOARD_MAX_STAGES;
  return (
    <li style={{ width: NODE_WIDTH, height: NODE_HEIGHT }}>
      <button
        type="button"
        className={styles.add}
        disabled={disabled || full}
        ref={(node) => registerField(ADD_STAGE_FIELD, node)}
        onClick={() => addStageAndFocus({ draft, requestFocus, onSelect, onChange })}
      >
        <PlusIcon aria-hidden />
        Add stage
        {full ? <span className={styles.summary}>{BOARD_MAX_STAGES} stages at most</span> : null}
      </button>
    </li>
  );
}

export function MapLegend() {
  return (
    <div className={styles.legend} aria-hidden>
      <span>
        <span className={styles.swatch} data-kind="default" />
        Default route
      </span>
      <span>
        <span className={styles.swatch} data-kind="other" />
        Other route
      </span>
      <span>
        <span className={styles.swatch} data-kind="person" />
        Moved by a person
      </span>
      {Object.entries(STEP_ACTORS).map(([actor, label]) => (
        <span key={actor}>
          <span className={styles.swatch} data-actor={actor} />
          {label} step
        </span>
      ))}
    </div>
  );
}

import {
  addStage,
  moveStage,
  removeStage,
  type BoardDraft,
} from "@t3tools/client-runtime/relay/board";
import { BOARD_MAX_STAGES, type BoardCardSummary } from "@t3tools/contracts/boards";
import { ArrowDownIcon, ArrowUpIcon, PlusIcon, Trash2Icon, TriangleAlertIcon } from "lucide-react";
import { cn, randomUUID } from "../../lib/utils";
import { useId } from "react";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import type { RegisterField, RequestFocus } from "./useFieldFocus";

export function openCardCounts(cards: ReadonlyArray<BoardCardSummary>) {
  const counts = new Map<string, number>();
  for (const card of cards)
    if (card.state === "open") counts.set(card.stageId, (counts.get(card.stageId) ?? 0) + 1);
  return counts;
}

const cardCount = (count: number) => `${count} open ${count === 1 ? "card" : "cards"}`;
const stepCount = (count: number) => `${count} ${count === 1 ? "step" : "steps"}`;

type ListProps = {
  draft: BoardDraft;
  openCards: ReadonlyMap<string, number>;
  problemStageId: string | null;
  disabled: boolean;
  registerField: RegisterField;
  requestFocus: RequestFocus;
  onSelect: (stageId: string) => void;
  onChange: (draft: BoardDraft) => void;
};

type Stage = BoardDraft["stages"][number];

export function StageList({
  selectedStageId,
  ...props
}: ListProps & { selectedStageId: string | null }) {
  const { draft, disabled, registerField, onSelect, onChange } = props;
  return (
    <div className="flex min-w-0 flex-col gap-2">
      <ol aria-label="Stages" className="flex flex-col gap-1">
        {draft.stages.map((stage, index) => (
          <StageListItem
            key={stage.stageId}
            {...props}
            stage={stage}
            index={index}
            selected={stage.stageId === selectedStageId}
          />
        ))}
      </ol>
      <div>
        <Button
          type="button"
          size="xs"
          variant="outline"
          ref={(node) => registerField("add-stage", node)}
          disabled={disabled || draft.stages.length >= BOARD_MAX_STAGES}
          onClick={() => {
            const stageId = randomUUID();
            onChange(addStage(draft, stageId));
            onSelect(stageId);
          }}
        >
          <PlusIcon aria-hidden />
          Add stage
        </Button>
      </div>
    </div>
  );
}

function StageListItem({
  draft,
  stage,
  index,
  selected,
  openCards,
  problemStageId,
  disabled,
  registerField,
  requestFocus,
  onSelect,
  onChange,
}: ListProps & { stage: Stage; index: number; selected: boolean }) {
  const field = (name: string) => `stage:${stage.stageId}:${name}`;
  const name = stage.name.trim();
  const move = (offset: -1 | 1) => {
    onChange(moveStage(draft, stage.stageId, offset));
    const [toward, away] = offset === -1 ? ["earlier", "later"] : ["later", "earlier"];
    requestFocus(field(toward), field(away), field("select"));
  };
  const remove = () => {
    const neighbours = [draft.stages[index + 1], draft.stages[index - 1]].flatMap((entry) =>
      entry ? [entry.stageId] : [],
    );
    onChange(removeStage(draft, stage.stageId));
    if (selected && neighbours[0]) onSelect(neighbours[0]);
    requestFocus(...neighbours.map((stageId) => `stage:${stageId}:select`), "add-stage");
  };
  return (
    <li
      className={cn(
        "flex items-center gap-1 rounded-md border ps-2.5",
        selected && "border-ring bg-accent",
      )}
    >
      <StageListButton
        stage={stage}
        selected={selected}
        landing={stage.stageId === draft.landingStageId}
        invalid={stage.stageId === problemStageId}
        openCards={openCards.get(stage.stageId) ?? 0}
        register={(node) => registerField(field("select"), node)}
        onSelect={() => onSelect(stage.stageId)}
      />
      <Button
        type="button"
        size="icon-xs"
        variant="ghost"
        aria-label={`Move ${name || "this stage"} earlier`}
        ref={(node) => registerField(field("earlier"), node)}
        disabled={disabled || index === 0}
        onClick={() => move(-1)}
      >
        <ArrowUpIcon aria-hidden />
      </Button>
      <Button
        type="button"
        size="icon-xs"
        variant="ghost"
        aria-label={`Move ${name || "this stage"} later`}
        ref={(node) => registerField(field("later"), node)}
        disabled={disabled || index === draft.stages.length - 1}
        onClick={() => move(1)}
      >
        <ArrowDownIcon aria-hidden />
      </Button>
      <RemoveStageButton
        name={name}
        openCards={openCards.get(stage.stageId) ?? 0}
        disabled={disabled || draft.stages.length === 1}
        onRemove={remove}
      />
    </li>
  );
}

function StageListButton({
  stage,
  selected,
  landing,
  invalid,
  openCards,
  register,
  onSelect,
}: {
  stage: Stage;
  selected: boolean;
  landing: boolean;
  invalid: boolean;
  openCards: number;
  register: (node: HTMLElement | null) => void;
  onSelect: () => void;
}) {
  return (
    <button
      type="button"
      aria-pressed={selected}
      ref={register}
      onClick={onSelect}
      className="flex min-w-0 flex-1 cursor-pointer items-center gap-1.5 py-1.5 text-left text-sm outline-none focus-visible:underline"
    >
      {invalid ? (
        <TriangleAlertIcon aria-hidden className="size-3.5 shrink-0 text-warning-foreground" />
      ) : null}
      <span className="min-w-0 truncate">
        {stage.name || "Untitled stage"}
        {invalid ? <span className="sr-only">, needs a fix before saving</span> : null}
        <span className="ms-2 text-xs text-muted-foreground">
          {stage.steps.length === 0 ? "Holding" : stepCount(stage.steps.length)}
          {openCards > 0 ? ` · ${cardCount(openCards)}` : null}
        </span>
      </span>
      {landing ? (
        <Badge variant="info" size="sm">
          Landing
        </Badge>
      ) : null}
    </button>
  );
}

function RemoveStageButton({
  name,
  openCards,
  disabled,
  onRemove,
}: {
  name: string;
  openCards: number;
  disabled: boolean;
  onRemove: () => void;
}) {
  const reasonId = useId();
  const blocked = openCards > 0;
  const reason = `${name ? `"${name}"` : "This stage"} still holds ${cardCount(openCards)}. Move them to another stage before removing it.`;
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <Button
            type="button"
            size="icon-xs"
            variant="ghost-destructive"
            aria-label={`Remove ${name || "this stage"}`}
            aria-disabled={blocked || undefined}
            aria-describedby={blocked ? reasonId : undefined}
            disabled={disabled}
            onClick={() => {
              if (!blocked) onRemove();
            }}
          />
        }
      >
        <Trash2Icon aria-hidden />
        {blocked ? (
          <span id={reasonId} className="sr-only">
            {reason}
          </span>
        ) : null}
      </TooltipTrigger>
      {blocked ? <TooltipPopup>{reason}</TooltipPopup> : null}
    </Tooltip>
  );
}

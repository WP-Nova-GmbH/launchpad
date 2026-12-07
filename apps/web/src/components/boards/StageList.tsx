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
import { Button } from "../ui/button";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import type { RegisterField } from "./useFieldFocus";

export function openCardCounts(cards: ReadonlyArray<BoardCardSummary>) {
  const counts = new Map<string, number>();
  for (const card of cards)
    if (card.state === "open") counts.set(card.stageId, (counts.get(card.stageId) ?? 0) + 1);
  return counts;
}

const cardCount = (count: number) => `${count} open ${count === 1 ? "card" : "cards"}`;

type ListProps = {
  draft: BoardDraft;
  openCards: ReadonlyMap<string, number>;
  problemStageId: string | null;
  disabled: boolean;
  registerField: RegisterField;
  onSelect: (stageId: string) => void;
  onChange: (draft: BoardDraft) => void;
};

export function StageList({
  selectedStageId,
  ...props
}: ListProps & { selectedStageId: string | null }) {
  const { draft, disabled, onSelect, onChange } = props;
  return (
    <section aria-labelledby="board-stages" className="flex min-w-0 flex-col gap-2">
      <div className="flex items-center justify-between gap-2">
        <h2 id="board-stages" className="text-sm font-medium">
          Stages
        </h2>
        <Button
          type="button"
          size="xs"
          variant="outline"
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
      <ol className="flex flex-col gap-1">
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
    </section>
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
  onSelect,
  onChange,
}: ListProps & {
  stage: BoardDraft["stages"][number];
  index: number;
  selected: boolean;
}) {
  const invalid = stage.stageId === problemStageId;
  const open = openCards.get(stage.stageId) ?? 0;
  return (
    <li
      className={cn(
        "flex items-center gap-1 rounded-md border ps-2.5",
        selected && "border-ring bg-accent",
      )}
    >
      <button
        type="button"
        aria-pressed={selected}
        ref={(node) => registerField(`stage:${stage.stageId}:select`, node)}
        onClick={() => onSelect(stage.stageId)}
        className="flex min-w-0 flex-1 cursor-pointer items-center gap-1.5 py-1.5 text-left text-sm outline-none focus-visible:underline"
      >
        {invalid ? (
          <TriangleAlertIcon aria-hidden className="size-3.5 shrink-0 text-warning-foreground" />
        ) : null}
        <span className="min-w-0 truncate">
          {stage.name || "Untitled stage"}
          {invalid ? <span className="sr-only">, needs a fix before saving</span> : null}
          <span className="ms-2 text-xs text-muted-foreground">
            {stage.steps.length === 0 ? "Holding" : `${stage.steps.length} steps`}
            {open > 0 ? ` · ${cardCount(open)}` : null}
          </span>
        </span>
      </button>
      <Button
        type="button"
        size="icon-xs"
        variant="ghost"
        aria-label={`Move ${stage.name} earlier`}
        disabled={disabled || index === 0}
        onClick={() => onChange(moveStage(draft, stage.stageId, -1))}
      >
        <ArrowUpIcon aria-hidden />
      </Button>
      <Button
        type="button"
        size="icon-xs"
        variant="ghost"
        aria-label={`Move ${stage.name} later`}
        disabled={disabled || index === draft.stages.length - 1}
        onClick={() => onChange(moveStage(draft, stage.stageId, 1))}
      >
        <ArrowDownIcon aria-hidden />
      </Button>
      <RemoveStageButton
        name={stage.name}
        openCards={open}
        disabled={disabled || draft.stages.length === 1}
        onRemove={() => onChange(removeStage(draft, stage.stageId))}
      />
    </li>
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
  const reason = `"${name}" still holds ${cardCount(openCards)}. Move them to another stage before removing it.`;
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <Button
            type="button"
            size="icon-xs"
            variant="ghost-destructive"
            aria-label={`Remove ${name}`}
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

import { useDraggable } from "@dnd-kit/core";
import {
  boardJobStateLabels,
  canRunStageAgain,
  cardJobState,
  cardRouteTrail,
  cardStopLabels,
  type BoardJobState,
  type RouteTrail,
  type TrailTone,
} from "@t3tools/client-runtime/relay/board";
import type {
  BoardCardSummary,
  BoardCardTrail,
  BoardStage,
  CardStop,
} from "@t3tools/contracts/boards";
import { EllipsisIcon, OctagonAlertIcon } from "lucide-react";
import { useId } from "react";
import { cn } from "../../lib/utils";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import {
  Menu,
  MenuGroup,
  MenuGroupLabel,
  MenuItem,
  MenuPopup,
  MenuSeparator,
  MenuTrigger,
} from "../ui/menu";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";

const jobBadgeVariants = {
  waiting_vm: "outline",
  running: "info",
  needs_you: "warning",
  cancelling: "secondary",
  done: "success",
  failed: "error",
  cancelled: "secondary",
} as const satisfies Record<BoardJobState, string>;

function BoardJobBadge({ card }: { card: Pick<BoardCardSummary, "job" | "stop"> }) {
  const state = cardJobState(card);
  if (!state) return null;
  return (
    <Badge variant={jobBadgeVariants[state]} size="sm">
      {boardJobStateLabels[state]}
    </Badge>
  );
}

const toneClass: Record<TrailTone, string> = {
  neutral: "bg-muted-foreground/40",
  person: "bg-warning",
  reset: "bg-warning",
  agent: "bg-primary",
  stop: "bg-destructive",
};

const toneWords: Record<TrailTone, string> = {
  neutral: "arrived",
  person: "moved by a person",
  reset: "reset by a person",
  agent: "moved by an agent",
  stop: "stopped",
};

const routeDescription = (trail: RouteTrail) =>
  `Route: ${trail.steps.map((step) => `${step.stageName}, ${toneWords[step.tone]}`).join("; ")}`;

const cardDescription = (card: Pick<BoardCardSummary, "job" | "stop">, trail: RouteTrail) => {
  const { stop } = card;
  const state = cardJobState(card);
  return [
    stop ? `${cardStopLabels[stop.reason]}: ${stop.detail}` : null,
    state ? boardJobStateLabels[state] : null,
    routeDescription(trail),
  ]
    .filter(Boolean)
    .join(". ");
};

export function RouteTrailView({ trail, onOpen }: { trail: RouteTrail; onOpen?: () => void }) {
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <span
            aria-hidden
            onClick={onOpen}
            className={cn(
              "relative z-10 flex min-w-0 items-center gap-1",
              onOpen && "cursor-pointer",
            )}
          />
        }
      >
        {trail.earlier > 0 ? (
          <span className="text-xs text-muted-foreground">+{trail.earlier}</span>
        ) : null}
        {trail.steps.map((step, index) => (
          <span key={step.position} className="flex items-center gap-1">
            {index > 0 ? <span aria-hidden className="h-px w-1.5 bg-border" /> : null}
            <span
              aria-hidden
              className={cn("size-2 shrink-0 rounded-full", toneClass[step.tone])}
            />
          </span>
        ))}
      </TooltipTrigger>
      <TooltipPopup>
        <ol className="space-y-0.5">
          {trail.steps.map((step) => (
            <li key={step.position} className="flex items-center gap-1.5">
              <span aria-hidden className={cn("size-2 rounded-full", toneClass[step.tone])} />
              {step.stageName}
              <span className="text-muted-foreground">{toneWords[step.tone]}</span>
            </li>
          ))}
        </ol>
      </TooltipPopup>
    </Tooltip>
  );
}

function CardStopLine({ stop, onOpen }: { stop: CardStop | null; onOpen: () => void }) {
  if (!stop) return null;
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <span
            onClick={onOpen}
            className="relative z-10 flex cursor-pointer items-start gap-1.5 self-start text-xs text-destructive-foreground"
          />
        }
      >
        <OctagonAlertIcon aria-hidden className="mt-px size-3.5 shrink-0" />
        <span className="min-w-0">{cardStopLabels[stop.reason]}</span>
      </TooltipTrigger>
      <TooltipPopup className="max-w-xs">{stop.detail}</TooltipPopup>
    </Tooltip>
  );
}

type CardMenuActions = {
  readonly onMove: (stage: BoardStage) => void;
  readonly onRunAgain: () => void;
  readonly onReset: () => void;
};

export function BoardCardTile({
  card,
  stage,
  stages,
  trail,
  pending,
  readOnly,
  selected,
  registerOpen,
  onOpen,
  actions,
}: {
  card: BoardCardSummary;
  stage: BoardStage | undefined;
  stages: ReadonlyArray<BoardStage>;
  trail: BoardCardTrail | undefined;
  pending: boolean;
  readOnly: boolean;
  selected: boolean;
  registerOpen?: (node: HTMLButtonElement | null) => void;
  onOpen: () => void;
  actions: CardMenuActions;
}) {
  const { listeners, setNodeRef, isDragging } = useDraggable({
    id: card.cardId,
    data: { card },
    disabled: pending || readOnly,
  });
  const routeTrail = cardRouteTrail(card, stage?.name ?? "", trail);
  const runAgain = canRunStageAgain(card, stage);
  const descriptionId = useId();
  return (
    <li
      ref={setNodeRef}
      aria-busy={pending}
      className={cn(
        "group relative flex flex-col gap-2 rounded-lg border bg-card p-2.5 text-card-foreground shadow-xs/5",
        selected && "border-primary ring-2 ring-primary/16",
        (isDragging || pending) && "opacity-64",
      )}
      {...listeners}
    >
      <div className="flex items-start justify-between gap-2">
        <button
          ref={registerOpen}
          type="button"
          data-card-id={card.cardId}
          aria-current={selected || undefined}
          onClick={onOpen}
          aria-describedby={descriptionId}
          className="min-w-0 flex-1 cursor-pointer text-left outline-none after:absolute after:inset-0 after:rounded-lg focus-visible:after:ring-2 focus-visible:after:ring-ring"
        >
          <span className="block text-xs text-muted-foreground">{card.issue.identifier}</span>
          <span className="line-clamp-2 text-sm font-medium">{card.issue.title}</span>
        </button>
        <span id={descriptionId} hidden>
          {cardDescription(card, routeTrail)}
        </span>
        {readOnly ? null : (
          <CardMenu
            card={card}
            stages={stages}
            runAgain={runAgain}
            pending={pending}
            {...actions}
          />
        )}
      </div>
      <CardStopLine stop={card.stop} onOpen={onOpen} />
      <div className="flex min-w-0 items-center justify-between gap-2">
        <RouteTrailView trail={routeTrail} onOpen={onOpen} />
        <BoardJobBadge card={card} />
      </div>
    </li>
  );
}

export function BoardCardPreview({ card }: { card: BoardCardSummary }) {
  return (
    <div className="flex h-full cursor-grabbing flex-col rounded-lg border bg-card p-2.5 text-card-foreground shadow-lg">
      <span className="text-xs text-muted-foreground">{card.issue.identifier}</span>
      <span className="line-clamp-2 text-sm font-medium">{card.issue.title}</span>
    </div>
  );
}

function CardMenu({
  card,
  stages,
  runAgain,
  pending,
  onMove,
  onRunAgain,
  onReset,
}: {
  card: BoardCardSummary;
  stages: ReadonlyArray<BoardStage>;
  runAgain: boolean;
  pending: boolean;
} & CardMenuActions) {
  const targets = stages.filter((stage) => stage.stageId !== card.stageId);
  return (
    <Menu
      onOpenChange={(open, details) => {
        if (open && pending) details.cancel();
      }}
    >
      <MenuTrigger
        render={
          <Button
            variant="ghost"
            size="icon-xs"
            className="relative z-10"
            aria-disabled={pending || undefined}
            aria-label={`Actions for ${card.issue.identifier}`}
          />
        }
      >
        <EllipsisIcon aria-hidden />
      </MenuTrigger>
      <MenuPopup align="end">
        {runAgain ? (
          <>
            <MenuItem onClick={onRunAgain}>Run this stage again</MenuItem>
            <MenuSeparator />
          </>
        ) : null}
        <MenuGroup>
          <MenuGroupLabel>Move to</MenuGroupLabel>
          {targets.map((stage) => (
            <MenuItem key={stage.stageId} onClick={() => onMove(stage)}>
              {stage.name}
            </MenuItem>
          ))}
        </MenuGroup>
        <MenuSeparator />
        <MenuItem variant="destructive" onClick={onReset}>
          Reset card…
        </MenuItem>
      </MenuPopup>
    </Menu>
  );
}

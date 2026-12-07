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
import { useId, useLayoutEffect, useRef } from "react";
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

export function BoardJobBadge({ card }: { card: Pick<BoardCardSummary, "job" | "stop"> }) {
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
  agent: "bg-primary",
  stop: "bg-destructive",
};

const toneWords: Record<TrailTone, string> = {
  neutral: "arrived",
  person: "moved by a person",
  agent: "moved by an agent",
  stop: "stopped",
};

const routeDescription = (trail: RouteTrail) =>
  `Route: ${trail.steps.map((step) => `${step.stageName}, ${toneWords[step.tone]}`).join("; ")}`;

const cardDescription = (stop: CardStop | null, trail: RouteTrail) =>
  [stop ? `${cardStopLabels[stop.reason]}: ${stop.detail}` : null, routeDescription(trail)]
    .filter(Boolean)
    .join(". ");

export function RouteTrailView({ trail }: { trail: RouteTrail }) {
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <span
            role="img"
            tabIndex={0}
            aria-label={routeDescription(trail)}
            className="relative z-10 flex min-w-0 items-center gap-1 rounded-sm outline-none focus-visible:ring-2 focus-visible:ring-ring"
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

export function CardStopLine({ stop }: { stop: CardStop | null }) {
  if (!stop) return null;
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <span
            tabIndex={0}
            className="relative z-10 flex items-start gap-1.5 self-start rounded-sm text-xs text-destructive-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring"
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

export function createCardFocus() {
  let leftCardId: string | null = null;
  return {
    leave: (cardId: string) => {
      leftCardId = cardId;
    },
    arrive: (cardId: string) => {
      if (leftCardId !== cardId) return false;
      leftCardId = null;
      return true;
    },
  };
}

export type CardFocus = ReturnType<typeof createCardFocus>;

function useFocusFollowsCard(cardId: string, focus: CardFocus | undefined) {
  const openRef = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => {
    const tile = openRef.current?.closest("li");
    if (!focus || !tile) return;
    if (focus.arrive(cardId)) openRef.current?.focus();
    return () => {
      if (tile.contains(tile.ownerDocument.activeElement)) focus.leave(cardId);
    };
  }, [cardId, focus]);
  return openRef;
}

export function BoardCardTile({
  card,
  stage,
  stages,
  trail,
  pending,
  readOnly,
  focus,
  onOpen,
  onMove,
  onRunAgain,
}: {
  card: BoardCardSummary;
  stage: BoardStage | undefined;
  stages: ReadonlyArray<BoardStage>;
  trail: BoardCardTrail | undefined;
  pending: boolean;
  readOnly: boolean;
  focus?: CardFocus;
  onOpen: () => void;
  onMove: (stage: BoardStage) => void;
  onRunAgain: () => void;
}) {
  const { listeners, setNodeRef, isDragging } = useDraggable({
    id: card.cardId,
    data: { card },
    disabled: pending || readOnly,
  });
  const routeTrail = cardRouteTrail(card, stage?.name ?? "", trail);
  const runAgain = canRunStageAgain(card, stage);
  const descriptionId = useId();
  const openRef = useFocusFollowsCard(card.cardId, focus);
  return (
    <li
      ref={setNodeRef}
      aria-busy={pending}
      className={cn(
        "group relative flex flex-col gap-2 rounded-lg border bg-card p-2.5 text-card-foreground shadow-xs/5",
        (isDragging || pending) && "opacity-64",
      )}
      {...listeners}
    >
      <div className="flex items-start justify-between gap-2">
        <button
          ref={openRef}
          type="button"
          onClick={onOpen}
          aria-describedby={descriptionId}
          className="min-w-0 flex-1 cursor-pointer text-left outline-none after:absolute after:inset-0 after:rounded-lg focus-visible:after:ring-2 focus-visible:after:ring-ring"
        >
          <span className="block text-xs text-muted-foreground">{card.issue.identifier}</span>
          <span className="line-clamp-2 text-sm font-medium">{card.issue.title}</span>
        </button>
        <span id={descriptionId} hidden>
          {cardDescription(card.stop, routeTrail)}
        </span>
        {readOnly ? null : (
          <CardMenu
            card={card}
            stages={stages}
            runAgain={runAgain}
            pending={pending}
            onMove={onMove}
            onRunAgain={onRunAgain}
          />
        )}
      </div>
      <CardStopLine stop={card.stop} />
      <div className="flex min-w-0 items-center justify-between gap-2">
        <RouteTrailView trail={routeTrail} />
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
}: {
  card: BoardCardSummary;
  stages: ReadonlyArray<BoardStage>;
  runAgain: boolean;
  pending: boolean;
  onMove: (stage: BoardStage) => void;
  onRunAgain: () => void;
}) {
  const targets = stages.filter((stage) => stage.stageId !== card.stageId);
  return (
    <Menu>
      <MenuTrigger
        render={
          <Button
            variant="ghost"
            size="icon-xs"
            className="relative z-10"
            disabled={pending}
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
      </MenuPopup>
    </Menu>
  );
}

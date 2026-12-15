import {
  DndContext,
  DragOverlay,
  PointerSensor,
  useDroppable,
  useSensor,
  useSensors,
  type Announcements,
  type DragEndEvent,
  type DragStartEvent,
  type UniqueIdentifier,
} from "@dnd-kit/core";
import { boardLanes, moveCancellation, type BoardLane } from "@t3tools/client-runtime/relay/board";
import type { BoardCardSummary, BoardSnapshot, BoardStage } from "@t3tools/contracts/boards";
import { useId, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { cn } from "../../lib/utils";
import { Badge } from "../ui/badge";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { BoardCardPreview, BoardCardTile } from "./BoardCard";
import { HOLDING_STAGE_HINT, LANDING_STAGE_HINT } from "./stageHints";
import { useFieldFocus } from "./useFieldFocus";

function dragAnnouncements(snapshot: BoardSnapshot): Announcements {
  const find = (id: UniqueIdentifier) => snapshot.cards.find(({ cardId }) => cardId === id);
  const card = (id: UniqueIdentifier) => find(id)?.issue.identifier ?? "The card";
  const stage = (id: UniqueIdentifier | undefined) =>
    snapshot.board?.stages.find(({ stageId }) => stageId === id);
  return {
    onDragStart: ({ active }) => `Picked up ${card(active.id)}.`,
    onDragOver: ({ active, over }) => {
      const target = stage(over?.id);
      return target
        ? `${card(active.id)} is over ${target.name}.`
        : `${card(active.id)} is no longer over a stage.`;
    },
    onDragEnd: ({ active, over }) => {
      const dropped = find(active.id);
      const target = stage(over?.id);
      if (!target) return `Dropped ${card(active.id)}.`;
      if (dropped?.stageId === target.stageId) return `${card(active.id)} stays in ${target.name}.`;
      if (dropped && moveCancellation(dropped))
        return `Moving ${card(active.id)} to ${target.name} needs your confirmation.`;
      return `Dropped ${card(active.id)} on ${target.name}.`;
    },
    onDragCancel: ({ active }) => `Stopped dragging ${card(active.id)}.`,
  };
}

const cardField = (cardId: string) => `card:${cardId}`;

const focusInDialog = () => !!document.activeElement?.closest('[role="dialog"]');

export function BoardLanes({
  snapshot,
  pendingCardIds,
  selectedCardId,
  onOpen,
  onMove,
  onRunAgain,
  onReset,
}: {
  snapshot: BoardSnapshot;
  pendingCardIds: ReadonlySet<string>;
  selectedCardId: string | undefined;
  onOpen: (card: BoardCardSummary) => void;
  onMove: (card: BoardCardSummary, stage: BoardStage) => Promise<boolean>;
  onRunAgain: (card: BoardCardSummary) => void;
  onReset: (card: BoardCardSummary) => Promise<boolean>;
}) {
  const sensors = useSensors(useSensor(PointerSensor, { activationConstraint: { distance: 6 } }));
  const [draggingId, setDraggingId] = useState<string | null>(null);
  const { registerField, requestFocus } = useFieldFocus();
  const lanes = boardLanes(snapshot);
  const stages = snapshot.board?.stages ?? [];
  const dragging = snapshot.cards.find(({ cardId }) => cardId === draggingId);
  const refocus = (card: BoardCardSummary) => (changed: boolean) => {
    if (changed && !focusInDialog()) requestFocus(cardField(card.cardId));
  };
  const move = (card: BoardCardSummary, stage: BoardStage) =>
    void onMove(card, stage).then(refocus(card));
  const pick = ({ active }: DragStartEvent) => setDraggingId(String(active.id));
  const drop = ({ active, over }: DragEndEvent) => {
    setDraggingId(null);
    const card = snapshot.cards.find(({ cardId }) => cardId === active.id);
    const stage = stages.find(({ stageId }) => stageId === over?.id);
    if (card && stage && card.stageId !== stage.stageId) move(card, stage);
  };
  return (
    <DndContext
      sensors={sensors}
      accessibility={{ announcements: dragAnnouncements(snapshot) }}
      onDragStart={pick}
      onDragEnd={drop}
      onDragCancel={() => setDraggingId(null)}
    >
      <div className="-mx-1 flex max-h-[max(20rem,calc(100dvh-var(--workspace-topbar-height)-8rem))] min-h-0 gap-3 overflow-x-auto px-1 pb-3">
        {lanes.map((lane) => (
          <Lane key={lane.stage.stageId} lane={lane}>
            {lane.cards.map((card) => (
              <BoardCardTile
                key={card.cardId}
                card={card}
                stage={lane.stage}
                stages={stages}
                trail={snapshot.trails?.[card.cardId]}
                pending={pendingCardIds.has(card.cardId)}
                readOnly={false}
                selected={card.cardId === selectedCardId}
                registerOpen={(node) => registerField(cardField(card.cardId), node)}
                onOpen={() => onOpen(card)}
                actions={{
                  onMove: (stage) => move(card, stage),
                  onRunAgain: () => onRunAgain(card),
                  onReset: () => void onReset(card).then(refocus(card)),
                }}
              />
            ))}
          </Lane>
        ))}
      </div>
      {createPortal(
        <DragOverlay dropAnimation={null}>
          {dragging ? <BoardCardPreview card={dragging} /> : null}
        </DragOverlay>,
        document.body,
      )}
    </DndContext>
  );
}

function LaneBadge({
  variant,
  hint,
  children,
}: {
  variant: "info" | "outline";
  hint: string;
  children: ReactNode;
}) {
  const hintId = useId();
  return (
    <Tooltip>
      <TooltipTrigger
        render={<Badge variant={variant} size="sm" tabIndex={0} aria-describedby={hintId} />}
      >
        {children}
        <span id={hintId} hidden>
          {hint}
        </span>
      </TooltipTrigger>
      <TooltipPopup>{hint}</TooltipPopup>
    </Tooltip>
  );
}

function Lane({ lane, children }: { lane: BoardLane; children: ReactNode }) {
  const { setNodeRef, isOver } = useDroppable({ id: lane.stage.stageId });
  const headingId = `board-lane-${lane.stage.stageId}`;
  return (
    <section
      ref={setNodeRef}
      aria-labelledby={headingId}
      className={cn(
        "flex min-h-0 w-72 shrink-0 flex-col gap-2 rounded-xl bg-muted/40 p-2",
        isOver && "bg-accent ring-2 ring-ring",
      )}
    >
      <header className="flex min-w-0 shrink-0 items-center gap-1.5 px-1 pt-0.5">
        <h2 id={headingId} className="truncate text-sm font-medium">
          {lane.stage.name}
        </h2>
        <span className="text-xs text-muted-foreground">{lane.cards.length}</span>
        <span className="ms-auto flex shrink-0 gap-1">
          {lane.landing ? (
            <LaneBadge variant="info" hint={LANDING_STAGE_HINT}>
              Landing
            </LaneBadge>
          ) : null}
          {lane.holding ? (
            <LaneBadge variant="outline" hint={HOLDING_STAGE_HINT}>
              Holding
            </LaneBadge>
          ) : null}
        </span>
      </header>
      {lane.cards.length > 0 ? (
        <ul className="-m-1 flex min-h-0 flex-col gap-2 overflow-y-auto p-1">{children}</ul>
      ) : (
        <p className="rounded-lg border border-dashed px-2 py-4 text-center text-xs text-muted-foreground">
          No cards
        </p>
      )}
    </section>
  );
}

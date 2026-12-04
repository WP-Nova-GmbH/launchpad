import {
  DndContext,
  PointerSensor,
  useDroppable,
  useSensor,
  useSensors,
  type DragEndEvent,
} from "@dnd-kit/core";
import { boardLanes, type BoardLane } from "@t3tools/client-runtime/relay/board";
import type { BoardCardSummary, BoardSnapshot, BoardStage } from "@t3tools/contracts/boards";
import type { ReactNode } from "react";
import { cn } from "../../lib/utils";
import { Badge } from "../ui/badge";
import { BoardCardTile } from "./BoardCard";

export function BoardLanes({
  snapshot,
  pendingCardId,
  onOpen,
  onMove,
  onRunAgain,
}: {
  snapshot: BoardSnapshot;
  pendingCardId: string | null;
  onOpen: (card: BoardCardSummary) => void;
  onMove: (card: BoardCardSummary, stage: BoardStage) => void;
  onRunAgain: (card: BoardCardSummary) => void;
}) {
  const sensors = useSensors(useSensor(PointerSensor, { activationConstraint: { distance: 6 } }));
  const lanes = boardLanes(snapshot);
  const stages = snapshot.board?.stages ?? [];
  const drop = ({ active, over }: DragEndEvent) => {
    const card = snapshot.cards.find(({ cardId }) => cardId === active.id);
    const stage = stages.find(({ stageId }) => stageId === over?.id);
    if (card && stage && card.stageId !== stage.stageId) onMove(card, stage);
  };
  return (
    <DndContext sensors={sensors} onDragEnd={drop}>
      <div className="-mx-1 flex min-h-0 gap-3 overflow-x-auto px-1 pb-3">
        {lanes.map((lane) => (
          <Lane key={lane.stage.stageId} lane={lane}>
            {lane.cards.map((card) => (
              <BoardCardTile
                key={card.cardId}
                card={card}
                stage={lane.stage}
                stages={stages}
                trail={snapshot.trails?.[card.cardId]}
                pending={pendingCardId === card.cardId}
                readOnly={false}
                onOpen={() => onOpen(card)}
                onMove={(stage) => onMove(card, stage)}
                onRunAgain={() => onRunAgain(card)}
              />
            ))}
          </Lane>
        ))}
      </div>
    </DndContext>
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
        "flex w-72 shrink-0 flex-col gap-2 rounded-xl bg-muted/40 p-2",
        isOver && "bg-accent ring-2 ring-ring",
      )}
    >
      <header className="flex min-w-0 items-center gap-1.5 px-1 pt-0.5">
        <h2 id={headingId} className="truncate text-sm font-medium">
          {lane.stage.name}
        </h2>
        <span className="text-xs text-muted-foreground">{lane.cards.length}</span>
        <span className="ms-auto flex shrink-0 gap-1">
          {lane.landing ? (
            <Badge variant="info" size="sm">
              Landing
            </Badge>
          ) : null}
          {lane.holding ? (
            <Badge variant="outline" size="sm">
              Holding
            </Badge>
          ) : null}
        </span>
      </header>
      {lane.stage.description ? (
        <p className="line-clamp-2 px-1 text-xs text-muted-foreground">{lane.stage.description}</p>
      ) : null}
      {lane.cards.length > 0 ? (
        <ul className="flex flex-col gap-2">{children}</ul>
      ) : (
        <p className="rounded-lg border border-dashed px-2 py-4 text-center text-xs text-muted-foreground">
          No cards
        </p>
      )}
    </section>
  );
}

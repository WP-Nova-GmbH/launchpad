import {
  closestCenter,
  DndContext,
  PointerSensor,
  pointerWithin,
  useDraggable,
  useSensor,
  useSensors,
  type Active,
} from "@dnd-kit/core";
import { restrictToHorizontalAxis } from "@dnd-kit/modifiers";
import { horizontalListSortingStrategy, SortableContext } from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import {
  boardRouteLayout,
  placeStage,
  setLandingStage,
  stageDisplayName,
  type BoardDraft,
  type BoardMapRoute,
  type BoardRouteLayout,
} from "@t3tools/client-runtime/relay/board";
import type { Board, BoardCardSummary } from "@t3tools/contracts/boards";
import { useId, useState, type ComponentProps } from "react";
import styles from "./boardMap.module.css";
import {
  AddStageNode,
  IntakeNode,
  MapLegend,
  NODE_HEIGHT,
  NODE_WIDTH,
  openCardCounts,
  stageDescription,
  StageNode,
  type DragKind,
} from "./BoardMapNodes";
import type { RegisterField, RequestFocus } from "./useFieldFocus";

const NODE_GAP = 44;
const LANE = 14;
const EDGE = 20;
const CORNER = 6;

export const INTAKE_NODE = "intake";

export type SettingsSelection = {
  readonly node?: string | undefined;
  readonly step?: string | undefined;
};
export type SelectSettings = (selection: SettingsSelection) => Promise<void>;

type Geometry = {
  readonly top: number;
  readonly bottom: number;
  readonly middle: number;
  readonly width: number;
  readonly height: number;
};

const columnLeft = (column: number) => EDGE + column * (NODE_WIDTH + NODE_GAP);
const stageLeft = (index: number) => columnLeft(index + 1);
const laneShift = (lane: number) => Math.min(lane, 4) * 6;

function mapGeometry(layout: BoardRouteLayout, stageCount: number, intakeArc: boolean): Geometry {
  const top = EDGE + (layout.lanes.above + (intakeArc ? 1 : 0)) * LANE;
  const bottom = top + NODE_HEIGHT;
  return {
    top,
    bottom,
    middle: top + NODE_HEIGHT / 2,
    width: columnLeft(stageCount + 2) - NODE_GAP + EDGE,
    height: bottom + layout.lanes.below * LANE + EDGE,
  };
}

function arcPath(fromX: number, toX: number, edgeY: number, laneY: number) {
  const dx = Math.sign(toX - fromX) * CORNER;
  const dy = Math.sign(laneY - edgeY) * CORNER;
  return `M ${fromX} ${edgeY} V ${laneY - dy} Q ${fromX} ${laneY} ${fromX + dx} ${laneY} H ${toX - dx} Q ${toX} ${laneY} ${toX} ${laneY - dy} V ${edgeY}`;
}

const straightPath = (fromColumn: number, toColumn: number, y: number) =>
  `M ${columnLeft(fromColumn) + NODE_WIDTH} ${y} H ${columnLeft(toColumn)}`;

function routePath(route: BoardMapRoute, geometry: Geometry) {
  if (route.kind === "next")
    return straightPath(route.fromIndex + 1, route.toIndex + 1, geometry.middle);
  const shift = laneShift(route.lane);
  if (route.side === "above")
    return arcPath(
      stageLeft(route.fromIndex) + NODE_WIDTH * 0.7 - shift,
      stageLeft(route.toIndex) + NODE_WIDTH * 0.3 + shift,
      geometry.top,
      geometry.top - (route.lane + 1) * LANE,
    );
  return arcPath(
    stageLeft(route.fromIndex) + NODE_WIDTH * 0.3 + shift,
    stageLeft(route.toIndex) + NODE_WIDTH * 0.7 - shift,
    geometry.bottom,
    geometry.bottom + (route.lane + 1) * LANE,
  );
}

function intakeEnd(landingIndex: number, aboveLanes: number, geometry: Geometry) {
  if (landingIndex === 0) return { x: stageLeft(0), y: geometry.middle, arc: false };
  const x = stageLeft(landingIndex) + NODE_WIDTH * 0.3 + laneShift(aboveLanes);
  return { x, y: geometry.top, arc: true };
}

function intakePath(landingIndex: number, aboveLanes: number, geometry: Geometry) {
  const end = intakeEnd(landingIndex, aboveLanes, geometry);
  if (!end.arc) return straightPath(0, 1, geometry.middle);
  return arcPath(
    columnLeft(0) + NODE_WIDTH * 0.7,
    end.x,
    geometry.top,
    geometry.top - (aboveLanes + 1) * LANE,
  );
}

function RouteLayer({
  layout,
  geometry,
  landingIndex,
  intakeOn,
}: {
  layout: BoardRouteLayout;
  geometry: Geometry;
  landingIndex: number;
  intakeOn: boolean;
}) {
  const id = useId();
  const arrow = (kind: "route" | "person" | "muted") => `url(#${id}-${kind})`;
  return (
    <svg className={styles.routes} width={geometry.width} height={geometry.height} aria-hidden>
      <defs>
        {(["route", "person", "muted"] as const).map((kind) => (
          <marker
            key={kind}
            id={`${id}-${kind}`}
            viewBox="0 0 8 8"
            refX="7"
            refY="4"
            markerWidth="7"
            markerHeight="7"
            orient="auto"
          >
            <path d="M 0 0 L 8 4 L 0 8 z" className={styles.arrowhead} data-kind={kind} />
          </marker>
        ))}
      </defs>
      {landingIndex >= 0 ? (
        <path
          d={intakePath(landingIndex, layout.lanes.above, geometry)}
          className={styles.route}
          data-kind={intakeOn ? "intake" : "intake-off"}
          markerEnd={arrow(intakeOn ? "route" : "muted")}
        />
      ) : null}
      {layout.routes.map((route) => (
        <path
          key={`${route.from}>${route.to}`}
          d={routePath(route, geometry)}
          className={styles.route}
          data-kind={route.isDefault ? "default" : "other"}
          markerEnd={arrow("route")}
        />
      ))}
      {layout.personConnectors.map((connector) => (
        <path
          key={`${connector.from}>${connector.to}`}
          d={straightPath(connector.fromIndex + 1, connector.toIndex + 1, geometry.middle)}
          className={styles.route}
          data-kind="person"
          markerEnd={arrow("person")}
        />
      ))}
    </svg>
  );
}

function IntakeHandle({
  end,
  on,
  disabled,
}: {
  end: ReturnType<typeof intakeEnd>;
  on: boolean;
  disabled: boolean;
}) {
  const { setNodeRef, listeners, transform, isDragging } = useDraggable({
    id: "intake-arrow",
    data: { kind: "intake" },
    disabled,
  });
  return (
    <div
      ref={setNodeRef}
      className={styles.intakeHandle}
      data-off={!on || undefined}
      data-dragging={isDragging || undefined}
      aria-hidden
      style={{
        left: end.arc ? end.x : end.x - 18,
        top: end.arc ? end.y - 18 : end.y,
        transform: CSS.Translate.toString(transform),
      }}
      {...listeners}
    />
  );
}

const kindOf = (active: Active): DragKind =>
  active.data.current?.kind === "intake" ? "intake" : "stage";

function useMapDrag(draft: BoardDraft, onChange: (draft: BoardDraft) => void) {
  const sensors = useSensors(useSensor(PointerSensor, { activationConstraint: { distance: 6 } }));
  const [dragging, setDragging] = useState<DragKind | null>(null);
  const drop = (active: Active, stageId: string) => {
    const index = draft.stages.findIndex((stage) => stage.stageId === stageId);
    if (index < 0) return;
    const next =
      kindOf(active) === "stage"
        ? placeStage(draft, String(active.id), index)
        : stageId === draft.landingStageId
          ? draft
          : setLandingStage(draft, stageId);
    if (next !== draft) onChange(next);
  };
  return {
    dragging,
    context: {
      sensors,
      collisionDetection: dragging === "intake" ? pointerWithin : closestCenter,
      modifiers: dragging === "stage" ? [restrictToHorizontalAxis] : [],
      onDragStart: ({ active }) => setDragging(kindOf(active)),
      onDragCancel: () => setDragging(null),
      onDragEnd: ({ active, over }) => {
        setDragging(null);
        if (over) drop(active, String(over.id));
      },
    } satisfies ComponentProps<typeof DndContext>,
  };
}

type BoardMapProps = {
  draft: BoardDraft;
  intake: Board["intake"];
  intakeMatch: string;
  cards: ReadonlyArray<BoardCardSummary>;
  selectedNode: string;
  problemStageId: string | null;
  disabled: boolean;
  fields: { registerField: RegisterField; requestFocus: RequestFocus };
  onSelect: (node: string) => Promise<void>;
  onChange: (draft: BoardDraft) => void;
};

function MapNodes({
  draft,
  intake,
  intakeMatch,
  cards,
  selectedNode,
  problemStageId,
  disabled,
  fields,
  onSelect,
  onChange,
  top,
}: BoardMapProps & { top: number }) {
  const openCards = openCardCounts(cards);
  const names = new Map(draft.stages.map((stage) => [stage.stageId, stage.name]));
  const shared = { draft, disabled, ...fields, onSelect, onChange };
  return (
    <ol aria-label="Board map" className={styles.nodes} style={{ top, left: EDGE, gap: NODE_GAP }}>
      <IntakeNode
        intake={intake}
        match={intakeMatch}
        landingName={stageDisplayName(names.get(draft.landingStageId) ?? "")}
        selected={selectedNode === INTAKE_NODE}
        register={(node) => fields.registerField(INTAKE_NODE, node)}
        onSelect={() => void onSelect(INTAKE_NODE)}
      />
      <SortableContext
        items={draft.stages.map((stage) => stage.stageId)}
        strategy={horizontalListSortingStrategy}
      >
        {draft.stages.map((stage) => {
          const facts = {
            count: openCards.get(stage.stageId) ?? 0,
            landing: stage.stageId === draft.landingStageId,
            problem: stage.stageId === problemStageId,
          };
          return (
            <StageNode
              key={stage.stageId}
              stage={stage}
              description={stageDescription(stage, names, facts)}
              facts={facts}
              menu={{ ...shared, openCards: facts.count, selected: selectedNode === stage.stageId }}
            />
          );
        })}
      </SortableContext>
      <AddStageNode {...shared} />
    </ol>
  );
}

export function BoardMap(props: BoardMapProps) {
  const { draft, intake, disabled, onChange } = props;
  const layout = boardRouteLayout(draft);
  const landingIndex = draft.stages.findIndex((stage) => stage.stageId === draft.landingStageId);
  const geometry = mapGeometry(layout, draft.stages.length, landingIndex > 0);
  const drag = useMapDrag(draft, onChange);
  const intakeOn = intake?.enabled === true && !intake.needsGrant;
  return (
    <div className="flex min-w-0 flex-col gap-2">
      <div className={styles.map}>
        <DndContext {...drag.context}>
          <div
            className={styles.canvas}
            data-dragging={drag.dragging ?? undefined}
            style={{ width: geometry.width, height: geometry.height }}
          >
            <RouteLayer
              layout={layout}
              geometry={geometry}
              landingIndex={landingIndex}
              intakeOn={intakeOn}
            />
            <MapNodes {...props} top={geometry.top} />
            {landingIndex >= 0 ? (
              <IntakeHandle
                end={intakeEnd(landingIndex, layout.lanes.above, geometry)}
                on={intakeOn}
                disabled={disabled}
              />
            ) : null}
          </div>
        </DndContext>
      </div>
      <MapLegend />
    </div>
  );
}

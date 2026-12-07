import {
  boardRouteLayout,
  stepStrip,
  type BoardDraft,
  type BoardMapRoute,
  type BoardRouteLayout,
} from "@t3tools/client-runtime/relay/board";
import type { Board, BoardStage } from "@t3tools/contracts/boards";
import { TriangleAlertIcon } from "lucide-react";
import { useId } from "react";
import { Badge } from "../ui/badge";
import styles from "./boardMap.module.css";

const NODE_WIDTH = 152;
const NODE_HEIGHT = 92;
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
    width: columnLeft(stageCount + 1) - NODE_GAP + EDGE,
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
      stageLeft(route.fromIndex) + NODE_WIDTH * 0.7 + shift,
      stageLeft(route.toIndex) + NODE_WIDTH * 0.3 - shift,
      geometry.top,
      geometry.top - (route.lane + 1) * LANE,
    );
  return arcPath(
    stageLeft(route.fromIndex) + NODE_WIDTH * 0.3 - shift,
    stageLeft(route.toIndex) + NODE_WIDTH * 0.7 + shift,
    geometry.bottom,
    geometry.bottom + (route.lane + 1) * LANE,
  );
}

function intakePath(landingIndex: number, aboveLanes: number, geometry: Geometry) {
  if (landingIndex === 0) return straightPath(0, 1, geometry.middle);
  return arcPath(
    columnLeft(0) + NODE_WIDTH * 0.7,
    stageLeft(landingIndex) + NODE_WIDTH * 0.3 - laneShift(aboveLanes),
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

const cardCount = (count: number) => `${count} open ${count === 1 ? "card" : "cards"}`;

function stageSummary(stage: BoardStage) {
  const description = stage.description.trim().split("\n")[0] ?? "";
  if (stage.steps.length === 0)
    return description ? `Holding · ${description}` : "Holding · people move cards on";
  const steps = `${stage.steps.length} ${stage.steps.length === 1 ? "step" : "steps"}`;
  return description || steps;
}

function stageDescription(
  stage: BoardStage,
  names: ReadonlyMap<string, string>,
  facts: { readonly count: number; readonly landing: boolean; readonly problem: boolean },
) {
  const nameOf = (stageId: string) => names.get(stageId) || "Untitled stage";
  const routes =
    stage.steps.length === 0
      ? "Holding stage: people move cards on from here."
      : stage.routes.length === 0
        ? "No routes yet."
        : `Routes: ${stage.routes.map(nameOf).join(", ")}. Default: ${nameOf(stage.defaultRoute ?? stage.routes[0] ?? "")}.`;
  return [
    facts.landing ? "Landing stage." : null,
    routes,
    `${cardCount(facts.count)}.`,
    facts.problem ? "Needs a fix before saving." : null,
  ]
    .filter(Boolean)
    .join(" ");
}

function StageNode({
  stage,
  description,
  count,
  landing,
  problem,
  selected,
  onSelect,
}: {
  stage: BoardStage;
  description: string;
  count: number;
  landing: boolean;
  problem: boolean;
  selected: boolean;
  onSelect: () => void;
}) {
  const id = useId();
  const strip = stepStrip(stage);
  return (
    <li style={{ width: NODE_WIDTH, height: NODE_HEIGHT }}>
      <button
        type="button"
        className={styles.node}
        data-holding={stage.steps.length === 0 || undefined}
        aria-label={stage.name || "Untitled stage"}
        aria-describedby={id}
        aria-pressed={selected}
        onClick={onSelect}
      >
        <span className={styles.title}>
          <span className={styles.name}>{stage.name || "Untitled stage"}</span>
          {problem ? <TriangleAlertIcon aria-hidden className={styles.problem} /> : null}
          {count > 0 ? (
            <Badge variant="outline" size="sm">
              {count}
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
          {landing ? (
            <Badge variant="info" size="sm">
              Landing
            </Badge>
          ) : null}
        </span>
      </button>
      <span id={id} className="sr-only">
        {description}
      </span>
    </li>
  );
}

function intakeStatus(intake: Board["intake"]) {
  if (intake?.needsGrant) return "Needs Linear access";
  if (!intake) return "Not set up";
  return intake.enabled ? "On" : "Off";
}

function IntakeNode({
  intake,
  landingName,
  selected,
  onSelect,
}: {
  intake: Board["intake"];
  landingName: string;
  selected: boolean;
  onSelect: () => void;
}) {
  const id = useId();
  const status = intakeStatus(intake);
  return (
    <li style={{ width: NODE_WIDTH, height: NODE_HEIGHT }}>
      <button
        type="button"
        className={`${styles.node} ${styles.intake}`}
        data-needs-access={intake?.needsGrant || undefined}
        aria-label="Linear intake"
        aria-describedby={id}
        aria-pressed={selected}
        onClick={onSelect}
      >
        <span className={styles.title}>
          <span className={styles.name}>Linear intake</span>
        </span>
        <span className={styles.summary}>{status}</span>
        <span className={styles.summary}>Cards land in {landingName}</span>
      </button>
      <span id={id} className="sr-only">
        {status}. New cards land in {landingName}.
      </span>
    </li>
  );
}

function MapLegend() {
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
    </div>
  );
}

export function BoardMap({
  draft,
  intake,
  openCards,
  selectedNode,
  problemStageId,
  onSelect,
}: {
  draft: BoardDraft;
  intake: Board["intake"];
  openCards: ReadonlyMap<string, number>;
  selectedNode: string;
  problemStageId: string | null;
  onSelect: (node: string) => void;
}) {
  const layout = boardRouteLayout(draft);
  const landingIndex = draft.stages.findIndex((stage) => stage.stageId === draft.landingStageId);
  const geometry = mapGeometry(layout, draft.stages.length, landingIndex > 0);
  const names = new Map(draft.stages.map((stage) => [stage.stageId, stage.name]));
  return (
    <div className="flex min-w-0 flex-col gap-2">
      <div className={styles.map}>
        <div className={styles.canvas} style={{ width: geometry.width, height: geometry.height }}>
          <RouteLayer
            layout={layout}
            geometry={geometry}
            landingIndex={landingIndex}
            intakeOn={intake?.enabled === true && !intake.needsGrant}
          />
          <ol
            aria-label="Board map"
            className={styles.nodes}
            style={{ top: geometry.top, left: EDGE, gap: NODE_GAP }}
          >
            <IntakeNode
              intake={intake}
              landingName={names.get(draft.landingStageId) || "the first stage"}
              selected={selectedNode === INTAKE_NODE}
              onSelect={() => onSelect(INTAKE_NODE)}
            />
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
                  {...facts}
                  selected={selectedNode === stage.stageId}
                  onSelect={() => onSelect(stage.stageId)}
                />
              );
            })}
          </ol>
        </div>
      </div>
      <MapLegend />
    </div>
  );
}

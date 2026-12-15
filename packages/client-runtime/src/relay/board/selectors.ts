import type {
  BoardCardJob,
  BoardCardSummary,
  BoardCardTrail,
  BoardIntake,
  BoardSnapshot,
  BoardStage,
  BoardTrailVisit,
  CardStop,
  VisitEntry,
} from "@t3tools/contracts/boards";
import type { WorkflowRouteOutcome } from "@t3tools/contracts/workflows";

export interface BoardLane {
  readonly stage: BoardStage;
  readonly holding: boolean;
  readonly landing: boolean;
  readonly cards: ReadonlyArray<BoardCardSummary>;
}

export function boardLanes(snapshot: BoardSnapshot): ReadonlyArray<BoardLane> {
  const { board } = snapshot;
  if (!board) return [];
  const byStage = new Map<string, BoardCardSummary[]>();
  for (const card of snapshot.cards) {
    const lane = byStage.get(card.stageId);
    if (lane) lane.push(card);
    else byStage.set(card.stageId, [card]);
  }
  return board.stages.map((stage) => ({
    stage,
    holding: stage.steps.length === 0,
    landing: stage.stageId === board.landingStageId,
    cards: byStage.get(stage.stageId) ?? [],
  }));
}

export type BoardJobState =
  | "waiting_vm"
  | "running"
  | "needs_you"
  | "cancelling"
  | "done"
  | "failed"
  | "cancelled";

export const boardJobStateLabels: Record<BoardJobState, string> = {
  waiting_vm: "Waiting for a VM",
  running: "Running",
  needs_you: "Needs you",
  cancelling: "Cancelling",
  done: "Done",
  failed: "Failed",
  cancelled: "Cancelled",
};

const endedStatuses = new Set<BoardCardJob["status"]>(["done", "failed", "cancelled"]);
const waitingStatuses = new Set<BoardCardJob["status"]>([
  "queued",
  "dispatching",
  "preparing",
  "waiting_capacity",
]);

const boardJobEnded = (job: Pick<BoardCardJob, "status"> | null) =>
  job === null || endedStatuses.has(job.status);

export function boardJobState(job: BoardCardJob | null): BoardJobState | null {
  if (!job) return null;
  if (
    job.status === "done" ||
    job.status === "failed" ||
    job.status === "cancelled" ||
    job.status === "cancelling"
  )
    return job.status;
  if (job.needsAttention) return "needs_you";
  return waitingStatuses.has(job.status) ? "waiting_vm" : "running";
}

export const cardJobState = (card: Pick<BoardCardSummary, "job" | "stop">) =>
  card.stop ? null : boardJobState(card.job);

export function jobAttentionAction(status: BoardCardJob["status"] | null) {
  if (status === "awaiting_review") return "Answer the Review";
  if (status === "awaiting_input") return "Answer the Input";
  return "Waiting for you";
}

export function cardAction(card: Pick<BoardCardSummary, "job" | "stop">) {
  if (card.stop) return "Decide what to do";
  const { job } = card;
  if (!job?.needsAttention || boardJobEnded(job)) return null;
  return jobAttentionAction(job.status);
}

export const cardStopLabels: Record<CardStop["reason"], string> = {
  job_failed: "The stage's job failed",
  job_cancelled: "The stage's job was cancelled",
  route_invalid: "The agent gave no usable route",
  needs_attention: "Sent back too many times",
};

export type TrailTone = "neutral" | "person" | "reset" | "agent" | "stop";

export interface TrailStep {
  readonly position: number;
  readonly stageId: string;
  readonly stageName: string;
  readonly tone: TrailTone;
}

export interface RouteTrail {
  readonly steps: ReadonlyArray<TrailStep>;
  readonly earlier: number;
}

const trailTone = ({ by, reset, stopped }: BoardTrailVisit): TrailTone =>
  stopped ? "stop" : reset ? "reset" : by === "linear" ? "neutral" : by;

export function cardRouteTrail(
  card: Pick<BoardCardSummary, "stageId" | "stop">,
  currentStageName: string,
  trail: BoardCardTrail | undefined,
): RouteTrail {
  if (!trail || trail.visits.length === 0)
    return {
      steps: [
        {
          position: 1,
          stageId: card.stageId,
          stageName: currentStageName,
          tone: card.stop ? "stop" : "neutral",
        },
      ],
      earlier: 0,
    };
  const earlier = Math.max(0, trail.visitCount - trail.visits.length);
  return {
    steps: trail.visits.map((visit, index) => ({
      position: earlier + index + 1,
      stageId: visit.stageId,
      stageName: visit.stageName,
      tone: trailTone(visit),
    })),
    earlier,
  };
}

export function canRunStageAgain(
  card: Pick<BoardCardSummary, "state" | "stop" | "job">,
  stage: Pick<BoardStage, "steps"> | undefined,
) {
  return (
    card.state === "open" &&
    card.stop !== null &&
    stage !== undefined &&
    stage.steps.length > 0 &&
    boardJobEnded(card.job)
  );
}

export type MoveCancellation = "job" | "review" | "input";

export const moveCancellationLabels: Record<MoveCancellation, string> = {
  job: "the stage's running job",
  review: "the Review waiting for approval",
  input: "the request waiting for input",
};

export function moveCancellation(card: Pick<BoardCardSummary, "job">): MoveCancellation | null {
  const { job } = card;
  if (boardJobEnded(job)) return null;
  if (job?.status === "awaiting_review") return "review";
  if (job?.status === "awaiting_input") return "input";
  return "job";
}

export function moveTargets(snapshot: BoardSnapshot, card: Pick<BoardCardSummary, "stageId">) {
  return snapshot.board?.stages.filter((stage) => stage.stageId !== card.stageId) ?? [];
}

export function boardStage(snapshot: BoardSnapshot, stageId: string) {
  return snapshot.board?.stages.find((stage) => stage.stageId === stageId);
}

export function intakeStatus(intake: Pick<BoardIntake, "enabled" | "needsGrant"> | null) {
  if (!intake) return "missing";
  if (!intake.enabled) return "off";
  return intake.needsGrant ? "needs_grant" : "on";
}

export function intakeNotice(snapshot: BoardSnapshot) {
  if (!snapshot.board || !snapshot.canEdit) return null;
  const status = intakeStatus(snapshot.board.intake);
  return status === "on" ? null : status;
}

export function agentRouteChoice(
  steps: ReadonlyArray<{ readonly route?: WorkflowRouteOutcome | undefined }> | undefined,
): string | null {
  const list = steps ?? [];
  for (let index = list.length - 1; index >= 0; index -= 1) {
    const route = list[index]?.route;
    if (route) return route.kind === "chosen" ? route.stageId : null;
  }
  return null;
}

export interface ReviewRouteOption {
  readonly stageId: string;
  readonly name: string;
  readonly isDefault: boolean;
  readonly chosenByAgent: boolean;
}

export function reviewRouteOptions(
  stage: Pick<BoardStage, "routes" | "defaultRoute">,
  stages: ReadonlyArray<Pick<BoardStage, "stageId" | "name">>,
  agentChoice: string | null,
): ReadonlyArray<ReviewRouteOption> {
  const names = new Map(stages.map(({ stageId, name }) => [stageId, name]));
  return stage.routes.flatMap((stageId) => {
    const name = names.get(stageId);
    return name === undefined
      ? []
      : [
          {
            stageId,
            name,
            isDefault: stageId === stage.defaultRoute,
            chosenByAgent: stageId === agentChoice,
          },
        ];
  });
}

export const selectedReviewRoute = (
  options: ReadonlyArray<ReviewRouteOption>,
  chosen: string | null,
) =>
  options.find((option) => option.stageId === chosen)?.stageId ??
  options.find((option) => option.isDefault)?.stageId ??
  options[0]?.stageId ??
  null;

export function visitEntryLabel(entry: VisitEntry, personName: (userId: string) => string) {
  if (entry.by === "linear") return "Arrived from Linear";
  if (entry.by === "person")
    return `${entry.reset ? "Reset" : "Moved"} by ${personName(entry.userId)}`;
  return entry.reason ? `Moved by an agent: ${entry.reason}` : "Moved by an agent";
}

const HANDOFF_NOTE_PREVIEW = 280;

export const handoffNotePreview = (note: string) =>
  note.length > HANDOFF_NOTE_PREVIEW ? `${note.slice(0, HANDOFF_NOTE_PREVIEW).trimEnd()}…` : null;

import * as Schema from "effect/Schema";
import { TrimmedNonEmptyString } from "./baseSchemas.ts";
import {
  RepositoryWorkflowJob,
  WORKFLOW_CONVERSATION_REASON_LIMIT,
  WORKFLOW_HANDOFF_NOTE_LIMIT,
  WORKFLOW_MAX_STEPS,
  WORKFLOW_STAGE_DESCRIPTION_LIMIT,
  WorkflowQueueReason,
  WorkflowStep,
  workflowDefinitionError,
} from "./workflows.ts";

export const BOARD_MAX_STAGES = 20;
export const BOARD_STAGE_DESCRIPTION_LIMIT = WORKFLOW_STAGE_DESCRIPTION_LIMIT;
export const BOARD_HANDOFF_NOTE_LIMIT = WORKFLOW_HANDOFF_NOTE_LIMIT;
export const BOARD_SNAPSHOT_CARD_LIMIT = 500;
export const BOARD_CLOSED_CARD_PAGE_SIZE = 50;
export const BOARD_STOP_DETAIL_LIMIT = 2_000;

const Label = TrimmedNonEmptyString.check(Schema.isMaxLength(120));
const Revision = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));
const Timestamp = Schema.String;
const RecordId = TrimmedNonEmptyString.check(Schema.isMaxLength(64));
const IssueRef = TrimmedNonEmptyString.check(Schema.isMaxLength(191));

export const BoardStageId = RecordId;
export const BoardCardId = RecordId;
export const StageVisitId = RecordId;

export const BoardStage = Schema.Struct({
  stageId: BoardStageId,
  name: Label,
  description: Schema.String.check(Schema.isMaxLength(BOARD_STAGE_DESCRIPTION_LIMIT)),
  steps: Schema.Array(WorkflowStep).check(Schema.isMaxLength(WORKFLOW_MAX_STEPS)),
  routes: Schema.Array(BoardStageId),
  defaultRoute: Schema.NullOr(BoardStageId),
});
export type BoardStage = typeof BoardStage.Type;

const BoardDefinitionFields = {
  baseBranch: Schema.NullOr(TrimmedNonEmptyString),
  landingStageId: BoardStageId,
  stages: Schema.Array(BoardStage),
};

export function boardDefinitionError(definition: {
  readonly landingStageId: string;
  readonly stages: ReadonlyArray<BoardStage>;
}): string | null {
  const { stages } = definition;
  if (stages.length > BOARD_MAX_STAGES)
    return `A board can have at most ${BOARD_MAX_STAGES} stages.`;
  const ids = new Set(stages.map((stage) => stage.stageId));
  if (ids.size !== stages.length) return "Each stage needs a unique ID.";
  const names = new Set<string>();
  for (const stage of stages) {
    const key = stage.name.toLowerCase();
    if (names.has(key)) return `Each stage needs a unique name; "${stage.name}" is used twice.`;
    names.add(key);
  }
  if (!ids.has(definition.landingStageId)) return "The landing stage is not on this board.";
  for (const stage of stages) {
    const error = boardStageError(stage, ids);
    if (error) return error;
  }
  return null;
}

export function boardStageError(stage: BoardStage, stageIds: ReadonlySet<string>): string | null {
  const name = `"${stage.name}"`;
  if (stage.steps.length === 0)
    return stage.routes.length > 0 || stage.defaultRoute !== null
      ? `${name} has no steps, so it cannot have routes.`
      : null;
  const stepsError = workflowDefinitionError(stage.steps);
  if (stepsError) return `${name}: ${stepsError}`;
  if (stage.routes.length === 0) return `${name} needs at least one route.`;
  if (new Set(stage.routes).size !== stage.routes.length)
    return `${name} lists the same route twice.`;
  if (stage.routes.includes(stage.stageId)) return `${name} cannot route to itself.`;
  if (stage.routes.some((route) => !stageIds.has(route)))
    return `${name} routes to a stage that is not on this board.`;
  if (stage.defaultRoute === null || !stage.routes.includes(stage.defaultRoute))
    return `${name} needs a default route among its routes.`;
  return null;
}

export const BoardDefinition = Schema.Struct(BoardDefinitionFields).check(
  Schema.makeFilter((definition) => boardDefinitionError(definition) ?? true),
);
export type BoardDefinition = typeof BoardDefinition.Type;

export const BOARD_INTAKE_MAX_LABELS = 100;

const BoardIntakeSettingsFields = {
  enabled: Schema.Boolean,
  grantId: IssueRef,
  teamId: IssueRef,
  stateId: IssueRef,
  labelIds: Schema.Array(IssueRef).check(Schema.isMaxLength(BOARD_INTAKE_MAX_LABELS)),
  inProgressStateId: Schema.NullOr(IssueRef),
};

export const BoardIntakeSettings = Schema.Struct(BoardIntakeSettingsFields).check(
  Schema.makeFilter(
    (intake) =>
      intake.inProgressStateId !== intake.stateId ||
      "The In Progress status must differ from the intake status.",
  ),
);
export type BoardIntakeSettings = typeof BoardIntakeSettings.Type;

export const BoardIntakeBackfill = Schema.Struct({
  outcome: Schema.Literals(["done", "failed"]),
  cards: Schema.Int,
  detail: Schema.String,
  at: Timestamp,
});
export type BoardIntakeBackfill = typeof BoardIntakeBackfill.Type;

export const BoardIntake = Schema.Struct({
  ...BoardIntakeSettingsFields,
  workspaceId: IssueRef,
  effectiveAfter: Schema.NullOr(Timestamp),
  backfill: Schema.NullOr(BoardIntakeBackfill),
  needsGrant: Schema.Boolean,
});
export type BoardIntake = typeof BoardIntake.Type;

export const SaveBoardIntake = Schema.Struct({
  expectedRevision: Revision,
  intake: BoardIntakeSettings,
});
export type SaveBoardIntake = typeof SaveBoardIntake.Type;

export const BoardLeftOutWorkflow = Schema.Struct({
  name: Schema.String.check(Schema.isMaxLength(120)),
  reason: Schema.String.check(Schema.isMaxLength(500)),
});
export type BoardLeftOutWorkflow = typeof BoardLeftOutWorkflow.Type;

export const Board = Schema.Struct({
  ...BoardDefinitionFields,
  intake: Schema.NullOr(BoardIntake),
  leftOutWorkflows: Schema.optionalKey(Schema.Array(BoardLeftOutWorkflow)),
  boardId: RecordId,
  organizationId: TrimmedNonEmptyString,
  repositoryId: TrimmedNonEmptyString,
  revision: Revision,
  copiedFromRepositoryId: Schema.NullOr(TrimmedNonEmptyString),
  createdAt: Timestamp,
  updatedAt: Timestamp,
});
export type Board = typeof Board.Type;

export const BoardIssue = Schema.Struct({
  workspaceId: IssueRef,
  issueId: IssueRef,
  identifier: Schema.String.check(Schema.isMaxLength(1024)),
  title: Schema.String.check(Schema.isMaxLength(4096)),
  url: Schema.String.check(Schema.isMaxLength(2048)),
});
export type BoardIssue = typeof BoardIssue.Type;

export const CardStop = Schema.Struct({
  reason: Schema.Literals(["job_failed", "job_cancelled", "route_invalid", "needs_attention"]),
  detail: Schema.String.check(Schema.isMaxLength(BOARD_STOP_DETAIL_LIMIT)),
  at: Timestamp,
});
export type CardStop = typeof CardStop.Type;

export const BoardCard = Schema.Struct({
  cardId: BoardCardId,
  boardId: RecordId,
  repositoryId: TrimmedNonEmptyString,
  issue: BoardIssue,
  stageId: BoardStageId,
  state: Schema.Literals(["open", "closed"]),
  stop: Schema.NullOr(CardStop),
  activeVisitId: Schema.NullOr(StageVisitId),
  firstAgentStartedAt: Schema.NullOr(Timestamp),
  revision: Revision,
  openedAt: Timestamp,
  closedAt: Schema.NullOr(Timestamp),
});
export type BoardCard = typeof BoardCard.Type;

export const BoardCardJob = Schema.Struct({
  jobId: TrimmedNonEmptyString,
  status: RepositoryWorkflowJob.fields.status,
  queueReason: Schema.NullOr(WorkflowQueueReason),
  needsAttention: Schema.Boolean,
});
export type BoardCardJob = typeof BoardCardJob.Type;

export const BoardCardSummary = Schema.Struct({
  ...BoardCard.fields,
  job: Schema.NullOr(BoardCardJob),
});
export type BoardCardSummary = typeof BoardCardSummary.Type;

export const VisitEntry = Schema.Union([
  Schema.Struct({ by: Schema.Literal("linear") }),
  Schema.Struct({
    by: Schema.Literal("person"),
    userId: TrimmedNonEmptyString,
    reset: Schema.optionalKey(Schema.Literal(true)),
  }),
  Schema.Struct({
    by: Schema.Literal("agent"),
    fromVisitId: StageVisitId,
    reason: Schema.String.check(Schema.isMaxLength(WORKFLOW_CONVERSATION_REASON_LIMIT)),
  }),
]);
export type VisitEntry = typeof VisitEntry.Type;

export const HandoffNote = TrimmedNonEmptyString.check(
  Schema.isMaxLength(BOARD_HANDOFF_NOTE_LIMIT),
);

export const StageVisit = Schema.Struct({
  visitId: StageVisitId,
  cardId: BoardCardId,
  stageId: BoardStageId,
  stageName: Label,
  entry: VisitEntry,
  jobIds: Schema.Array(TrimmedNonEmptyString),
  handoffNote: Schema.NullOr(HandoffNote),
  enteredAt: Timestamp,
  leftAt: Schema.NullOr(Timestamp),
});
export type StageVisit = typeof StageVisit.Type;

export const CreateBoard = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("empty") }),
  Schema.Struct({ kind: Schema.Literal("copy"), repositoryId: TrimmedNonEmptyString }),
]);
export type CreateBoard = typeof CreateBoard.Type;

export const SaveBoard = Schema.Struct({
  expectedRevision: Revision,
  definition: BoardDefinition,
});
export type SaveBoard = typeof SaveBoard.Type;

export const BOARD_TRAIL_VISIT_LIMIT = 20;

export const BoardTrailVisit = Schema.Struct({
  stageId: BoardStageId,
  stageName: Label,
  by: Schema.Literals(["linear", "person", "agent"]),
  reset: Schema.optionalKey(Schema.Literal(true)),
  stopped: Schema.Boolean,
});
export type BoardTrailVisit = typeof BoardTrailVisit.Type;

export const BoardCardTrail = Schema.Struct({
  visitCount: Schema.Int,
  visits: Schema.Array(BoardTrailVisit).check(Schema.isMaxLength(BOARD_TRAIL_VISIT_LIMIT)),
});
export type BoardCardTrail = typeof BoardCardTrail.Type;

export const BoardSnapshot = Schema.Struct({
  board: Schema.NullOr(Board),
  canEdit: Schema.Boolean,
  cards: Schema.Array(BoardCardSummary),
  truncated: Schema.Boolean,
  trails: Schema.optionalKey(Schema.Record(BoardCardId, BoardCardTrail)),
});
export type BoardSnapshot = typeof BoardSnapshot.Type;

export const BoardCardWorkspace = Schema.Struct({
  threadId: TrimmedNonEmptyString,
  branch: TrimmedNonEmptyString,
  pullRequest: Schema.NullOr(Schema.Struct({ number: Schema.Int, url: TrimmedNonEmptyString })),
  conversationJobId: Schema.NullOr(TrimmedNonEmptyString),
});
export type BoardCardWorkspace = typeof BoardCardWorkspace.Type;

export const BoardCardDetail = Schema.Struct({
  card: BoardCard,
  visits: Schema.Array(StageVisit),
  workspace: Schema.optionalKey(Schema.NullOr(BoardCardWorkspace)),
});
export type BoardCardDetail = typeof BoardCardDetail.Type;

export const MoveBoardCard = Schema.Struct({
  expectedRevision: Revision,
  stageId: BoardStageId,
  cancelRunningJob: Schema.optional(Schema.Boolean),
});
export type MoveBoardCard = typeof MoveBoardCard.Type;

export const RunBoardStageAgain = Schema.Struct({ expectedRevision: Revision });
export type RunBoardStageAgain = typeof RunBoardStageAgain.Type;

export const ResetBoardCard = Schema.Struct({ expectedRevision: Revision });
export type ResetBoardCard = typeof ResetBoardCard.Type;

export const ClosedCardPageQuery = Schema.Struct({
  state: Schema.Literal("closed"),
  cursor: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(256))),
});
export type ClosedCardPageQuery = typeof ClosedCardPageQuery.Type;

export const ClosedCardPage = Schema.Struct({
  cards: Schema.Array(BoardCard),
  nextCursor: Schema.NullOr(Schema.String),
});
export type ClosedCardPage = typeof ClosedCardPage.Type;

export const BoardSource = Schema.Struct({
  repositoryId: TrimmedNonEmptyString,
  repositoryName: Schema.String,
  stageCount: Schema.Int,
});
export type BoardSource = typeof BoardSource.Type;

export const BoardSourceList = Schema.Struct({ sources: Schema.Array(BoardSource) });
export type BoardSourceList = typeof BoardSourceList.Type;

export const BOARD_ATTENTION_LIMIT = 100;

export const BoardAttentionCard = Schema.Struct({
  cardId: BoardCardId,
  repositoryId: TrimmedNonEmptyString,
  repositoryName: Schema.String,
  issueIdentifier: BoardIssue.fields.identifier,
  title: BoardIssue.fields.title,
  stageId: BoardStageId,
  stageName: Schema.String,
  stagePosition: Schema.Int,
  stopReason: Schema.NullOr(CardStop.fields.reason),
  jobStatus: Schema.NullOr(BoardCardJob.fields.status),
  since: Timestamp,
});
export type BoardAttentionCard = typeof BoardAttentionCard.Type;

export const BoardAttentionList = Schema.Struct({
  organizationId: Schema.NullOr(TrimmedNonEmptyString),
  cards: Schema.Array(BoardAttentionCard),
  truncated: Schema.Boolean,
});
export type BoardAttentionList = typeof BoardAttentionList.Type;

import * as Schema from "effect/Schema";
import * as SchemaTransformation from "effect/SchemaTransformation";
import {
  EnvironmentId,
  PositiveInt,
  ProjectId,
  ThreadId,
  TrimmedNonEmptyString,
} from "./baseSchemas.ts";
import { WorkflowOrigin, WorkflowOriginSummary } from "./workflowOrigin.ts";
import { OrganizationSkillSelection } from "./organizationSkill.ts";
import { ModelSelection } from "./orchestration.ts";
import { UserInputQuestionOption } from "./providerRuntime.ts";
import { ServerProviderModel } from "./server.ts";

const Label = TrimmedNonEmptyString.check(Schema.isMaxLength(120));
const Instruction = TrimmedNonEmptyString.check(Schema.isMaxLength(32_000));
const Revision = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));

export const WORKFLOW_RESPONSE_SUMMARY_COUNT_LIMIT = 100;
export const WORKFLOW_RESPONSE_SUMMARY_TEXT_LIMIT = 500;
export const WORKFLOW_MAX_STEPS = 32;
export const WORKFLOW_VM_DEFAULT_CODEX_MODEL = "gpt-6.1-sol";
export const WORKFLOW_VM_DEFAULT_CODEX_REASONING_EFFORT = "high";
export const WORKFLOW_COMMIT_SUBJECT_LIMIT = 100;
export const WORKFLOW_AGENT_ACTIVITY_MESSAGE_LIMIT = 500;
export const WORKFLOW_AGENT_MESSAGE_PAGE_SIZE = 20;
/** Answers per Conversation step generation; Done stays available past it. */
export const WORKFLOW_CONVERSATION_ROUND_LIMIT = 50;
export const WORKFLOW_CONVERSATION_DETAILS_LIMIT = 8_000;
export const WORKFLOW_CONVERSATION_REASON_LIMIT = 500;
export const WORKFLOW_ROUTE_REASON_LIMIT = 500;
export const WORKFLOW_HANDOFF_NOTE_LIMIT = 8_000;
export const WORKFLOW_STAGE_DESCRIPTION_LIMIT = 500;
export const WORKFLOW_MAX_STAGE_ROUTES = 19;
export const WORKFLOW_CONVERSATION_OPTION_LIMIT = 4;
/** The `value` of a Conversation option that ends the step instead of answering. */
export const WORKFLOW_CONVERSATION_FINISH = "workflow:finish";

// The relay journal stores each thread's cursor in a PostgreSQL integer.
const MessageCursor = PositiveInt.check(Schema.isLessThanOrEqualTo(2_147_483_647));
const MessageCursorFromString = Schema.NumberFromString.pipe(Schema.decodeTo(MessageCursor));
/** A bare cursor reads earlier replies. Use after:<cursor> to page forward. */
export const WorkflowAgentMessageQuery = Schema.Union([
  Schema.Literal("latest"),
  MessageCursorFromString,
  Schema.TemplateLiteralParser(["after:", MessageCursorFromString]).pipe(
    Schema.decodeTo(
      Schema.Struct({ after: MessageCursor }),
      SchemaTransformation.transform({
        decode: ([, after]) => ({ after }),
        encode: ({ after }) => ["after:", after] as const,
      }),
    ),
  ),
]);
export type WorkflowAgentMessageQuery = typeof WorkflowAgentMessageQuery.Type;

export const WorkflowAgentMessagePage = Schema.Struct({
  before: Schema.NullOr(MessageCursor),
  nextBefore: Schema.NullOr(MessageCursor),
  after: Schema.optionalKey(MessageCursor),
  nextAfter: Schema.optionalKey(Schema.NullOr(MessageCursor)),
  messages: Schema.Array(
    Schema.Struct({
      cursor: MessageCursor,
      text: Schema.String,
      truncated: Schema.Boolean,
      createdAt: Schema.String,
      updatedAt: Schema.String,
    }),
  ),
});
export type WorkflowAgentMessagePage = typeof WorkflowAgentMessagePage.Type;

/**
 * The first Agent prompt keeps its original ID even when an Input step precedes it.
 * Conversation rounds after the first get their own IDs so each answer starts a new turn.
 */
export function workflowAgentPromptId(
  jobId: string,
  stepId: string | undefined,
  generation: number,
  hasPreviousAgentResult: boolean,
  retryAttempt = 0,
  round = 0,
) {
  if (round > 0) {
    const base = `workflow:${jobId}:step:${stepId}:${generation}:round:${round}`;
    return retryAttempt > 0 ? `${base}:retry:${retryAttempt}:prompt` : `${base}:prompt`;
  }
  if (retryAttempt > 0)
    return `workflow:${jobId}:step:${stepId}:${generation}:retry:${retryAttempt}:prompt`;
  return generation === 0 && !hasPreviousAgentResult
    ? `workflow:${jobId}:prompt`
    : `workflow:${jobId}:step:${stepId}:${generation}:prompt`;
}

export function workflowCommitSubjectError(template: string): string | null {
  if (Array.from(template.trim()).length > WORKFLOW_COMMIT_SUBJECT_LIMIT)
    return "Keep the commit subject within 100 characters.";
  if (/\p{Cc}|\u2028|\u2029/u.test(template)) return "Enter a single-line commit subject.";
  const literals = template.replaceAll(/\{\{(?:workflowName|issueKey)\}\}/gu, "");
  if (/\{\{|\}\}/u.test(literals)) return "Use {{workflowName}} or {{issueKey}} for placeholders.";
  return null;
}

export function resolveWorkflowCommitSubject(
  template: string | undefined,
  workflowName: string,
  issueKey: string | undefined,
): string | null {
  const name = workflowName.replace(/[\s\p{Cc}]+/gu, " ").trim() || "workflow result";
  if (!template) return `chore: update ${Array.from(name).slice(0, 85).join("")}`;
  if (template.includes("{{issueKey}}") && !/^[A-Za-z0-9][A-Za-z0-9_-]*-\d+$/u.test(issueKey ?? ""))
    return null;
  const subject = template.replaceAll(/\{\{(workflowName|issueKey)\}\}/gu, (_, key: string) =>
    key === "workflowName" ? name : (issueKey ?? ""),
  );
  return subject.trim();
}

export function prepareWorkflowCommitSubject(
  template: string | undefined,
  workflowName: string,
  issueKey: string | undefined,
) {
  const subject = resolveWorkflowCommitSubject(template, workflowName, issueKey);
  if (subject === null)
    return {
      error: "This Push step uses {{issueKey}}. It needs a run triggered by a Linear issue.",
    };
  if (Array.from(subject).length > WORKFLOW_COMMIT_SUBJECT_LIMIT)
    return {
      error: `The commit subject exceeds ${WORKFLOW_COMMIT_SUBJECT_LIMIT} characters after substitution. Shorten the Push step's commit subject and start a new run.`,
    };
  return { subject };
}

/** An Agent step that asks a person questions until they carry on. */
export const WorkflowConversation = Schema.Struct({
  role: Schema.Literals(["maintainer", "member"]),
  /** Finish without asking anyone when the agent's first turn has no questions. */
  skipWhenNoQuestions: Schema.optional(Schema.Literal(true)),
});
export type WorkflowConversation = typeof WorkflowConversation.Type;
export const WorkflowAgentStep = Schema.Struct({
  id: Label,
  kind: Schema.Literal("agent"),
  title: Label,
  instruction: Instruction,
  organizationSkills: Schema.optional(OrganizationSkillSelection),
  runtimeMode: Schema.optional(Schema.Literal("approval-required")),
  modelSelection: Schema.NullOr(ModelSelection),
  conversation: Schema.optional(WorkflowConversation),
});
export const WorkflowReviewStep = Schema.Struct({
  id: Label,
  kind: Schema.Literal("review"),
  title: Label,
  role: Schema.Literals(["maintainer", "member"]),
  reworkStepId: Schema.optional(Label),
});
export const WorkflowInputStep = Schema.Struct({
  id: Label,
  kind: Schema.Literal("input"),
  title: Label,
  question: Instruction,
  role: Schema.Literals(["maintainer", "member"]),
});
export const WorkflowActionStep = Schema.Struct({
  id: Label,
  kind: Schema.Literal("action"),
  title: Label,
  action: Schema.Literals(["push", "open_pull_request"]),
  commitSubject: Schema.optional(
    TrimmedNonEmptyString.check(
      Schema.makeFilter((subject) => workflowCommitSubjectError(subject) ?? true),
    ),
  ),
}).check(Schema.makeFilter((step) => step.action === "push" || step.commitSubject === undefined));
export const WorkflowStep = Schema.Union([
  WorkflowActionStep,
  WorkflowAgentStep,
  WorkflowReviewStep,
  WorkflowInputStep,
]);
export type WorkflowStep = typeof WorkflowStep.Type;

export function workflowPublishingPrerequisites(steps: ReadonlyArray<WorkflowStep>, index: number) {
  const preceding = steps.slice(0, index);
  const agentIndex = preceding.findLastIndex((step) => step.kind === "agent");
  return {
    agent: preceding[agentIndex],
    push:
      agentIndex < 0
        ? undefined
        : preceding
            .slice(agentIndex + 1)
            .findLast((step) => step.kind === "action" && step.action === "push"),
  };
}

/** Sequential workflows use stable IDs; reviews can send work to an earlier Agent. */
export function workflowDefinitionError(steps: ReadonlyArray<WorkflowStep>): string | null {
  if (!steps.some((step) => step.kind === "agent")) return "A workflow needs an Agent step.";
  const ids = new Set<string>();
  for (const [index, step] of steps.entries()) {
    if (ids.has(step.id)) return "Each workflow step needs a unique ID.";
    ids.add(step.id);
    if (step.kind === "action") {
      const { agent, push } = workflowPublishingPrerequisites(steps, index);
      if (!agent) return "Publishing must follow an Agent step.";
      if (step.action === "open_pull_request" && !push)
        return "Open PR needs a Push branch step after the latest Agent.";
    }
    if (step.kind !== "review") continue;
    const earlier = steps.slice(0, index).filter((candidate) => candidate.kind === "agent");
    if (!earlier.length) return "Review must follow an Agent step.";
    if (step.reworkStepId && !earlier.some((candidate) => candidate.id === step.reworkStepId))
      return "Request changes must return to an earlier Agent step.";
  }
  return null;
}
export const WorkflowMachineTarget = Schema.Struct({
  kind: Schema.Literal("machine"),
  environmentId: EnvironmentId,
  projectId: ProjectId,
});
export type WorkflowMachineTarget = typeof WorkflowMachineTarget.Type;
export const WorkflowVmTarget = Schema.Struct({
  kind: Schema.Literal("vm"),
  baseBranch: Schema.NullOr(TrimmedNonEmptyString),
});
export const WorkflowTarget = Schema.Union([WorkflowMachineTarget, WorkflowVmTarget]);
export type WorkflowTarget = typeof WorkflowTarget.Type;
/** Saved intent is independent of the execution binding accepted by a job. */
export const WorkflowRuntime = Schema.Union([
  WorkflowMachineTarget,
  Schema.Struct({ kind: Schema.Literal("vm"), threadId: ThreadId }),
]);
export type WorkflowRuntime = typeof WorkflowRuntime.Type;
export const WorkflowVmDispatchBinding = Schema.Struct({
  jobId: TrimmedNonEmptyString,
  cardId: Schema.optionalKey(TrimmedNonEmptyString),
  organizationId: TrimmedNonEmptyString,
  repositoryId: TrimmedNonEmptyString,
  threadId: ThreadId,
  allocationId: TrimmedNonEmptyString,
  environmentId: EnvironmentId,
  generation: Schema.Int.check(Schema.isGreaterThan(0)),
  operationId: TrimmedNonEmptyString,
  projectId: ProjectId,
});
export type WorkflowVmDispatchBinding = typeof WorkflowVmDispatchBinding.Type;
export const WORKFLOW_PROTOCOL = 10;
export const WORKFLOW_VM_PUBLISHING_PROTOCOL = 2;
const WorkflowVmPublishingProtocol = Schema.Int.check(Schema.isGreaterThan(0));

const WorkflowGitObjectId = Schema.String.check(Schema.isPattern(/^[0-9a-f]{40}$/u));
const WorkflowPublicationId = TrimmedNonEmptyString.check(Schema.isMaxLength(256));
const WorkflowPublicationCommit = Schema.String.check(Schema.isMaxLength(174_764));
export const WorkflowVmPublishingAction = Schema.Struct({
  actionId: WorkflowPublicationId,
  stepId: Label,
  stepGeneration: Revision,
  operation: WorkflowActionStep.fields.action,
  resultTurnId: WorkflowPublicationId,
  checkpointRef: WorkflowPublicationId,
  tree: WorkflowGitObjectId,
  parent: WorkflowGitObjectId,
  commitSha: Schema.NullOr(WorkflowGitObjectId),
  oldRemoteSha: Schema.NullOr(WorkflowGitObjectId),
  pullRequestUrl: Schema.NullOr(Schema.String.check(Schema.isMaxLength(2048))),
});
export type WorkflowVmPublishingAction = typeof WorkflowVmPublishingAction.Type;
export const WorkflowVmPublishingOutcome = Schema.Struct({
  commitSha: WorkflowGitObjectId,
  pullRequestUrl: WorkflowVmPublishingAction.fields.pullRequestUrl,
});
export type WorkflowVmPublishingOutcome = typeof WorkflowVmPublishingOutcome.Type;
export const WorkflowVmPublishingRestore = Schema.Struct({
  action: WorkflowVmPublishingAction,
  outcome: Schema.NullOr(WorkflowVmPublishingOutcome),
  previousPush: Schema.NullOr(
    Schema.Struct({
      ...WorkflowVmPublishingAction.fields,
      outcome: WorkflowVmPublishingOutcome,
    }),
  ),
  completedActions: Schema.Array(
    Schema.Struct({
      ...WorkflowVmPublishingAction.fields,
      outcome: WorkflowVmPublishingOutcome,
    }),
  ),
  expectedRevision: Revision,
  latestPublicationRevision: Revision,
  responses: Schema.Array(Schema.suspend(() => WorkflowResponseSummary)),
});
export type WorkflowVmPublishingRestore = typeof WorkflowVmPublishingRestore.Type;
export const WorkflowVmPublishingRequest = Schema.Struct({
  generation: WorkflowVmDispatchBinding.fields.generation,
  jobId: WorkflowPublicationId,
  vmPublishingProtocol: Schema.optional(WorkflowVmPublishingProtocol),
  action: WorkflowVmPublishingAction,
  request: Schema.Union([
    Schema.Struct({
      kind: Schema.Literal("credential"),
      access: Schema.Literals(["read", "push", "open_pull_request"]),
    }),
    Schema.Struct({ kind: Schema.Literal("retain"), commit: WorkflowPublicationCommit }),
    Schema.Struct({ kind: Schema.Literal("recover_commit"), sha: WorkflowGitObjectId }),
    Schema.Struct({
      kind: Schema.Literal("arm"),
      commandId: Schema.String.check(Schema.isUUID()),
      pid: Schema.Int.check(Schema.isGreaterThan(0)),
      identity: WorkflowPublicationId,
    }),
    Schema.Struct({
      kind: Schema.Literal("stop"),
      commandId: Schema.String.check(Schema.isUUID()),
    }),
    Schema.Struct({ kind: Schema.Literal("can_create_pull") }),
    Schema.Struct({
      kind: Schema.Literal("record_pull"),
      url: Schema.String.check(Schema.isMaxLength(2048)),
    }),
    Schema.Struct({
      kind: Schema.Literal("reject_pull_authorization"),
      commandId: Schema.String.check(Schema.isUUID()),
    }),
    Schema.Struct({ kind: Schema.Literal("settle"), outcome: WorkflowVmPublishingOutcome }),
  ]),
});
export type WorkflowVmPublishingRequest = typeof WorkflowVmPublishingRequest.Type;
export const WorkflowVmPublishingResponse = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("ok") }),
  Schema.Struct({ kind: Schema.Literal("waiting_progress") }),
  Schema.Struct({
    kind: Schema.Literal("credential"),
    token: TrimmedNonEmptyString,
    expiresAt: Schema.String,
    bot: Schema.Struct({ name: TrimmedNonEmptyString, email: TrimmedNonEmptyString }),
  }),
  Schema.Struct({
    kind: Schema.Literal("commit"),
    commit: Schema.NullOr(WorkflowPublicationCommit),
  }),
  Schema.Struct({ kind: Schema.Literal("can_create_pull"), allowed: Schema.Boolean }),
]);
export type WorkflowVmPublishingResponse = typeof WorkflowVmPublishingResponse.Type;

const FollowUpPushOperationId = Schema.String.check(Schema.isUUID());
const WorkflowVmFollowUpBranch = TrimmedNonEmptyString.check(Schema.isMaxLength(150));
export const WORKFLOW_VM_FOLLOW_UP_MAX_BUNDLE_BYTES = 4 * 1024 * 1024;
const WorkflowVmFollowUpBundle = Schema.String.check(
  Schema.isMaxLength(Math.ceil(WORKFLOW_VM_FOLLOW_UP_MAX_BUNDLE_BYTES / 3) * 4),
);
export const WorkflowVmFollowUpPushInput = Schema.Struct({
  threadId: ThreadId,
  operationId: FollowUpPushOperationId,
});
export const WorkflowVmFollowUpPushResult = Schema.Struct({
  operationId: FollowUpPushOperationId,
  branch: WorkflowVmFollowUpBranch,
  commitSha: WorkflowGitObjectId,
  status: Schema.Literals(["pushed", "pending", "conflict", "failed"]),
  detail: Schema.NullOr(TrimmedNonEmptyString),
});
export type WorkflowVmFollowUpPushResult = typeof WorkflowVmFollowUpPushResult.Type;
export class WorkflowVmFollowUpPushError extends Schema.TaggedError<WorkflowVmFollowUpPushError>()(
  "WorkflowVmFollowUpPushError",
  { message: Schema.String },
) {}
const WorkflowVmFollowUpBaseline = Schema.Struct({
  branch: WorkflowVmFollowUpBranch,
  sha: WorkflowGitObjectId,
  treeSha: WorkflowGitObjectId,
  baseSha: WorkflowGitObjectId,
});
export type WorkflowVmFollowUpBaseline = typeof WorkflowVmFollowUpBaseline.Type;
export const WorkflowVmFollowUpPublishingRequest = Schema.Struct({
  generation: WorkflowVmDispatchBinding.fields.generation,
  jobId: WorkflowPublicationId,
  actorUserId: WorkflowPublicationId,
  operationId: FollowUpPushOperationId,
  request: Schema.Union([
    Schema.Struct({
      kind: Schema.Literal("read"),
      headSha: Schema.optionalKey(WorkflowGitObjectId),
    }),
    Schema.Struct({
      kind: Schema.Literal("prepare"),
      baseline: WorkflowVmFollowUpBaseline,
      sha: WorkflowGitObjectId,
      oldRemoteSha: Schema.NullOr(WorkflowGitObjectId),
      bundle: WorkflowVmFollowUpBundle,
    }),
    Schema.Struct({ kind: Schema.Literal("arm"), commandId: FollowUpPushOperationId }),
    Schema.Struct({ kind: Schema.Literal("confirm"), commandId: FollowUpPushOperationId }),
    Schema.Struct({ kind: Schema.Literal("stop"), commandId: FollowUpPushOperationId }),
  ]),
});
export type WorkflowVmFollowUpPublishingRequest = typeof WorkflowVmFollowUpPublishingRequest.Type;
export const WorkflowVmFollowUpPublishingResponse = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("ok") }),
  Schema.Struct({
    kind: Schema.Literal("prepare"),
    sha: Schema.NullOr(WorkflowGitObjectId),
    oldRemoteSha: Schema.NullOr(WorkflowGitObjectId),
  }),
  Schema.Struct({
    kind: Schema.Literal("ready"),
    result: WorkflowVmFollowUpPushResult,
    oldRemoteSha: Schema.NullOr(WorkflowGitObjectId),
    canonicalKey: TrimmedNonEmptyString.check(Schema.isMaxLength(256)),
    bundle: WorkflowVmFollowUpBundle,
  }),
  Schema.Struct({
    kind: Schema.Literal("credential"),
    token: Schema.RedactedFromValue(TrimmedNonEmptyString),
  }),
  Schema.Struct({ kind: Schema.Literal("result"), result: WorkflowVmFollowUpPushResult }),
]);
export type WorkflowVmFollowUpPublishingResponse = typeof WorkflowVmFollowUpPublishingResponse.Type;

export const WORKFLOW_RESULT_MAX_BYTES = 10_000_000;
export const WorkflowResultObject = Schema.Struct({
  artifactId: Schema.String.check(Schema.isUUID()),
  sha256: Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/u)),
  sizeBytes: Schema.Int.check(
    Schema.isGreaterThanOrEqualTo(0),
    Schema.isLessThanOrEqualTo(64 * 1024 * 1024),
  ),
});
export const WorkflowSavedResult = Schema.Struct({
  resultId: Schema.String.check(Schema.isUUID()),
  stepId: TrimmedNonEmptyString,
  turnId: TrimmedNonEmptyString,
  turnCount: Schema.Int.check(Schema.isGreaterThan(0)),
  outcome: Schema.Literals(["completed", "failed", "cancelled"]),
  createdAt: Schema.String,
  checkpointRef: TrimmedNonEmptyString,
  baselineCommitId: TrimmedNonEmptyString,
  commitId: TrimmedNonEmptyString,
  treeId: TrimmedNonEmptyString,
  patch: Schema.Struct({
    ...WorkflowResultObject.fields,
    sizeBytes: Schema.Int.check(
      Schema.isGreaterThanOrEqualTo(0),
      Schema.isLessThanOrEqualTo(WORKFLOW_RESULT_MAX_BYTES),
    ),
  }),
});
export type WorkflowSavedResult = typeof WorkflowSavedResult.Type;
/** One current format. The runner payload remains opaque to the relay. */
export const WorkflowRecoveryManifest = Schema.Struct({
  format: Schema.Literal("workflow-recovery-v1"),
  supportsVmCheckpointRecovery: Schema.optionalKey(Schema.Literal(true)),
  terminalExecutionReleased: Schema.optionalKey(Schema.Literal(true)),
  publicationId: Schema.String.check(Schema.isUUID()),
  binding: WorkflowVmDispatchBinding,
  revision: Schema.Int.check(Schema.isGreaterThan(0)),
  state: WorkflowResultObject,
  sourceSequence: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  nativeCheckpointOperationId: Schema.NullOr(Schema.String.check(Schema.isUUID())),
  result: Schema.NullOr(WorkflowSavedResult),
});
export type WorkflowRecoveryManifest = typeof WorkflowRecoveryManifest.Type;
export const WorkflowSaveReceipt = Schema.Struct({
  publicationId: Schema.String.check(Schema.isUUID()),
  jobId: TrimmedNonEmptyString,
  threadId: ThreadId,
  revision: Schema.Int.check(Schema.isGreaterThan(0)),
  manifest: WorkflowResultObject,
  binding: WorkflowVmDispatchBinding,
  resultId: Schema.NullOr(Schema.String.check(Schema.isUUID())),
});
export type WorkflowSaveReceipt = typeof WorkflowSaveReceipt.Type;
export const WorkflowResultSaving = Schema.Struct({
  publicationId: Schema.String.check(Schema.isUUID()),
  resultId: Schema.NullOr(Schema.String.check(Schema.isUUID())),
  stepId: Schema.optional(TrimmedNonEmptyString),
  state: Schema.Literals(["saving", "failed", "saved"]),
  detail: Schema.NullOr(Schema.String),
  retryable: Schema.Boolean,
});
export type WorkflowResultSaving = typeof WorkflowResultSaving.Type;

export const WorkflowDefinition = Schema.Struct({
  name: Label,
  target: WorkflowTarget,
  steps: Schema.Array(WorkflowStep).check(
    Schema.isMinLength(1),
    Schema.isMaxLength(WORKFLOW_MAX_STEPS),
  ),
}).check(
  Schema.makeFilter((definition) => {
    if (
      definition.target.kind === "machine" &&
      definition.steps.some((step) => step.kind === "action" && step.commitSubject !== undefined)
    )
      return "Only VM Push steps support a custom commit subject.";
    return workflowDefinitionError(definition.steps) ?? true;
  }),
);
export type WorkflowDefinition = typeof WorkflowDefinition.Type;

export function workflowUsesOrganizationSkills(definition: WorkflowDefinition) {
  return definition.steps.some(
    (step) => step.kind === "agent" && !!step.organizationSkills?.length,
  );
}

/** Older executors would run a Conversation step as a plain Agent step and skip the person. */
export function workflowUsesConversationSteps(definition: WorkflowDefinition) {
  return definition.steps.some((step) => step.kind === "agent" && !!step.conversation);
}

export function workflowCommitSubjectStartIssue(definition: WorkflowDefinition, issueKey?: string) {
  if (definition.target.kind !== "vm") return undefined;
  for (const step of definition.steps) {
    if (step.kind !== "action" || step.action !== "push" || step.commitSubject === undefined)
      continue;
    const { error } = prepareWorkflowCommitSubject(step.commitSubject, definition.name, issueKey);
    if (error !== undefined) return error;
  }
  return undefined;
}

const TriggerId = TrimmedNonEmptyString.check(Schema.isMaxLength(191));
const TriggerBase = {
  provider: Schema.Literal("linear"),
  connectionId: TriggerId,
  grantId: TriggerId,
  teamId: TriggerId,
  labelIds: Schema.Array(TriggerId).check(Schema.isMaxLength(100)),
};
export const WorkflowTrigger = Schema.Union([
  Schema.Struct({ ...TriggerBase, event: Schema.Literal("issue_created") }),
  Schema.Struct({ ...TriggerBase, event: Schema.Literal("entered_status"), stateId: TriggerId }),
]);
export type WorkflowTrigger = typeof WorkflowTrigger.Type;
export const WorkflowAutomation = Schema.Struct({
  enabled: Schema.Boolean,
  trigger: Schema.NullOr(WorkflowTrigger),
  statusUpdates: Schema.optional(
    Schema.Struct({
      inProgressStateId: TriggerId,
      readyForReviewStateId: TriggerId,
    }).check(Schema.makeFilter((value) => value.inProgressStateId !== value.readyForReviewStateId)),
  ),
});
export type WorkflowAutomation = typeof WorkflowAutomation.Type;
export const WorkflowEventFacts = Schema.Struct({
  issueId: TriggerId,
  teamId: TriggerId,
  stateId: TriggerId,
  labelIds: Schema.Array(TriggerId).check(Schema.isMaxLength(100)),
  identifier: Label,
  title: Label,
  url: Schema.String.check(Schema.isMaxLength(2048)),
  occurredAt: Schema.String,
  issueUpdatedAt: Schema.String,
  previousStateId: Schema.optional(Schema.NullOr(TriggerId)),
});
export type WorkflowEventFacts = typeof WorkflowEventFacts.Type;

const IssueName = Schema.Struct({
  id: TriggerId,
  name: Schema.String.check(Schema.isMaxLength(1024)),
});
export const WorkflowIssueSnapshot = Schema.Struct({
  workspaceId: TriggerId,
  issueId: TriggerId,
  identifier: Schema.String.check(Schema.isMaxLength(1024)),
  url: Schema.String.check(Schema.isMaxLength(2048)),
  title: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(4096)),
  description: Schema.String.check(Schema.isMaxLength(32_000)),
  team: IssueName,
  status: IssueName,
  labels: Schema.Array(IssueName).check(Schema.isMaxLength(100)),
  issueUpdatedAt: Schema.String,
  retrievedAt: Schema.String,
  authorizationEpoch: Revision,
  credentialVersion: Revision,
});
export type WorkflowIssueSnapshot = typeof WorkflowIssueSnapshot.Type;
export const WorkflowQueueReason = Schema.Struct({
  code: Schema.Literals([
    "environment_offline",
    "environment_busy",
    "environment_update",
    "workflow_unavailable",
    "target_invalid",
    "workflow_changed",
    "source_unavailable",
    "source_rate_limited",
    "source_reconnect",
    "source_configuration",
    "source_withdrawn",
    "source_owner_ineligible",
    "issue_unavailable",
    "issue_context_invalid",
    "issue_context_too_large",
    "vm_waiting_capacity",
    "vm_limit_disabled",
    "vm_execution_disabled",
    "vm_waiting_codex",
    "vm_codex_replaced",
    "vm_target_changed",
  ]),
  retryAt: Schema.NullOr(Schema.Number),
});
export type WorkflowQueueReason = typeof WorkflowQueueReason.Type;
export function workflowIssueUrl(value: string): string | null {
  try {
    const url = new URL(value);
    return url.origin === "https://linear.app" &&
      !url.username &&
      !url.password &&
      /^\/[^/]+\/issue\/[^/]+(?:\/[^/]*)?\/?$/.test(url.pathname) &&
      !url.search &&
      !url.hash
      ? url.href
      : null;
  } catch {
    return null;
  }
}

export const RepositoryWorkflow = Schema.Struct({
  automation: Schema.optional(WorkflowAutomation),
  workflowId: TrimmedNonEmptyString,
  organizationId: TrimmedNonEmptyString,
  repositoryId: TrimmedNonEmptyString,
  revision: Revision,
  definition: WorkflowDefinition,
  archived: Schema.Boolean,
  createdAt: Schema.String,
  updatedAt: Schema.String,
});
export type RepositoryWorkflow = typeof RepositoryWorkflow.Type;

export const WorkflowReviewCheckpoint = Schema.Struct({
  kind: Schema.optional(Schema.Literal("review")),
  stepId: Schema.optional(Label),
  generation: Schema.optional(Revision),
  role: Schema.optional(Schema.Literals(["maintainer", "member"])),
  checkpointId: TrimmedNonEmptyString,
  turnId: TrimmedNonEmptyString,
  checkpointRef: TrimmedNonEmptyString,
  checkpointTurnCount: Revision,
});
export const WorkflowInputCheckpoint = Schema.Struct({
  checkpointId: TrimmedNonEmptyString,
  kind: Schema.Literal("input"),
  stepId: Label,
  generation: Revision,
  role: Schema.Literals(["maintainer", "member"]),
  question: Instruction,
  /** Conversation steps only: the agent turn that asked this question. */
  result: Schema.optional(WorkflowReviewCheckpoint),
  /** The agent's message before its question, as markdown. */
  details: Schema.optional(
    Schema.String.check(Schema.isMaxLength(WORKFLOW_CONVERSATION_DETAILS_LIMIT)),
  ),
  options: Schema.optional(
    Schema.Array(UserInputQuestionOption).check(
      Schema.isMaxLength(WORKFLOW_CONVERSATION_OPTION_LIMIT),
    ),
  ),
  recommended: Schema.optional(Revision),
  /** The agent considers planning finished; choosing to carry on ends the step. */
  closing: Schema.optional(Schema.Literal(true)),
});
export type WorkflowInputCheckpoint = typeof WorkflowInputCheckpoint.Type;
export const WorkflowCheckpoint = Schema.Union([WorkflowReviewCheckpoint, WorkflowInputCheckpoint]);
export type WorkflowCheckpoint = typeof WorkflowCheckpoint.Type;
export const WorkflowResponseSummary = Schema.Struct({
  checkpointId: TrimmedNonEmptyString,
  stepId: Label,
  generation: Revision,
  operation: Schema.Literals(["approve", "input", "request_changes"]),
  organizationSkills: Schema.optional(OrganizationSkillSelection),
  userId: TrimmedNonEmptyString,
  text: Schema.NullOr(Schema.String),
  createdAt: Schema.String,
});
const StageRouteId = TrimmedNonEmptyString.check(Schema.isMaxLength(64));
export const WorkflowStageRoute = Schema.Struct({
  stageId: StageRouteId,
  name: Label,
  description: Schema.String.check(Schema.isMaxLength(WORKFLOW_STAGE_DESCRIPTION_LIMIT)),
  isDefault: Schema.Boolean,
});
export type WorkflowStageRoute = typeof WorkflowStageRoute.Type;
export const WorkflowStageRoutes = Schema.Array(WorkflowStageRoute).check(
  Schema.isMinLength(1),
  Schema.isMaxLength(WORKFLOW_MAX_STAGE_ROUTES),
);
const RouteReason = Schema.String.check(Schema.isMaxLength(WORKFLOW_ROUTE_REASON_LIMIT));
export const WorkflowRouteOutcome = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("none") }),
  Schema.Struct({ kind: Schema.Literal("invalid"), reason: RouteReason }),
  Schema.Struct({ kind: Schema.Literal("chosen"), stageId: StageRouteId, reason: RouteReason }),
]);
export type WorkflowRouteOutcome = typeof WorkflowRouteOutcome.Type;
export const WorkflowStepProgress = Schema.Struct({
  stepId: Label,
  generation: Revision,
  status: Schema.Literals(["completed", "waiting", "running", "pending"]),
  /** A Conversation step that finished because the agent had nothing to ask. */
  endedByAgent: Schema.optional(
    Schema.Struct({
      reason: Schema.String.check(Schema.isMaxLength(WORKFLOW_CONVERSATION_REASON_LIMIT)),
    }),
  ),
  route: Schema.optional(WorkflowRouteOutcome),
  handoffNote: Schema.optional(
    TrimmedNonEmptyString.check(Schema.isMaxLength(WORKFLOW_HANDOFF_NOTE_LIMIT)),
  ),
});
export const WorkflowManualControl = Schema.Struct({
  operation: Schema.Literals(["pause", "resume"]),
  controlId: TrimmedNonEmptyString.check(Schema.isMaxLength(120)),
  expectedRevision: Revision,
});
export type WorkflowManualControl = typeof WorkflowManualControl.Type;
export const WorkflowManualPause = Schema.Struct({
  state: Schema.Literals(["requested", "paused"]),
});
const WorkflowExecutionStatus = Schema.Literals([
  "preparing",
  "running",
  "awaiting_review",
  "awaiting_input",
  "waiting_capacity",
  "finishing",
  "paused",
  "cancelling",
  "cancelled",
  "done",
  "failed",
]);
export const WorkflowActionProgress = Schema.Struct({
  retryRevision: Schema.optional(Revision),
  actionId: TrimmedNonEmptyString,
  stepId: Label,
  generation: Revision,
  operation: Schema.Literals(["push", "open_pull_request"]),
  state: Schema.Literals(["running", "uncertain", "failed", "completed"]),
  detail: Schema.NullOr(Schema.String),
  commitSha: Schema.NullOr(Schema.String),
  pullRequestUrl: Schema.NullOr(Schema.String),
  retryable: Schema.Boolean,
});
export const WorkflowJobProgress = Schema.Struct({
  skillPreparationFailed: Schema.optional(Schema.Literal(true)),
  agentRetryAttempt: Schema.optional(Revision),
  linearStatus: Schema.optional(
    Schema.Struct({
      phase: Schema.Literals(["in_progress", "ready_for_review"]),
      revision: Revision,
    }),
  ),
  resultSaving: Schema.optional(WorkflowResultSaving),
  executionReleased: Schema.optional(Schema.Boolean),
  /** Set by relay deletion admission, independently of whether an Agent ever started. */
  threadDeletionRequested: Schema.optional(Schema.Boolean),
  pullRequestUrl: Schema.optional(Schema.NullOr(Schema.String)),
  actions: Schema.optional(Schema.Array(WorkflowActionProgress)),
  revision: Revision,
  status: WorkflowExecutionStatus,
  threadId: ThreadId,
  detail: Schema.NullOr(Schema.String),
  checkpoint: Schema.NullOr(WorkflowCheckpoint),
  stepId: Schema.optional(Label),
  generation: Schema.optional(Revision),
  /** Answers already given in the current Conversation step generation. */
  round: Schema.optional(Revision),
  hasThread: Schema.optional(Schema.Boolean),
  steps: Schema.optional(Schema.Array(WorkflowStepProgress)),
  responses: Schema.optional(Schema.Array(WorkflowResponseSummary)),
  retryablePreparation: Schema.optional(Schema.Boolean),
  retryableCancellation: Schema.optional(Schema.Boolean),
  approvalPending: Schema.optional(Schema.Boolean),
  retryableApproval: Schema.optional(Schema.Boolean),
  manualPauseSupported: Schema.optional(Schema.Boolean),
  manualPause: Schema.optional(Schema.NullOr(WorkflowManualPause)),
  underlyingStatus: Schema.optional(WorkflowExecutionStatus),
  lastManualControl: Schema.optional(Schema.NullOr(WorkflowManualControl)),
});
export type WorkflowJobProgress = typeof WorkflowJobProgress.Type;

/** Older executors marked final checks retryable even when they instructed the user to cancel. */
export function workflowApprovalCanRetry(progress: WorkflowJobProgress | null | undefined) {
  if (progress?.retryableApproval !== true) return false;
  const detail = progress.detail?.trimEnd();
  return !(
    detail?.endsWith("Cancel the job and run it again.") ||
    detail?.endsWith("Cancel the run and start again.") ||
    detail?.endsWith("Cancel the run.")
  );
}

/** VM power and recovery are separate from the workflow's logical checkpoint. */
export const WorkflowVmRecovery = Schema.Struct({
  state: Schema.Literals([
    "paused",
    "saved",
    "waiting_capacity",
    "waiting_codex",
    "resuming",
    "restoring",
    "recovery_error",
  ]),
  detail: Schema.optionalKey(TrimmedNonEmptyString),
  reason: Schema.optionalKey(Schema.Literal("codex_connection_replaced")),
});
export type WorkflowVmRecovery = typeof WorkflowVmRecovery.Type;

export const RepositoryWorkflowJob = Schema.Struct({
  issueSnapshot: Schema.optional(WorkflowIssueSnapshot),
  /** Read from the current VM journal only when viewing this run. */
  agentActivity: Schema.optionalKey(
    Schema.Struct({
      message: Schema.NullOr(Schema.String),
      tool: Schema.NullOr(Schema.String),
      updatedAt: Schema.NullOr(Schema.String),
      messagePage: Schema.optionalKey(WorkflowAgentMessagePage),
    }),
  ),
  publicationOutcome: Schema.optionalKey(
    Schema.Struct({
      state: Schema.Literals(["confirmed", "unknown"]),
      branchUrl: Schema.NullOr(Schema.String),
      pullRequestUrl: Schema.NullOr(Schema.String),
    }),
  ),
  queueReason: Schema.optional(Schema.NullOr(WorkflowQueueReason)),
  vmRecovery: Schema.optionalKey(WorkflowVmRecovery),
  vmAdmission: Schema.optional(
    Schema.Struct({
      codexConnectionId: TrimmedNonEmptyString,
      /** Written by older relays only; access no longer depends on env secrets. */
      hasSecrets: Schema.optionalKey(Schema.Boolean),
    }),
  ),
  /** Marked before sending: absent on legacy offers means delivery may already have happened. */
  startAttempted: Schema.optional(Schema.Boolean),
  vmCancellationConfirmed: Schema.optional(Schema.Boolean),
  vmStartRejection: Schema.optionalKey(TrimmedNonEmptyString),
  offerAuthority: Schema.optional(
    Schema.Struct({ authorizationEpoch: Revision, grantGeneration: Revision }),
  ),
  event: Schema.optional(WorkflowEventFacts),
  board: Schema.optional(
    Schema.Struct({
      issueKey: WorkflowIssueSnapshot.fields.identifier,
      routes: WorkflowStageRoutes,
    }),
  ),
  origin: Schema.optional(WorkflowOrigin),
  originSummary: Schema.optional(WorkflowOriginSummary),
  /** Pinned with the offer so a downgrade cannot acknowledge newer lifecycle semantics. */
  requiredProtocol: Schema.optional(Schema.Literals([2, 3, 4, 5, 6, 7, 8, 9, 10])),
  jobId: TrimmedNonEmptyString,
  repositoryId: TrimmedNonEmptyString,
  workflowId: TrimmedNonEmptyString,
  runtime: Schema.NullOr(WorkflowRuntime),
  instruction: Instruction,
  status: Schema.Literals([
    "queued",
    "dispatching",
    "preparing",
    "running",
    "awaiting_review",
    "awaiting_input",
    "waiting_capacity",
    "finishing",
    "paused",
    "cancelling",
    "cancelled",
    "done",
    "failed",
  ]),
  detail: Schema.NullOr(Schema.String),
  /** Null until a definition is offered. An uncertain offer remains pinned. */
  workflow: Schema.NullOr(RepositoryWorkflow),
  linearStatusWarning: Schema.optional(Schema.String.check(Schema.isMaxLength(500))),
  linearStatusUpdatePending: Schema.optional(Schema.Boolean),
  progress: Schema.NullOr(WorkflowJobProgress),
  /** Relay response awaiting executor acknowledgement; derived from the durable pending control. */
  responsePending: Schema.optional(Schema.Boolean),
  /** A publication retry accepted by the relay and awaiting the executor, even after the run ends. */
  resultSaveRetryPending: Schema.optional(Schema.Boolean),
  pendingResponseOperation: Schema.optional(
    Schema.Literals(["approve", "input", "request_changes"]),
  ),
  /** Current VM checkpoint response identity, visible only to its author. */
  pendingResponseId: Schema.optionalKey(TrimmedNonEmptyString),
  viewerControls: Schema.optional(
    Schema.Struct({
      canCancel: Schema.Boolean,
      canApprove: Schema.Boolean,
      canRespond: Schema.Boolean,
      canContinueInVm: Schema.optionalKey(Schema.Boolean),
    }),
  ),
  pendingManualControl: Schema.optional(Schema.NullOr(WorkflowManualControl)),
  createdAt: Schema.String,
  updatedAt: Schema.String,
});
export type RepositoryWorkflowJob = typeof RepositoryWorkflowJob.Type;

export function runningWorkflowVmAgent(job: RepositoryWorkflowJob | null | undefined) {
  const progress = job?.progress;
  if (
    job?.runtime?.kind !== "vm" ||
    job.status !== "running" ||
    progress?.status !== "running" ||
    progress.threadId !== job.runtime.threadId ||
    progress.hasThread === false ||
    progress.checkpoint ||
    progress.resultSaving ||
    job.vmRecovery
  )
    return undefined;
  return job.workflow?.definition.steps.find(
    (step): step is typeof WorkflowAgentStep.Type =>
      step.id === progress.stepId && step.kind === "agent",
  );
}

type WorkflowStepCompletion = {
  readonly workflow: {
    readonly definition: { readonly steps: ReadonlyArray<{ id: string }> };
  } | null;
  readonly progress: Pick<WorkflowJobProgress, "steps"> | null;
};

export function workflowAllStepsFinished(job: WorkflowStepCompletion) {
  const steps = job.workflow?.definition.steps;
  const recorded = job.progress?.steps;
  if (!steps?.length || !recorded?.length) return false;
  const latest = new Map<string, (typeof recorded)[number]>();
  for (const step of recorded) {
    const previous = latest.get(step.stepId);
    if (!previous || step.generation > previous.generation) latest.set(step.stepId, step);
  }
  return steps.every(({ id }) => latest.get(id)?.status === "completed");
}

/** Some executors retain the final Review checkpoint while running final checks. */
export function workflowIsFinishing(
  job: (WorkflowStepCompletion & Pick<RepositoryWorkflowJob, "status">) | null,
) {
  return (
    job?.status === "finishing" ||
    (job?.status === "awaiting_review" && workflowAllStepsFinished(job))
  );
}
/** Lists carry a short context preview; the frozen definition/result is detail-only. */
export const RepositoryWorkflowJobSummary = Schema.Struct({
  queueReason: Schema.optional(Schema.NullOr(WorkflowQueueReason)),
  vmRecovery: RepositoryWorkflowJob.fields.vmRecovery,
  originSummary: Schema.optional(WorkflowOriginSummary),
  targetKind: Schema.optional(Schema.Literals(["machine", "vm"])),
  jobId: RepositoryWorkflowJob.fields.jobId,
  repositoryId: RepositoryWorkflowJob.fields.repositoryId,
  workflowId: RepositoryWorkflowJob.fields.workflowId,
  runtime: RepositoryWorkflowJob.fields.runtime,
  instruction: RepositoryWorkflowJob.fields.instruction,
  status: RepositoryWorkflowJob.fields.status,
  detail: RepositoryWorkflowJob.fields.detail,
  createdAt: RepositoryWorkflowJob.fields.createdAt,
  updatedAt: RepositoryWorkflowJob.fields.updatedAt,
  needsAttention: Schema.optional(Schema.Boolean),
  /** Active checkpoint response awaiting executor acknowledgement. */
  checkpointResponsePending: Schema.optional(Schema.Boolean),
  cancellationState: Schema.optional(Schema.Literals(["retry_needed", "pending"])),
  manualPauseState: Schema.optional(
    Schema.Literals(["pause_requested", "resume_requested", "paused"]),
  ),
  /** Result saving or final checks that take precedence over a retained checkpoint. */
  completionState: Schema.optional(
    Schema.Literals([
      "saving_result",
      "retrying_save",
      "save_failed",
      "finishing",
      "completion_blocked",
    ]),
  ),
  /** Executor diagnostic for a blocked save or final check. */
  completionDetail: Schema.optional(Schema.String),
});
export type RepositoryWorkflowJobSummary = typeof RepositoryWorkflowJobSummary.Type;

export const WorkflowJobListView = Schema.Literals(["active", "attention", "history"]);
export type WorkflowJobListView = typeof WorkflowJobListView.Type;
export const WorkflowJobPageQuery = Schema.Struct({
  view: WorkflowJobListView,
  cursor: Schema.optionalKey(Schema.NonEmptyString.check(Schema.isMaxLength(2048))),
  limit: Schema.optionalKey(
    Schema.NumberFromString.check(Schema.isInt(), Schema.isBetween({ minimum: 1, maximum: 100 })),
  ),
});
export type WorkflowJobPageQuery = typeof WorkflowJobPageQuery.Type;
export const WorkflowJobPage = Schema.Struct({
  jobs: Schema.Array(RepositoryWorkflowJobSummary),
  nextCursor: Schema.NullOr(Schema.String),
});
export type WorkflowJobPage = typeof WorkflowJobPage.Type;

export const ActiveWorkflowRun = Schema.Struct({
  queueReason: Schema.optional(
    Schema.NullOr(Schema.Struct({ code: WorkflowQueueReason.fields.code })),
  ),
  needsAttention: RepositoryWorkflowJobSummary.fields.needsAttention,
  manualPauseState: RepositoryWorkflowJobSummary.fields.manualPauseState,
  checkpointResponsePending: RepositoryWorkflowJobSummary.fields.checkpointResponsePending,
  cancellationState: RepositoryWorkflowJobSummary.fields.cancellationState,
  completionState: RepositoryWorkflowJobSummary.fields.completionState,
  vmRecovery: Schema.optionalKey(Schema.Struct({ state: WorkflowVmRecovery.fields.state })),
  jobId: RepositoryWorkflowJob.fields.jobId,
  repositoryId: RepositoryWorkflowJob.fields.repositoryId,
  repositoryName: Schema.String,
  title: Schema.String,
  issueIdentifier: Schema.NullOr(Schema.String),
  status: RepositoryWorkflowJob.fields.status,
  createdAt: RepositoryWorkflowJob.fields.createdAt,
});
export type ActiveWorkflowRun = typeof ActiveWorkflowRun.Type;
export const ActiveWorkflowRunPageQuery = Schema.Struct({
  cursor: WorkflowJobPageQuery.fields.cursor,
  limit: WorkflowJobPageQuery.fields.limit,
});
export type ActiveWorkflowRunPageQuery = typeof ActiveWorkflowRunPageQuery.Type;
export const ActiveWorkflowRunPage = Schema.Struct({
  organizationId: Schema.NullOr(TrimmedNonEmptyString),
  total: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  jobs: Schema.Array(ActiveWorkflowRun),
  nextCursor: Schema.NullOr(Schema.String),
});
export type ActiveWorkflowRunPage = typeof ActiveWorkflowRunPage.Type;

const ControlBinding = {
  organizationId: TrimmedNonEmptyString,
  repositoryId: TrimmedNonEmptyString,
  projectId: ProjectId,
};
/**
 * Ends a Conversation step ("Yes, carry on" or "End planning now"). It has no text, so an
 * executor without Conversation support rejects it instead of reading it as an answer.
 */
export const WorkflowConversationFinish = Schema.Struct({
  operation: Schema.Literal("input"),
  checkpointId: TrimmedNonEmptyString,
  expectedRevision: Revision,
  finish: Schema.Literal(true),
});
export const WorkflowControl = Schema.Union([
  Schema.Struct({
    ...ControlBinding,
    operation: Schema.Literal("retry_saving"),
    publicationId: Schema.String.check(Schema.isUUID()),
    expectedRevision: Revision,
  }),
  Schema.Struct({
    ...ControlBinding,
    operation: Schema.Literal("retry_action"),
    actionId: TrimmedNonEmptyString,
    expectedRevision: Revision,
  }),
  Schema.Struct({ ...ControlBinding, ...WorkflowManualControl.fields }),
  Schema.Struct({
    ...ControlBinding,
    operation: Schema.Literal("start"),
    workflow: RepositoryWorkflow,
    runtime: WorkflowRuntime,
    issueKey: Schema.optional(WorkflowIssueSnapshot.fields.identifier),
    routes: Schema.optional(WorkflowStageRoutes),
    cardPublishedHead: Schema.optional(Schema.NullOr(WorkflowGitObjectId)),
  }),
  Schema.Struct({
    ...ControlBinding,
    operation: Schema.Literals(["status", "cancel"]),
  }),
  Schema.Struct({
    ...ControlBinding,
    operation: Schema.Literals(["retry_preparation", "retry_cancellation"]),
    expectedRevision: Revision,
  }),
  Schema.Struct({
    ...ControlBinding,
    operation: Schema.Literal("approve"),
    checkpointId: TrimmedNonEmptyString,
    expectedRevision: Revision,
  }),
  Schema.Struct({
    ...ControlBinding,
    operation: Schema.Literal("input"),
    checkpointId: TrimmedNonEmptyString,
    expectedRevision: Revision,
    text: TrimmedNonEmptyString.check(Schema.isMaxLength(8_000)),
  }),
  Schema.Struct({
    ...ControlBinding,
    ...WorkflowConversationFinish.fields,
  }),
  Schema.Struct({
    ...ControlBinding,
    operation: Schema.Literal("request_changes"),
    organizationSkills: Schema.optional(OrganizationSkillSelection),
    checkpointId: TrimmedNonEmptyString,
    expectedRevision: Revision,
    text: TrimmedNonEmptyString.check(Schema.isMaxLength(8_000)),
  }),
]);
export type WorkflowControl = typeof WorkflowControl.Type;
export const WorkflowControlResult = Schema.Struct({
  organizationSkillPrompts: Schema.optional(Schema.Literal(true)),
  conversationSteps: Schema.optional(Schema.Literal(true)),
  actions: Schema.optional(Schema.Array(Schema.Literals(["push", "open_pull_request"]))),
  protocol: Schema.Literals([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]),
  vmPublishingProtocol: Schema.optional(WorkflowVmPublishingProtocol),
  outcome: Schema.Literals([
    "accepted",
    "cancelled",
    "missing",
    "busy",
    "unavailable",
    "conflict",
    "invalid_configuration",
  ]),
  detail: Schema.NullOr(Schema.String),
  progress: Schema.NullOr(WorkflowJobProgress),
});
export type WorkflowControlResult = typeof WorkflowControlResult.Type;

export const SaveRepositoryWorkflow = Schema.Struct({
  automation: Schema.optional(Schema.NullOr(WorkflowAutomation)),
  workflowId: TrimmedNonEmptyString,
  expectedRevision: Revision,
  definition: WorkflowDefinition,
  archived: Schema.Boolean,
});
export const RunRepositoryWorkflow = Schema.Struct({
  workflowId: TrimmedNonEmptyString,
  // Older clients did not identify the preview they reviewed.
  expectedRevision: Schema.optionalKey(Revision),
  expectedTargetKind: Schema.Literals(["machine", "vm"]),
  instruction: Instruction,
  requestId: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(128))),
  replayOnly: Schema.optional(Schema.Boolean),
});
export const RespondToWorkflowJob = Schema.Union([
  Schema.Struct({
    operation: Schema.Literal("retry_saving"),
    publicationId: Schema.String.check(Schema.isUUID()),
    expectedRevision: Revision,
  }),
  Schema.Struct({
    operation: Schema.Literal("retry_action"),
    actionId: TrimmedNonEmptyString,
    expectedRevision: Revision,
  }),
  WorkflowManualControl,
  Schema.Struct({ operation: Schema.Literal("cancel") }),
  Schema.Struct({ operation: Schema.Literal("retry_preparation"), expectedRevision: Revision }),
  Schema.Struct({ operation: Schema.Literal("retry_cancellation"), expectedRevision: Revision }),
  Schema.Struct({
    operation: Schema.Literal("approve"),
    checkpointId: TrimmedNonEmptyString,
    expectedRevision: Revision,
    routeStageId: Schema.optional(StageRouteId),
  }),
  Schema.Struct({
    operation: Schema.Literal("input"),
    checkpointId: TrimmedNonEmptyString,
    expectedRevision: Revision,
    text: TrimmedNonEmptyString.check(Schema.isMaxLength(8_000)),
  }),
  WorkflowConversationFinish,
  Schema.Struct({
    operation: Schema.Literal("request_changes"),
    organizationSkills: Schema.optional(OrganizationSkillSelection),
    checkpointId: TrimmedNonEmptyString,
    expectedRevision: Revision,
    text: TrimmedNonEmptyString.check(Schema.isMaxLength(8_000)),
  }),
]);
export class WorkflowConflictError extends Schema.TaggedError<WorkflowConflictError>()(
  "WorkflowConflictError",
  {
    message: Schema.String,
    workflowRevision: Schema.optionalKey(Revision),
  },
  { httpApiStatus: 409 },
) {}
export const VmWorkflowStartFailure = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("github-access-missing"),
    permission: Schema.optionalKey(
      Schema.Literals(["contents-read", "contents-write", "contents-and-pull-requests-write"]),
    ),
    repository: Schema.optionalKey(TrimmedNonEmptyString),
  }),
  Schema.Struct({
    kind: Schema.Literal("base-branch-unavailable"),
    branch: WorkflowVmTarget.fields.baseBranch,
  }),
  Schema.Struct({ kind: Schema.Literal("github-verification-temporary") }),
]);
export type VmWorkflowStartFailure = typeof VmWorkflowStartFailure.Type;

export class WorkflowInvalidError extends Schema.TaggedError<WorkflowInvalidError>()(
  "WorkflowInvalidError",
  {
    message: Schema.String,
    vmStartFailure: Schema.optionalKey(VmWorkflowStartFailure),
    vmStartFailureRevision: Schema.optionalKey(RepositoryWorkflow.fields.revision),
  },
  { httpApiStatus: 400 },
) {}
export class WorkflowSubmissionPendingError extends Schema.TaggedError<WorkflowSubmissionPendingError>()(
  "WorkflowSubmissionPendingError",
  { message: Schema.String },
  { httpApiStatus: 409 },
) {}

export function isTerminalWorkflowJob(status: RepositoryWorkflowJob["status"]): boolean {
  return status === "done" || status === "cancelled" || status === "failed";
}

/** Automatic zones are consecutive Agent and action steps; each human step forms a boundary. */
export function workflowZones(
  steps: ReadonlyArray<WorkflowStep>,
): ReadonlyArray<ReadonlyArray<WorkflowStep>> {
  const zones: Array<Array<WorkflowStep>> = [];
  for (const step of steps) {
    const previous = zones.at(-1);
    if (isAutomaticWorkflowStep(step) && previous?.[0] && isAutomaticWorkflowStep(previous[0]))
      previous.push(step);
    else zones.push([step]);
  }
  return zones;
}

/** Conversation steps wait for a person, so they form their own human zone. */
export const isAutomaticWorkflowStep = (step: WorkflowStep) =>
  (step.kind === "agent" && !step.conversation) || step.kind === "action";

/** Derived readiness is separate from the saved rule; absence means an older relay. */
export const WorkflowAutomationSummary = Schema.Struct({
  workflowId: Schema.String,
  revision: Schema.Int,
  state: Schema.Literals(["off", "on", "needs_attention"]),
  reason: Schema.NullOr(Schema.String),
});
export type WorkflowAutomationSummary = typeof WorkflowAutomationSummary.Type;

export const WorkflowVmModelCatalog = Schema.Struct({
  defaultModel: TrimmedNonEmptyString,
  models: Schema.Array(ServerProviderModel),
});
export type WorkflowVmModelCatalog = typeof WorkflowVmModelCatalog.Type;

export const WorkflowCatalog = Schema.Struct({
  workflows: Schema.Array(RepositoryWorkflow),
  automationSupported: Schema.optional(Schema.Boolean),
  vmExecutionAvailable: Schema.optional(Schema.Boolean),
  vmAutomationAvailable: Schema.optional(Schema.Boolean),
  automationSummaries: Schema.optional(Schema.Array(WorkflowAutomationSummary)),
  vmAuthoring: Schema.optional(Schema.Struct({ models: Schema.NullOr(WorkflowVmModelCatalog) })),
});
export type WorkflowCatalog = typeof WorkflowCatalog.Type;

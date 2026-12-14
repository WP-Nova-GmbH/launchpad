import type {
  ActiveWorkflowRun,
  WorkflowSavedResult,
  RepositoryWorkflowJob,
  RepositoryWorkflowJobSummary,
} from "@t3tools/contracts/workflows";
import type { EnvironmentId, ThreadId, OrchestrationGetTurnDiffResult } from "@t3tools/contracts";
import { sameOrganizationSkills } from "@t3tools/contracts";
import { isTerminalWorkflowJob, runningWorkflowVmAgent } from "@t3tools/contracts/workflows";
import * as DateTime from "effect/DateTime";
import * as Schema from "effect/Schema";
import { Atom, AtomRegistry } from "effect/unstable/reactivity";
import {
  clearAcknowledgedWorkflowDraft,
  type WorkflowManualSubmission,
  type WorkflowDraftSubmission,
} from "./workflowResponses.ts";
import {
  RelayAuthInvalidError,
  RelayTenancyForbiddenError,
  RelayTenancyNotFoundError,
  type RelayRepositoryId,
} from "@t3tools/contracts/relay";
import {
  sameWorkflowResultCheckpoint,
  workflowResultCheckpoint,
  type WorkflowResultCheckpoint,
  type WorkflowResultOrigin,
} from "./workflowResult.ts";
import { isCompleteWorkflowReviewDiff } from "../state/checkpointDiff.ts";

export interface WorkflowScope {
  readonly accountId: string;
  readonly organizationId: string;
  readonly repositoryId: RelayRepositoryId;
}

interface WorkflowSessionSubmission extends WorkflowDraftSubmission {
  readonly requestEpoch?: number;
  readonly acceptedPendingResponseId?: string;
  readonly pendingResponseUnconfirmed?: true | undefined;
}

export interface WorkflowResponseContext {
  readonly organizationSkills?: readonly string[] | undefined;
  readonly workflowName: string | null;
  readonly stepTitle: string | null;
  readonly kind: "input" | "review";
}

export interface WorkflowDraftState {
  readonly accountId: string | null;
  readonly responses: Record<string, Record<string, string>>;
  readonly responseContexts?: Record<string, Record<string, WorkflowResponseContext>>;
  readonly manual: Record<string, WorkflowManualSubmission>;
  readonly submitted: Record<string, Record<string, WorkflowSessionSubmission>>;
  readonly reviews: Record<string, WorkflowReviewVisit>;
}

interface WorkflowReviewPlacement {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly generation: number;
}

interface WorkflowReviewVisit {
  readonly id: string;
  readonly checkpoint: WorkflowResultCheckpoint;
  readonly placement: WorkflowReviewPlacement | null;
  readonly verified: boolean;
  readonly readAfterEpoch: number;
}

export interface WorkflowJobRead {
  readonly job: RepositoryWorkflowJob | null;
  readonly highestRevision: number;
  readonly epoch: number;
  readonly acceptedReadEpoch: number;
  readonly reading: boolean;
  readonly mutation: string | null;
  readonly error: string | null;
  readonly actionError: { readonly action: string; readonly message: string } | null;
}
export interface WorkflowReadState {
  readonly accountId: string | null;
  readonly sequence: number;
  readonly activeKey: string | null;
  readonly jobs: Record<string, WorkflowJobRead>;
}

const emptyDrafts = (accountId: string | null): WorkflowDraftState => ({
  accountId,
  responses: {},
  manual: {},
  submitted: {},
  reviews: {},
});
export const workflowDraftAtom = Atom.make(emptyDrafts(null)).pipe(Atom.keepAlive);
export const workflowJobReadAtom = Atom.make<WorkflowReadState>({
  accountId: null,
  sequence: 0,
  activeKey: null,
  jobs: {},
}).pipe(Atom.keepAlive);
export const emptyWorkflowJobRead: WorkflowJobRead = {
  job: null,
  highestRevision: -1,
  epoch: 0,
  acceptedReadEpoch: 0,
  reading: false,
  mutation: null,
  error: null,
  actionError: null,
};

/** Keys never cross account, organization or repository boundaries. */
export const workflowSessionKey = (scope: WorkflowScope, id: string) =>
  JSON.stringify([scope.accountId, scope.organizationId, scope.repositoryId, id]);

/** Auth providers own session reset; view unmounts leave drafts and pending writes alive. */
export function setWorkflowSessionAccount(
  registry: AtomRegistry.AtomRegistry,
  accountId: string | null,
) {
  if (registry.get(workflowDraftAtom).accountId === accountId) return;
  registry.set(workflowDraftAtom, emptyDrafts(accountId));
  registry.set(workflowJobReadAtom, {
    accountId,
    sequence: registry.get(workflowJobReadAtom).sequence + 1,
    activeKey: null,
    jobs: {},
  });
}

export function updateWorkflowDrafts(
  registry: AtomRegistry.AtomRegistry,
  accountId: string,
  update: (state: WorkflowDraftState) => WorkflowDraftState,
) {
  const previous = registry.get(workflowDraftAtom);
  if (previous.accountId !== accountId) return false;
  registry.set(workflowDraftAtom, update(previous));
  return true;
}

export function clearWorkflowScope(registry: AtomRegistry.AtomRegistry, scope: WorkflowScope) {
  const prefix =
    JSON.stringify([scope.accountId, scope.organizationId, scope.repositoryId]).slice(0, -1) + ",";
  const remove = <A>(entries: Record<string, A>) =>
    Object.fromEntries(Object.entries(entries).filter(([key]) => !key.startsWith(prefix)));
  updateWorkflowDrafts(registry, scope.accountId, (state) => ({
    ...state,
    responses: remove(state.responses),
    ...(state.responseContexts ? { responseContexts: remove(state.responseContexts) } : {}),
    manual: remove(state.manual),
    submitted: remove(state.submitted),
    reviews: remove(state.reviews),
  }));
  const reads = registry.get(workflowJobReadAtom);
  if (reads.accountId === scope.accountId)
    registry.set(workflowJobReadAtom, { ...reads, jobs: remove(reads.jobs) });
}

/** A failed or abandoned diff visit must still prevent approving without its result. */
export function beginWorkflowReview(
  registry: AtomRegistry.AtomRegistry,
  scope: WorkflowScope,
  jobId: string,
  id: string,
  checkpoint: WorkflowResultCheckpoint,
) {
  const key = workflowSessionKey(scope, jobId);
  updateWorkflowDrafts(registry, scope.accountId, (state) => ({
    ...state,
    reviews: {
      ...state.reviews,
      [key]: {
        id,
        checkpoint,
        placement: null,
        verified: false,
        readAfterEpoch: registry.get(workflowJobReadAtom).sequence,
      },
    },
  }));
}

export function bindWorkflowReviewPlacement(
  registry: AtomRegistry.AtomRegistry,
  scope: WorkflowScope,
  jobId: string,
  id: string,
  placement: WorkflowReviewPlacement,
) {
  const key = workflowSessionKey(scope, jobId);
  const state = registry.get(workflowDraftAtom);
  const review = state.reviews[key];
  if (state.accountId !== scope.accountId || review?.id !== id || review.placement) return;
  registry.set(workflowDraftAtom, {
    ...state,
    reviews: { ...state.reviews, [key]: { ...review, placement } },
  });
}

/** Called only by the current visible diff query, never by result navigation alone. */
export function recordWorkflowReviewDiff(
  registry: AtomRegistry.AtomRegistry,
  origin: WorkflowResultOrigin,
  placement: WorkflowReviewPlacement,
  diff: OrchestrationGetTurnDiffResult,
) {
  const key = workflowSessionKey(origin, origin.jobId);
  const state = registry.get(workflowDraftAtom);
  const review = state.reviews[key];
  if (
    state.accountId !== origin.accountId ||
    !review ||
    review.id !== origin.reviewVisitId ||
    !origin.reviewCheckpoint ||
    !sameWorkflowResultCheckpoint(review.checkpoint, origin.reviewCheckpoint) ||
    origin.threadId !== placement.threadId ||
    review.verified ||
    review.placement?.environmentId !== placement.environmentId ||
    review.placement.threadId !== placement.threadId ||
    review.placement.generation !== placement.generation ||
    !isCompleteWorkflowReviewDiff(diff, review.checkpoint.turnId) ||
    diff.threadId !== placement.threadId ||
    diff.toTurnCount !== review.checkpoint.checkpointTurnCount ||
    diff.fromTurnCount !== diff.toTurnCount - 1
  )
    return false;
  registry.set(workflowDraftAtom, {
    ...state,
    reviews: {
      ...state.reviews,
      [key]: {
        ...review,
        verified: true,
        readAfterEpoch: registry.get(workflowJobReadAtom).sequence,
      },
    },
  });
  return true;
}

export function requireFreshWorkflowReviewRead(
  registry: AtomRegistry.AtomRegistry,
  scope: WorkflowScope,
  jobId: string,
) {
  const key = workflowSessionKey(scope, jobId);
  const state = registry.get(workflowDraftAtom);
  const review = state.reviews[key];
  if (state.accountId !== scope.accountId || !review) return;
  invalidateWorkflowJobRead(registry, scope, jobId);
  registry.set(workflowDraftAtom, {
    ...state,
    reviews: {
      ...state.reviews,
      [key]: { ...review, readAfterEpoch: registry.get(workflowJobReadAtom).sequence },
    },
  });
}

/** Evidence comes from the visible immutable saved diff, without a VM placement. */
export function recordSavedWorkflowReviewDiff(
  registry: AtomRegistry.AtomRegistry,
  scope: WorkflowScope,
  jobId: string,
  visitId: string,
  result: WorkflowSavedResult,
) {
  const key = workflowSessionKey(scope, jobId);
  const state = registry.get(workflowDraftAtom);
  const review = state.reviews[key];
  const read = registry.get(workflowJobReadAtom).jobs[key];
  const current = workflowResultCheckpoint(read?.job?.progress?.checkpoint);
  if (
    state.accountId !== scope.accountId ||
    !review ||
    review.id !== visitId ||
    !current ||
    !sameWorkflowResultCheckpoint(current, review.checkpoint) ||
    result.outcome !== "completed" ||
    result.turnId !== current.turnId ||
    result.turnCount !== current.checkpointTurnCount ||
    read?.job?.progress?.checkpoint?.kind === "input" ||
    result.checkpointRef !== read?.job?.progress?.checkpoint?.checkpointRef
  )
    return false;
  registry.set(workflowDraftAtom, {
    ...state,
    reviews: {
      ...state.reviews,
      [key]: {
        ...review,
        verified: true,
        readAfterEpoch: registry.get(workflowJobReadAtom).sequence,
      },
    },
  });
  return true;
}

export function workflowReviewApprovalState(
  review: WorkflowReviewVisit | undefined,
  read: WorkflowJobRead,
) {
  if (!review)
    return read.job?.runtime?.kind === "vm" && read.job.progress?.checkpoint?.kind !== "input"
      ? "inspect"
      : "allowed";
  if (read.acceptedReadEpoch <= review.readAfterEpoch) return "checking";
  const checkpoint = workflowResultCheckpoint(read.job?.progress?.checkpoint);
  return review.verified &&
    checkpoint &&
    sameWorkflowResultCheckpoint(review.checkpoint, checkpoint)
    ? "allowed"
    : "inspect";
}

export function hasUnsavedWorkflowWork(state: WorkflowDraftState, reads?: WorkflowReadState) {
  const jobs = state.accountId && state.accountId === reads?.accountId ? reads.jobs : {};
  return Object.entries(state.responses).some(([jobKey, drafts]) =>
    Object.entries(drafts).some(
      ([checkpointId, text]) =>
        !!text.trim() &&
        !durablyQueuedWorkflowResponse(
          matchingWorkflowSubmission(state, jobKey, checkpointId, text),
          jobs[jobKey]?.job,
        ),
    ),
  );
}

function workflowQueueReceiptWithdrawn(
  submission: WorkflowSessionSubmission,
  job: RepositoryWorkflowJob,
) {
  if (job.status === "cancelling" || isTerminalWorkflowJob(job.status)) return true;
  const sameCheckpoint = job.progress?.checkpoint?.checkpointId === submission.checkpointId;
  // History can be truncated or evicted. After the queue identity disappears, only
  // an exact acknowledgement can clear the draft.
  if (
    submission.acceptedPendingResponseId &&
    (!sameCheckpoint || job.pendingResponseId !== submission.acceptedPendingResponseId)
  )
    return true;
  return (
    sameCheckpoint &&
    (job.responsePending === false ||
      (job.pendingResponseOperation !== undefined &&
        job.pendingResponseOperation !== submission.operation))
  );
}

function matchingWorkflowSubmission(
  state: WorkflowDraftState,
  jobKey: string,
  checkpointId: string,
  text: string,
) {
  const submission = state.submitted[jobKey]?.[checkpointId];
  const skills = state.responseContexts?.[jobKey]?.[checkpointId]?.organizationSkills;
  return state.accountId &&
    submission?.userId === state.accountId &&
    submission.text === text &&
    sameOrganizationSkills(submission.organizationSkills, skills)
    ? submission
    : undefined;
}

function durablyQueuedWorkflowResponse(
  submission: WorkflowSessionSubmission | undefined,
  job: RepositoryWorkflowJob | null | undefined,
) {
  return (
    !!submission?.acceptedPendingResponseId &&
    (job ? !workflowQueueReceiptWithdrawn(submission, job) : !submission.pendingResponseUnconfirmed)
  );
}

export interface WorkflowCloseSummary {
  readonly responses: ReadonlyArray<{
    jobKey: string;
    checkpointId: string;
    workflowName: string | null;
    stepTitle: string | null;
    kind: "input" | "review" | null;
    deliveryUnconfirmed: boolean;
  }>;
}

/** Summarize what closing the window could discard without exposing draft content. */
export function summarizeWorkflowClose(
  state: WorkflowDraftState,
  reads: WorkflowReadState,
): WorkflowCloseSummary {
  const responses: Array<WorkflowCloseSummary["responses"][number]> = [];
  const jobs = state.accountId && state.accountId === reads.accountId ? reads.jobs : {};

  for (const [jobKey, drafts] of Object.entries(state.responses)) {
    const job = jobs[jobKey]?.job;
    for (const [checkpointId, draft] of Object.entries(drafts)) {
      if (!draft.trim()) continue;
      const current = job?.progress?.checkpoint;
      const checkpoint = current?.checkpointId === checkpointId ? current : null;
      const recorded = job?.progress?.responses?.find(
        (entry) => entry.checkpointId === checkpointId,
      );
      const submitted = state.submitted[jobKey]?.[checkpointId];
      const matchingSubmission = matchingWorkflowSubmission(state, jobKey, checkpointId, draft);
      if (durablyQueuedWorkflowResponse(matchingSubmission, job)) continue;
      const context = state.responseContexts?.[jobKey]?.[checkpointId];
      const operation = recorded?.operation ?? submitted?.operation;
      const kind = checkpoint
        ? checkpoint.kind === "input"
          ? "input"
          : "review"
        : operation === "input"
          ? "input"
          : operation === "request_changes" || operation === "approve"
            ? "review"
            : (context?.kind ?? null);
      const stepId = checkpoint?.stepId ?? recorded?.stepId;
      const step = job?.workflow?.definition.steps.find((entry) => entry.id === stepId);
      responses.push({
        jobKey,
        checkpointId,
        workflowName: job?.workflow?.definition.name.trim() || context?.workflowName || null,
        stepTitle: step?.title.trim() || context?.stepTitle || null,
        kind,
        deliveryUnconfirmed: !!matchingSubmission,
      });
    }
  }
  return { responses };
}

export function workflowStepState(job: RepositoryWorkflowJob | null | undefined, stepId: string) {
  const progress = job?.progress;
  let entry = progress?.steps?.find((step) => step.stepId === stepId);
  for (const next of progress?.steps ?? []) {
    if (next.stepId === stepId && (!entry || next.generation > entry.generation)) entry = next;
  }
  if (entry) return entry.status;
  return progress?.checkpoint?.stepId === stepId || progress?.stepId === stepId
    ? "running"
    : "pending";
}

export function workflowAgentActivityView(job: RepositoryWorkflowJob | null | undefined) {
  if (!runningWorkflowVmAgent(job)) return null;
  const activity = job?.agentActivity;
  return {
    message: activity?.message ?? null,
    tool: activity?.tool ?? null,
    updatedAt: activity?.updatedAt ?? null,
    available: activity !== undefined,
  };
}

export function workflowVmConversationThreadId(job: RepositoryWorkflowJob | null | undefined) {
  const progress = job?.progress;
  if (
    job?.runtime?.kind !== "vm" ||
    progress?.threadId !== job.runtime.threadId ||
    progress.hasThread === false ||
    job.vmRecovery ||
    job.status === "cancelling" ||
    isTerminalWorkflowJob(job.status)
  ) {
    return undefined;
  }
  if (progress.resultSaving && progress.resultSaving.state !== "saved") return progress.threadId;
  return job.agentActivity && runningWorkflowVmAgent(job) ? progress.threadId : undefined;
}

export function workflowActivityTimeLabel(
  updatedAt: string,
  now = DateTime.toEpochMillis(DateTime.nowUnsafe()),
): string {
  const seconds = Math.max(0, Math.floor((now - Date.parse(updatedAt)) / 1000));
  if (!Number.isFinite(seconds)) return "Last activity time unavailable";
  if (seconds < 5) return "Last activity just now";
  const ago = (count: number, unit: string) =>
    `Last activity ${count} ${unit}${count === 1 ? "" : "s"} ago`;
  if (seconds < 60) return ago(seconds, "second");
  if (seconds < 3600) return ago(Math.floor(seconds / 60), "minute");
  if (seconds < 86400) return ago(Math.floor(seconds / 3600), "hour");
  return ago(Math.floor(seconds / 86400), "day");
}

export const workflowStatusLabel = (status: string) =>
  ({
    awaiting_review: "Needs review",
    awaiting_input: "Needs input",
    waiting_capacity: "Waiting for capacity",
    done: "Completed",
    queued: "Queued",
    dispatching: "Starting",
    preparing: "Preparing",
    running: "Running",
    finishing: "Finishing",
    paused: "Paused",
    cancelling: "Cancelling",
    cancelled: "Cancelled",
    failed: "Failed",
  })[status] ?? status.replaceAll("_", " ");

const completionLabels = {
  saving_result: "Saving run data",
  retrying_save: "Waiting for retry confirmation",
  save_failed: "Save failed",
  finishing: "Finishing run",
  completion_blocked: "Completion blocked",
} satisfies Record<NonNullable<RepositoryWorkflowJobSummary["completionState"]>, string>;

export function workflowRunStatus(
  job: Pick<
    ActiveWorkflowRun,
    | "status"
    | "cancellationState"
    | "completionState"
    | "checkpointResponsePending"
    | "vmRecovery"
    | "manualPauseState"
    | "queueReason"
    | "needsAttention"
  >,
) {
  const recovery = job.vmRecovery?.state;
  if (
    recovery === "recovery_error" ||
    recovery === "waiting_codex" ||
    recovery === "waiting_claude"
  ) {
    return { label: "Blocked", kind: "blocked" } as const;
  }
  if (job.completionState) {
    const blocked =
      job.completionState === "save_failed" || job.completionState === "completion_blocked";
    return {
      label: completionLabels[job.completionState],
      kind: blocked ? "blocked" : "waiting",
    } as const;
  }
  if (recovery === "restoring") return { label: "Restoring workspace", kind: "waiting" } as const;
  if (recovery === "resuming") return { label: "Resuming workflow VM", kind: "waiting" } as const;
  if (job.checkpointResponsePending) {
    const queued = recovery === "waiting_capacity" || recovery === "paused" || recovery === "saved";
    return {
      label: queued ? "Response queued" : "Waiting for confirmation",
      kind: "waiting",
    } as const;
  }
  if (recovery === "waiting_capacity")
    return { label: "Waiting for a VM slot", kind: "waiting" } as const;
  if (job.cancellationState === "retry_needed")
    return { label: "Cancellation needs attention", kind: "blocked" } as const;
  if (job.cancellationState === "pending")
    return { label: "Cancellation pending", kind: "waiting" } as const;
  if (job.manualPauseState === "pause_requested")
    return { label: "Pause requested", kind: "waiting" } as const;
  if (job.manualPauseState === "resume_requested")
    return { label: "Resume requested", kind: "waiting" } as const;
  if (job.manualPauseState === "paused") return { label: "Paused", kind: "paused" } as const;
  if (job.status === "queued" || job.status === "preparing") {
    if (job.queueReason?.code === "vm_waiting_capacity")
      return { label: "Waiting for a VM slot", kind: "waiting" } as const;
    if (job.needsAttention) return { label: "Blocked", kind: "blocked" } as const;
  }
  const kind =
    job.status === "awaiting_review" || job.status === "awaiting_input"
      ? "checkpoint"
      : job.status === "running"
        ? "running"
        : job.status === "paused"
          ? "paused"
          : "waiting";
  return { label: workflowStatusLabel(job.status), kind } as const;
}
interface JobRequest {
  readonly accountId: string;
  readonly key: string;
  readonly epoch: number;
}

/** A mutation invalidates earlier reads even when executor progress has not advanced. */
export function beginWorkflowJobRequest(
  registry: AtomRegistry.AtomRegistry,
  scope: WorkflowScope,
  jobId: string,
  mutation?: string,
) {
  const state = registry.get(workflowJobReadAtom);
  if (state.accountId !== scope.accountId) return null;
  const key = workflowSessionKey(scope, jobId);
  const previous = state.jobs[key] ?? emptyWorkflowJobRead;
  if (previous.mutation || (!mutation && previous.reading)) return null;
  const epoch = state.sequence + 1;
  registry.set(workflowJobReadAtom, {
    ...state,
    sequence: epoch,
    jobs: {
      ...state.jobs,
      [key]: {
        ...previous,
        epoch,
        reading: !mutation,
        mutation: mutation ?? null,
        actionError: mutation ? null : previous.actionError,
      },
    },
  });
  return { accountId: scope.accountId, key, epoch } satisfies JobRequest;
}

export function settleWorkflowJobRequest(
  registry: AtomRegistry.AtomRegistry,
  request: JobRequest,
  result: RepositoryWorkflowJob | string,
  accessLost = false,
) {
  const state = registry.get(workflowJobReadAtom);
  const previous = state.jobs[request.key];
  if (state.accountId !== request.accountId || previous?.epoch !== request.epoch) return false;
  const lowerRevision =
    typeof result !== "string" &&
    result.progress !== null &&
    result.progress.revision < previous.highestRevision;
  const accepted = typeof result !== "string" && !lowerRevision;
  const actionError =
    previous.mutation && typeof result === "string" && !accessLost
      ? { action: previous.mutation, message: result }
      : null;
  registry.set(workflowJobReadAtom, {
    ...state,
    jobs: {
      ...state.jobs,
      [request.key]: {
        ...previous,
        reading: false,
        mutation: null,
        acceptedReadEpoch:
          accepted && previous.reading && state.activeKey === request.key
            ? request.epoch
            : previous.acceptedReadEpoch,
        error: actionError ? previous.error : typeof result === "string" ? result : null,
        actionError: actionError ?? previous.actionError,
        highestRevision:
          typeof result === "string"
            ? previous.highestRevision
            : Math.max(previous.highestRevision, result.progress?.revision ?? -1),
        job:
          state.activeKey !== request.key || accessLost
            ? null
            : typeof result === "string" || lowerRevision
              ? previous.job
              : result,
      },
    },
  });
  const settledJob = accepted && !accessLost ? result : undefined;
  if (settledJob || accessLost)
    updateWorkflowDrafts(registry, request.accountId, (drafts) => {
      const previousResponses = drafts.responses[request.key] ?? {};
      let responses = previousResponses;
      const submissions = drafts.submitted[request.key];
      if (settledJob)
        for (const submission of Object.values(submissions ?? {}))
          responses = clearAcknowledgedWorkflowDraft(
            responses,
            submission,
            settledJob.progress,
            submission.checkpointId
              ? drafts.responseContexts?.[request.key]?.[submission.checkpointId]
                  ?.organizationSkills
              : undefined,
          );

      const pendingId = settledJob?.responsePending
        ? settledJob.progress?.checkpoint?.checkpointId
        : undefined;
      const submission = pendingId ? submissions?.[pendingId] : undefined;
      const receipt =
        settledJob?.runtime?.kind === "vm" && settledJob.pendingResponseId
          ? { acceptedPendingResponseId: settledJob.pendingResponseId }
          : undefined;
      // Only the reply to this send can attribute the queued response to this viewer.
      let settledSubmissions =
        receipt &&
        pendingId &&
        previous.mutation &&
        submission?.requestEpoch === request.epoch &&
        submission.operation === settledJob?.pendingResponseOperation
          ? { ...submissions, [pendingId]: { ...submission, ...receipt } }
          : submissions;
      for (const [checkpointId, recorded] of Object.entries(settledSubmissions ?? {})) {
        const unconfirmed =
          accessLost ||
          (settledJob !== undefined && workflowQueueReceiptWithdrawn(recorded, settledJob));
        if (
          recorded.acceptedPendingResponseId === undefined ||
          unconfirmed === !!recorded.pendingResponseUnconfirmed
        )
          continue;
        if (!settledSubmissions || settledSubmissions === submissions)
          settledSubmissions = Object.assign({}, settledSubmissions);
        // A withdrawn cancellation can restore this exact queue identity.
        settledSubmissions[checkpointId] = {
          ...recorded,
          pendingResponseUnconfirmed: unconfirmed || undefined,
        };
      }
      if (responses === previousResponses && settledSubmissions === submissions) return drafts;
      let responseContexts = drafts.responseContexts;
      const previousContexts = responseContexts?.[request.key];
      if (responses !== previousResponses && previousContexts) {
        responseContexts = { ...responseContexts };
        const retainedContexts = Object.fromEntries(
          Object.entries(previousContexts).filter(([checkpointId]) =>
            Object.hasOwn(responses, checkpointId),
          ),
        );
        if (Object.keys(retainedContexts).length) responseContexts[request.key] = retainedContexts;
        else delete responseContexts[request.key];
      }
      return {
        ...drafts,
        responses:
          responses === previousResponses
            ? drafts.responses
            : { ...drafts.responses, [request.key]: responses },
        submitted: settledSubmissions
          ? { ...drafts.submitted, [request.key]: settledSubmissions }
          : drafts.submitted,
        ...(responseContexts ? { responseContexts } : {}),
      };
    });
  return accepted;
}

/** Keep the visible/last-inspected snapshot, rather than every opened run's frozen prompts. */
export function activateWorkflowJobView(
  registry: AtomRegistry.AtomRegistry,
  scope: WorkflowScope,
  jobId: string,
) {
  const state = registry.get(workflowJobReadAtom);
  if (state.accountId !== scope.accountId) return;
  const key = workflowSessionKey(scope, jobId);
  if (state.activeKey === key) return;
  const jobs = Object.fromEntries(
    Object.entries(state.jobs).map(([id, read]) => [
      id,
      id !== key && !read.mutation ? { ...read, job: null } : read,
    ]),
  );
  registry.set(workflowJobReadAtom, { ...state, activeKey: key, jobs });
}

/** Keep labels for local responses even after the full job snapshot is released. */
export function setWorkflowResponseDraft(
  registry: AtomRegistry.AtomRegistry,
  scope: WorkflowScope,
  jobId: string,
  checkpointId: string,
  text: string | null,
  context?: WorkflowResponseContext,
) {
  const key = workflowSessionKey(scope, jobId);
  return updateWorkflowDrafts(registry, scope.accountId, (state) => {
    const drafts = { ...state.responses[key] };
    if (text === null) delete drafts[checkpointId];
    else drafts[checkpointId] = text;
    const responses = { ...state.responses };
    if (Object.keys(drafts).length) responses[key] = drafts;
    else delete responses[key];

    const contexts = { ...state.responseContexts?.[key] };
    if (text?.trim() && context) contexts[checkpointId] = context;
    else delete contexts[checkpointId];
    const responseContexts = { ...state.responseContexts };
    if (Object.keys(contexts).length) responseContexts[key] = contexts;
    else delete responseContexts[key];
    return { ...state, responses, responseContexts };
  });
}

/** A later read can prove a response accepted even when its original reply was lost. */
export function recordWorkflowResponse(
  registry: AtomRegistry.AtomRegistry,
  scope: WorkflowScope,
  jobId: string,
  submission: WorkflowSessionSubmission,
) {
  if (
    !submission.checkpointId ||
    submission.text === null ||
    !["input", "request_changes"].includes(submission.operation)
  )
    return;
  const key = workflowSessionKey(scope, jobId);
  updateWorkflowDrafts(registry, scope.accountId, (state) => ({
    ...state,
    submitted: {
      ...state.submitted,
      [key]: { ...state.submitted[key], [submission.checkpointId!]: submission },
    },
  }));
}

export function invalidateWorkflowJobRead(
  registry: AtomRegistry.AtomRegistry,
  scope: WorkflowScope,
  jobId: string,
) {
  const state = registry.get(workflowJobReadAtom);
  const key = workflowSessionKey(scope, jobId);
  const previous = state.jobs[key];
  if (state.accountId !== scope.accountId || !previous || previous.mutation) return;
  registry.set(workflowJobReadAtom, {
    ...state,
    sequence: state.sequence + 1,
    jobs: { ...state.jobs, [key]: { ...previous, epoch: state.sequence + 1, reading: false } },
  });
}

export function clearWorkflowActionError(
  registry: AtomRegistry.AtomRegistry,
  scope: WorkflowScope,
  jobId: string,
) {
  const state = registry.get(workflowJobReadAtom);
  const key = workflowSessionKey(scope, jobId);
  const previous = state.jobs[key];
  if (state.accountId !== scope.accountId || !previous?.actionError) return;
  registry.set(workflowJobReadAtom, {
    ...state,
    jobs: { ...state.jobs, [key]: { ...previous, actionError: null } },
  });
}

/** A definite access rejection must not keep run data visible as offline data. */
export const workflowJobAccessLost = Schema.is(
  Schema.Struct({
    cause: Schema.Union([
      RelayAuthInvalidError,
      RelayTenancyForbiddenError,
      RelayTenancyNotFoundError,
    ]),
  }),
);

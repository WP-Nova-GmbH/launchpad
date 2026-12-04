import { reconcileWorkflowVmFollowUpPush } from "../jobs/WorkflowVmFollowUpPush.ts";
import { readWorkflowVmRecoveries } from "../threads/WorkflowVmRecovery.ts";
import {
  openWorkflowVmFollowUp,
  readWorkflowVmFollowUp,
} from "../threads/WorkflowVmFollowUpLifecycle.ts";
import { RelayApi, RelayClientPrincipal } from "@t3tools/contracts/relay";
import { sameOrganizationSkills } from "@t3tools/contracts";
import {
  WorkflowDefinition,
  WorkflowConflictError,
  WorkflowInvalidError,
  WorkflowManualControl,
  WorkflowSubmissionPendingError,
  RespondToWorkflowJob,
  isTerminalWorkflowJob,
  workflowApprovalCanRetry,
  workflowCommitSubjectStartIssue,
  workflowIsFinishing,
  type RepositoryWorkflowJob,
  type RunRepositoryWorkflow,
} from "@t3tools/contracts/workflows";
import * as Crypto from "effect/Crypto";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Encoding from "effect/Encoding";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as HttpApiBuilder from "effect/unstable/httpapi/HttpApiBuilder";
import { summaries as automationSummaries } from "../workflowEvents/Summaries.ts";
import { isAutomationOffOnly, targetKey } from "../workflowEvents/Routing.ts";
import { vmAutomationAvailable } from "../workflowEvents/VmAutomation.ts";
import { prepare as prepareAutomationSave } from "../workflowEvents/Preparation.ts";
import { wakeWorkflows } from "../jobs/WorkflowWake.ts";
import { Workflows, WorkflowPersistenceError, type WorkflowJobRecord } from "../jobs/Workflows.ts";
import { refreshWorkflowJob } from "../jobs/WorkflowDispatcher.ts";
import { desiredLinearStatus } from "../workflowEvents/IssueStatus.ts";
import { pageActiveWorkflowRuns } from "../jobs/ActiveWorkflowRuns.ts";
import { readWorkflowAgentActivity } from "../jobs/WorkflowAgentActivity.ts";
import {
  isWorkflowCheckpointResponse,
  lockWorkflowVmCheckpoint,
  pendingWorkflowVmCheckpoint,
} from "../jobs/WorkflowVmCheckpoint.ts";
import {
  validateWorkflowTarget,
  vmWorkflowDefinitionIssue,
  vmWorkflowExecutionUnavailable,
  workflowRunTargetChanged,
} from "../jobs/WorkflowTarget.ts";
import { ThreadVmRuntimeConfiguration } from "../threads/ThreadVmRuntimeConfiguration.ts";
import { GithubApp } from "../tenancy/GithubApp.ts";
import { resolveWorkflowVmGitHub } from "../jobs/WorkflowVmGithub.ts";
import { readWorkflowVmBinding, requireWorkflowVmViewer } from "../jobs/WorkflowVmBinding.ts";
import { RelayDb } from "../db.ts";
import { approvedRouteOf, recordBoardApproval, withoutApprovedRoute } from "../boards/StageJobs.ts";
import { Repositories } from "../tenancy/Repositories.ts";
import {
  resolveMembership,
  requireVisibleRepository,
  requireMaintainableRepository,
} from "./TenancyApi.ts";
import { tenancyNotFound } from "./tenancyErrors.ts";
import { mapRelayCommonApiErrors, relayInternalErrorResponse } from "./Api.ts";

const equivalentWorkflowResponses = Schema.toEquivalence(RespondToWorkflowJob);
function sameWorkflowResponse(
  a: typeof RespondToWorkflowJob.Type,
  b: typeof RespondToWorkflowJob.Type,
) {
  if (a.operation === "request_changes" && b.operation === "request_changes") {
    return (
      a.checkpointId === b.checkpointId &&
      a.expectedRevision === b.expectedRevision &&
      a.text === b.text &&
      sameOrganizationSkills(a.organizationSkills, b.organizationSkills)
    );
  }
  return equivalentWorkflowResponses(a, b);
}

function canReplaceBlockedCheckpoint(row: WorkflowJobRecord) {
  const pending = row.pendingControl;
  const saving = row.record.progress?.resultSaving;
  return (
    row.record.runtime?.kind === "vm" &&
    pending?.responseId !== undefined &&
    isWorkflowCheckpointResponse(pending.response) &&
    !pending.checkpointDispatch &&
    saving?.state === "failed" &&
    saving.retryable
  );
}

const jobForClient = (row: WorkflowJobRecord): RepositoryWorkflowJob => {
  const pending = canReplaceBlockedCheckpoint(row) ? undefined : row.pendingControl?.response;
  const operation = pending?.operation;
  const {
    pendingResponseId: _storedResponseId,
    agentActivity: _storedActivity,
    ...record
  } = row.record;
  const { progress } = record;
  return {
    ...record,
    ...(progress?.retryableApproval && !workflowApprovalCanRetry(progress)
      ? { progress: { ...progress, retryableApproval: false } }
      : {}),
    responsePending: pending !== undefined && !isTerminalWorkflowJob(row.record.status),
    ...(pending?.operation === "retry_saving" &&
    pending.publicationId === row.record.progress?.resultSaving?.publicationId
      ? { resultSaveRetryPending: true }
      : {}),
    ...(operation === "approve" || operation === "input" || operation === "request_changes"
      ? { pendingResponseOperation: operation }
      : {}),
  };
};

const withLinearStatusWarning = Effect.fnUntraced(function* (job: RepositoryWorkflowJob) {
  if (job.origin?.kind !== "automation" || !job.workflow?.automation?.statusUpdates) return job;
  const sql = (yield* RelayDb).$client;
  const [sync] = yield* sql<{ warning: string | null; revision: number; overridden: boolean }>`
    SELECT warning, settled_revision AS revision, COALESCE(record->>'overridden'='true',false) AS overridden
    FROM relay_workflow_linear_status WHERE job_id=${job.jobId}`.pipe(
    Effect.catchTag("SqlError", (cause) => new WorkflowPersistenceError({ cause })),
  );
  const desired = desiredLinearStatus(job);
  return {
    ...job,
    ...(sync?.warning ? { linearStatusWarning: sync.warning } : {}),
    ...(desired && !sync?.overridden && desired.revision > (sync?.revision ?? -1)
      ? { linearStatusUpdatePending: true }
      : {}),
  };
});

const mayCancelOwnVm = (row: WorkflowJobRecord, userId: string) => {
  const job = row.record;
  return (
    !!job.vmAdmission &&
    row.submitterUserId === userId &&
    job.origin?.kind === "manual" &&
    (job.runtime?.kind === "vm" || (job.runtime === null && job.workflow === null))
  );
};

const vmRecoveries = Effect.fnUntraced(function* (jobIds: ReadonlyArray<string>) {
  const db = yield* Effect.serviceOption(RelayDb);
  if (Option.isNone(db)) return new Map();
  return yield* readWorkflowVmRecoveries(db.value.$client, jobIds).pipe(
    Effect.mapError((cause) => new WorkflowPersistenceError({ cause })),
  );
});

const withViewerControls = Effect.fnUntraced(function* (
  row: WorkflowJobRecord,
  membership: Effect.Success<ReturnType<typeof authorizeWorkflowRepository>>,
  acceptedResponseId?: string,
) {
  const job = jobForClient(row);
  if (!job.vmAdmission) return job;
  const canManage =
    membership.role === "admin" ||
    (yield* (yield* Repositories).getAccess({
      repositoryId: row.repositoryId,
      userId: membership.userId,
    })) === "maintainer";
  const memberCheckpoint = job.progress?.checkpoint?.role === "member";
  const publishing = job.workflow?.definition.steps.some(
    (step) => step.kind === "action" && step.id === job.progress?.stepId,
  );
  const vmRecovery =
    publishing ||
    job.progress?.status === "awaiting_input" ||
    job.progress?.status === "awaiting_review"
      ? (yield* vmRecoveries([row.jobId])).get(row.jobId)
      : undefined;
  const pending = pendingWorkflowVmCheckpoint(row);
  const { vmRecovery: _storedRecovery, ...current } = job;
  return {
    ...current,
    ...(vmRecovery ? { vmRecovery, detail: null } : {}),
    ...(pending?.userId === membership.userId &&
    (acceptedResponseId === undefined || pending.responseId === acceptedResponseId)
      ? { pendingResponseId: pending.responseId }
      : {}),
    viewerControls: {
      canContinueInVm:
        job.runtime?.kind === "vm" &&
        isTerminalWorkflowJob(job.status) &&
        job.progress?.executionReleased === true &&
        job.progress.hasThread !== false &&
        !job.progress.resultSaving &&
        !row.pendingControl,
      canCancel: canManage || mayCancelOwnVm(row, membership.userId),
      canApprove: !job.progress?.resultSaving && (canManage || memberCheckpoint),
      canRespond: !job.progress?.resultSaving && (canManage || memberCheckpoint),
    },
  };
});

export const refreshWorkflowJobForClient = Effect.fn("WorkflowsApi.refreshForClient")(function* (
  jobId: string,
) {
  const store = yield* Workflows;
  let row = yield* store.getJob(jobId);
  if (!row) return null;
  if (row.record.origin?.kind === "automation") {
    yield* wakeWorkflows({ occurrenceId: row.record.origin.occurrenceId });
  } else {
    yield* refreshWorkflowJob(jobId);
    row = yield* store.getJob(jobId);
  }
  return row ? jobForClient(row) : null;
});

export const authorizeWorkflowRepository = Effect.fn("WorkflowsApi.authorize")(function* (
  repositoryId: string,
  maintain = false,
) {
  const { userId } = yield* RelayClientPrincipal;
  const membership = yield* resolveMembership({ userId });
  if (maintain) yield* requireMaintainableRepository({ membership, repositoryId });
  else yield* requireVisibleRepository({ membership, repositoryId });
  return membership;
});
const isInvalid = Schema.is(WorkflowInvalidError);
const sameManualControl = Schema.toEquivalence(WorkflowManualControl);
export const respondToWorkflowJob = Effect.fn("WorkflowsApi.respond")(function* (
  params: { readonly repositoryId: string; readonly jobId: string },
  payload: typeof RespondToWorkflowJob.Type,
) {
  const membership = yield* authorizeWorkflowRepository(params.repositoryId);
  const store = yield* Workflows;
  const row = yield* store.getJob(params.jobId);
  if (
    !row ||
    row.repositoryId !== params.repositoryId ||
    row.organizationId !== membership.organization.organizationId
  )
    return yield* tenancyNotFound("repository_not_found");
  const checkpointResponse = isWorkflowCheckpointResponse(payload);
  const approvedRoute = approvedRouteOf(payload);
  if (approvedRoute !== undefined && row.record.origin?.kind !== "board")
    return yield* new WorkflowInvalidError({
      message: "Only a board stage's review can choose a route.",
    });
  const response = withoutApprovedRoute(payload);
  const vmCheckpoint =
    checkpointResponse &&
    row.record.runtime?.kind === "vm" &&
    (row.status === "awaiting_review" || row.status === "awaiting_input");
  const ownCancel =
    (payload.operation === "cancel" || payload.operation === "retry_cancellation") &&
    mayCancelOwnVm(row, membership.userId);
  const memberResponse = checkpointResponse && row.record.progress?.checkpoint?.role === "member";
  if (!ownCancel && !memberResponse)
    yield* requireMaintainableRepository({ membership, repositoryId: params.repositoryId });
  const refreshForViewer = (acceptedResponseId?: string) =>
    Effect.gen(function* () {
      const job = (yield* refreshWorkflowJobForClient(params.jobId)) ?? jobForClient(row);
      if (!job.vmAdmission) return job;
      const latestMembership = yield* authorizeWorkflowRepository(params.repositoryId);
      const latestRow = (yield* store.getJob(params.jobId)) ?? row;
      if (latestRow.organizationId !== latestMembership.organization.organizationId)
        return yield* tenancyNotFound("repository_not_found");
      // The refresh can observe a replacement for the response accepted by this request.
      return yield* withViewerControls(latestRow, latestMembership, acceptedResponseId);
    });
  if (
    vmCheckpoint &&
    row.pendingControl?.responseId &&
    row.pendingControl.userId === membership.userId &&
    sameWorkflowResponse(row.pendingControl.response, response)
  )
    return yield* refreshForViewer(row.pendingControl.responseId);
  if (payload.operation === "retry_action") {
    const pending = row.pendingControl;
    if (
      pending?.response.operation === "retry_action" &&
      pending.response.actionId === payload.actionId &&
      pending.response.expectedRevision === payload.expectedRevision
    ) {
      if (pending.userId !== membership.userId)
        return yield* new WorkflowConflictError({
          message: "This retry belongs to another request.",
        });
      return (yield* refreshWorkflowJobForClient(params.jobId)) ?? jobForClient(row);
    }
    const receipt = row.record.progress?.actions?.find(
      (action) => action.actionId === payload.actionId,
    );
    if (!pending && receipt?.retryRevision === payload.expectedRevision)
      return (yield* refreshWorkflowJobForClient(params.jobId)) ?? jobForClient(row);
  }
  const manual = payload.operation === "pause" || payload.operation === "resume";
  if (manual) {
    const pending = row.pendingControl?.response;
    if (pending?.operation === "pause" || pending?.operation === "resume") {
      if (pending.controlId === payload.controlId) {
        if (
          !sameManualControl(pending, payload) ||
          row.pendingControl?.userId !== membership.userId
        )
          return yield* new WorkflowConflictError({
            message: "This control identity belongs to another request.",
          });
        return (yield* refreshWorkflowJobForClient(params.jobId)) ?? jobForClient(row);
      }
    }
    const receipt = row.record.progress?.lastManualControl;
    if (receipt?.controlId === payload.controlId && !row.pendingControl) {
      if (!sameManualControl(receipt, payload))
        return yield* new WorkflowConflictError({
          message: "This control identity belongs to another request.",
        });
      return (yield* refreshWorkflowJobForClient(params.jobId)) ?? jobForClient(row);
    }
    const progress = row.record.progress;
    if (!progress?.manualPauseSupported)
      return yield* new WorkflowInvalidError({
        message: "Pause/Resume requires an accepted ordered job on an updated environment.",
      });
    if (progress.revision !== payload.expectedRevision)
      return yield* new WorkflowConflictError({
        message: "This job changed. Refresh before changing its pause state.",
      });
    if (
      row.status === "cancelling" ||
      isTerminalWorkflowJob(row.status) ||
      (payload.operation === "pause" &&
        (progress.manualPause ||
          ![
            "preparing",
            "running",
            "awaiting_review",
            "awaiting_input",
            "waiting_capacity",
          ].includes(progress.underlyingStatus ?? progress.status))) ||
      (payload.operation === "resume" && !progress.manualPause)
    )
      return yield* new WorkflowConflictError({
        message: "This job cannot change its manual pause in the current state.",
      });
  }
  if (
    row.record.progress?.manualPause &&
    !manual &&
    payload.operation !== "cancel" &&
    payload.operation !== "retry_saving"
  )
    return yield* new WorkflowConflictError({
      message: "Resume the manual pause before responding or retrying.",
    });
  if (isTerminalWorkflowJob(row.status) && payload.operation !== "retry_saving")
    return yield* withViewerControls(row, membership);
  if (payload.operation === "cancel" && row.status === "cancelling")
    return yield* withViewerControls(row, membership);
  if (
    (row.pendingControl &&
      !(payload.operation === "cancel" && row.pendingControl.response.operation !== "cancel") &&
      !(payload.operation === "retry_saving" && canReplaceBlockedCheckpoint(row))) ||
    (row.status === "cancelling" && payload.operation !== "retry_cancellation")
  )
    return yield* new WorkflowConflictError({
      message: "A response is already waiting for acknowledgement. Refresh the job.",
    });
  if (
    payload.operation === "retry_saving" &&
    (row.record.progress?.revision !== payload.expectedRevision ||
      row.record.progress.resultSaving?.publicationId !== payload.publicationId ||
      !row.record.progress.resultSaving.retryable)
  )
    return yield* new WorkflowConflictError({
      message: "This saved result changed. Refresh before retrying.",
    });
  if (payload.operation === "retry_action") {
    const progress = row.record.progress;
    const action = progress?.actions?.findLast((entry) => entry.actionId === payload.actionId);
    if (
      !progress ||
      progress.revision !== payload.expectedRevision ||
      !action?.retryable ||
      action.stepId !== progress.stepId ||
      action.generation !== progress.generation
    )
      return yield* new WorkflowConflictError({
        message: "This publishing action changed. Refresh before retrying.",
      });
  }
  if (
    payload.operation === "retry_cancellation" &&
    (row.record.progress?.status !== "cancelling" ||
      !row.record.progress.retryableCancellation ||
      payload.expectedRevision !== row.record.progress?.revision)
  )
    return yield* new WorkflowConflictError({
      message: "This cancellation changed. Refresh before retrying.",
    });
  if (
    payload.operation === "retry_preparation" &&
    (row.record.progress?.status !== "paused" ||
      !row.record.progress.retryablePreparation ||
      payload.expectedRevision !== row.record.progress?.revision)
  )
    return yield* new WorkflowConflictError({
      message: "This preparation changed. Refresh before retrying.",
    });
  const progress = row.record.progress;
  const retryableApproval = workflowApprovalCanRetry(progress);
  if (vmCheckpoint && progress?.resultSaving)
    return yield* new WorkflowConflictError({
      message: "Finish saving the workflow result before responding.",
    });
  if (
    checkpointResponse &&
    ((workflowIsFinishing(row.record)
      ? payload.operation !== "approve" || !retryableApproval
      : progress?.status !==
        (payload.operation === "input" ? "awaiting_input" : "awaiting_review")) ||
      (payload.operation === "approve" && progress?.retryableApproval && !retryableApproval) ||
      (progress?.approvalPending && !retryableApproval) ||
      payload.expectedRevision !== progress?.revision ||
      payload.checkpointId !== progress?.checkpoint?.checkpointId)
  )
    return yield* new WorkflowConflictError({
      message: "This review changed. Refresh before approving.",
    });
  const requiredProtocol = row.record.requiredProtocol ?? 2;
  const previous = row.pendingControl;
  const supersededCheckpoint =
    payload.operation === "cancel" && previous?.responseId && previous.checkpointDispatch
      ? {
          responseId: previous.responseId,
          userId: previous.userId,
          response: previous.response,
          dispatch: previous.checkpointDispatch,
        }
      : undefined;
  const pendingControl = {
    userId: membership.userId,
    response,
    ...(vmCheckpoint || (row.record.runtime?.kind === "vm" && payload.operation === "retry_action")
      ? {
          responseId: yield* (yield* Crypto.Crypto).randomUUIDv4.pipe(
            Effect.catch(() => relayInternalErrorResponse("internal_error")),
          ),
        }
      : {}),
    ...(supersededCheckpoint ? { supersededCheckpoint } : {}),
  };
  const save = store.updateJob(
    row,
    {
      ...row.record,
      ...(manual
        ? {
            requiredProtocol: requiredProtocol >= 6 ? requiredProtocol : 6,
            pendingManualControl: payload,
          }
        : payload.operation === "cancel"
          ? { pendingManualControl: null }
          : {}),
      ...(payload.operation === "input" || payload.operation === "request_changes"
        ? {
            requiredProtocol: requiredProtocol >= 5 ? requiredProtocol : 5,
          }
        : {}),
      ...(payload.operation === "cancel"
        ? {
            status: "cancelling" as const,
            detail: "Cancellation requested; waiting for the environment.",
            progress: row.record.progress
              ? { ...row.record.progress, approvalPending: false, retryableApproval: false }
              : null,
          }
        : {
            detail: manual
              ? "Pause/Resume request saved; waiting for the environment."
              : "Response saved; waiting for the environment.",
          }),
      updatedAt: DateTime.formatIso(yield* DateTime.now),
    },
    pendingControl,
    row.record.runtime?.kind !== "vm",
  );
  const db = yield* Effect.serviceOption(RelayDb);
  if (row.record.runtime?.kind === "vm" && Option.isSome(db)) {
    const sql = db.value.$client;
    yield* sql
      .withTransaction(
        Effect.gen(function* () {
          const current = yield* lockWorkflowVmCheckpoint(sql, row.jobId);
          if (current?.revision !== row.revision)
            return yield* new WorkflowConflictError({
              message: "The job changed. Refresh its current state.",
            });
          if (manual) {
            const [recovering] = yield* sql`SELECT 1 FROM relay_thread_placements t
              LEFT JOIN relay_thread_vm_allocations a ON a.thread_id=t.thread_id AND a.deleted_at IS NULL
              LEFT JOIN relay_thread_vm_pauses p ON p.allocation_id=a.allocation_id AND p.generation=t.generation
              WHERE t.workflow_job_id=${row.jobId} AND t.audience='repository' AND
                (t.operation_id IS NOT NULL OR a.state IS DISTINCT FROM 'running'
                  OR p.phase IN ('pending','sealed')
                  OR (p.phase IN ('completed','cancelled') AND p.source_reopened_at IS NULL))`;
            if (recovering)
              return yield* new WorkflowConflictError({
                message: "The workflow VM is recovering. Respond to the checkpoint to continue.",
              });
          }
          if (payload.operation === "approve") yield* recordBoardApproval(sql, row, approvedRoute);
          return yield* save;
        }),
      )
      .pipe(Effect.catchTag("SqlError", (cause) => new WorkflowPersistenceError({ cause })));
  } else yield* save;
  return yield* refreshForViewer(pendingControl.responseId);
});
const errors = mapRelayCommonApiErrors("not_authorized");

const workflowVmFollowUp = Effect.fnUntraced(function* (
  params: { readonly repositoryId: string; readonly jobId: string },
  open: boolean,
) {
  const membership = yield* authorizeWorkflowRepository(params.repositoryId);
  const result = yield* (open ? openWorkflowVmFollowUp : readWorkflowVmFollowUp)({
    ...params,
    organizationId: membership.organization.organizationId,
    userId: membership.userId,
  }).pipe(
    Effect.catchTag(
      ["SqlError", "PlatformError"],
      (cause) => new WorkflowPersistenceError({ cause }),
    ),
  );
  if (result.state !== "running") {
    if (result.state !== "expired" && result.state !== "unavailable") return result;
    const publishing = yield* reconcileWorkflowVmFollowUpPush({
      ...params,
      organizationId: membership.organization.organizationId,
      userId: membership.userId,
    }).pipe(Effect.catchTag("SqlError", (cause) => new WorkflowPersistenceError({ cause })));
    return publishing ? { ...result, publishing } : result;
  }
  return {
    state: result.state,
    environmentId: result.binding.environmentId,
    threadId: result.binding.threadId,
    generation: result.binding.generation,
  };
});
const sameDefinition = Schema.toEquivalence(WorkflowDefinition);
const vmModels = ThreadVmRuntimeConfiguration.pipe(
  Effect.map(({ settings }) => settings?.workflowModelCatalog ?? null),
);
const encodeVmSubmissionKey = Schema.encodeSync(
  Schema.fromJsonString(
    Schema.Struct({
      purpose: Schema.Literal("workflow-vm-run"),
      organizationId: Schema.String,
      repositoryId: Schema.String,
      submitterUserId: Schema.String,
      requestId: Schema.String,
    }),
  ),
);
const refuseBoardStageWorkflow = Effect.fnUntraced(function* (workflowId: string) {
  if (yield* (yield* Workflows).ownedByBoard(workflowId))
    return yield* new WorkflowInvalidError({
      message: "This workflow belongs to a board stage. Change it on the board.",
    });
});
export const saveRepositoryWorkflow = Effect.fn("WorkflowsApi.save")(function* (
  repositoryId: string,
  payload: typeof import("@t3tools/contracts/workflows").SaveRepositoryWorkflow.Type,
) {
  const membership = yield* authorizeWorkflowRepository(repositoryId, true);
  yield* refuseBoardStageWorkflow(payload.workflowId);
  const store = yield* Workflows;
  const previous = yield* store.get(payload.workflowId);
  if (
    payload.definition.target.kind === "vm" &&
    ((previous && previous.repositoryId !== repositoryId) ||
      (previous?.revision ?? 0) !== payload.expectedRevision)
  ) {
    return yield* new WorkflowConflictError({
      message: "This workflow changed. Reload it before saving; your draft has been retained.",
    });
  }
  const saveContext = yield* prepareAutomationSave(
    membership.organization.organizationId,
    repositoryId,
    membership.userId,
    payload,
    previous,
  ).pipe(
    Effect.mapError((cause) =>
      isInvalid(cause) ? cause : new WorkflowPersistenceError({ cause }),
    ),
  );
  const automationOffOnly =
    previous?.repositoryId === repositoryId && isAutomationOffOnly(payload, previous);
  if (payload.definition.target.kind === "vm") {
    const lifecycleOnly =
      previous?.repositoryId === repositoryId &&
      previous.archived !== payload.archived &&
      sameDefinition(previous.definition, payload.definition);
    if (!lifecycleOnly && !automationOffOnly && !("proof" in saveContext)) {
      const issue = vmWorkflowDefinitionIssue(
        payload.definition.target.baseBranch,
        payload.definition.steps,
        yield* vmModels,
      );
      if (issue) return yield* new WorkflowInvalidError({ message: issue });
    }
  } else if (
    !automationOffOnly &&
    !payload.archived &&
    !payload.automation?.enabled &&
    (!previous ||
      previous.repositoryId !== repositoryId ||
      previous.archived ||
      targetKey(previous.definition) !== targetKey(payload.definition) ||
      !previous.automation?.trigger)
  )
    yield* validateWorkflowTarget(
      membership.organization.organizationId,
      repositoryId,
      payload.definition,
    );
  return yield* store.save(
    membership.organization.organizationId,
    repositoryId,
    payload,
    saveContext,
  );
});

export const runRepositoryWorkflow = Effect.fn("WorkflowsApi.run")(function* (
  repositoryId: string,
  payload: typeof RunRepositoryWorkflow.Type,
) {
  const membership = yield* authorizeWorkflowRepository(repositoryId);
  yield* refuseBoardStageWorkflow(payload.workflowId);
  const store = yield* Workflows;
  const organizationId = membership.organization.organizationId;
  const scope = { organizationId, repositoryId, submitterUserId: membership.userId };
  const vmRequest = payload.expectedTargetKind === "vm";
  const crypto = yield* Crypto.Crypto;
  let submission: Parameters<typeof store.getVmSubmission>[0] | undefined;
  if (vmRequest && payload.requestId) {
    const digest = yield* crypto
      .digest(
        "SHA-256",
        new TextEncoder().encode(
          encodeVmSubmissionKey({
            purpose: "workflow-vm-run",
            ...scope,
            requestId: payload.requestId,
          }),
        ),
      )
      .pipe(Effect.catch(() => relayInternalErrorResponse("internal_error")));
    submission = {
      ...scope,
      jobId: Encoding.encodeHex(digest),
      workflowId: payload.workflowId,
      instruction: payload.instruction,
    };
    const previous = yield* store.getVmSubmission(submission);
    if (previous) return jobForClient(previous);
    if (payload.replayOnly)
      return yield* new WorkflowSubmissionPendingError({
        message: "The previous submission is still unconfirmed. Check again to recover its run.",
      });
  } else if (payload.requestId || payload.replayOnly) {
    return yield* new WorkflowInvalidError({
      message: "A VM submission ID is required to check a run.",
    });
  }
  const attempt = admitRepositoryWorkflow(scope, payload, submission?.jobId);
  if (!submission) return yield* attempt;
  const original = submission;
  return yield* attempt.pipe(
    Effect.catch((error) =>
      Effect.gen(function* () {
        // A concurrent submission may have committed while this preflight was in flight.
        const accepted = yield* store.getVmSubmission(original);
        return accepted ? jobForClient(accepted) : yield* Effect.fail(error);
      }),
    ),
  );
});

const admitRepositoryWorkflow = Effect.fn("WorkflowsApi.admitManual")(function* (
  scope: {
    readonly organizationId: string;
    readonly repositoryId: string;
    readonly submitterUserId: string;
  },
  payload: typeof RunRepositoryWorkflow.Type,
  vmJobId: string | undefined,
) {
  const { organizationId, repositoryId, submitterUserId } = scope;
  const store = yield* Workflows;
  const workflow = yield* store.get(payload.workflowId);
  if (
    !workflow ||
    workflow.repositoryId !== repositoryId ||
    workflow.organizationId !== organizationId
  )
    return yield* tenancyNotFound("repository_not_found");
  if (payload.expectedRevision !== undefined && payload.expectedRevision !== workflow.revision)
    return yield* new WorkflowConflictError({
      message: "The saved workflow changed. Review it and try again.",
      workflowRevision: workflow.revision,
    });
  if (workflow.archived)
    return yield* new WorkflowInvalidError({ message: "Restore this workflow before running it." });
  if (workflow.definition.target.kind !== payload.expectedTargetKind)
    return yield* workflowRunTargetChanged();
  let vm: NonNullable<Parameters<typeof store.createManualJob>[1]["vm"]> | undefined;
  if (workflow.definition.target.kind === "vm") {
    const subjectIssue = workflowCommitSubjectStartIssue(workflow.definition);
    if (subjectIssue) return yield* new WorkflowInvalidError({ message: subjectIssue });
    const { settings } = yield* ThreadVmRuntimeConfiguration;
    if (settings?.workflowExecutionEnabled !== true) return yield* vmWorkflowExecutionUnavailable();
    if (!vmJobId)
      return yield* new WorkflowInvalidError({
        message: "A VM submission ID is required to run this workflow.",
      });
    if (!settings.workflowModelCatalog)
      return yield* new WorkflowInvalidError({
        message: "Verify the workflow VM build and its Codex models before running.",
      });
    const issue = vmWorkflowDefinitionIssue(
      workflow.definition.target.baseBranch,
      workflow.definition.steps,
      settings.workflowModelCatalog,
    );
    if (issue) return yield* new WorkflowInvalidError({ message: issue });
    yield* store.checkWorkflowVmSubmissionAccess(scope);
    yield* store.requireWorkflowVmLimit(organizationId);
    const codex = yield* store.getWorkflowVmCodexConnection(organizationId);
    if (codex?.status !== "connected")
      return yield* new WorkflowInvalidError({
        message: "Connect Codex for this organization before running a VM workflow.",
      });
    const githubApp = yield* Effect.serviceOption(GithubApp);
    if (Option.isNone(githubApp))
      return yield* new WorkflowInvalidError({
        message:
          "Ask your Launchpad operator to configure the GitHub App before running this VM workflow.",
      });
    const github = yield* resolveWorkflowVmGitHub({
      organizationId,
      repositoryId,
      baseBranch: workflow.definition.target.baseBranch,
      publishingSteps: workflow.definition.steps,
    }).pipe(
      Effect.provideService(GithubApp, githubApp.value),
      Effect.mapError((error) => {
        if (error._tag === "SqlError") return new WorkflowPersistenceError({ cause: error });
        if (!error.vmStartFailure) return error;
        return new WorkflowInvalidError({
          message: error.message,
          vmStartFailure: error.vmStartFailure,
          vmStartFailureRevision: workflow.revision,
        });
      }),
    );
    vm = { codexConnectionId: codex.connectionId, github };
  } else {
    yield* validateWorkflowTarget(organizationId, repositoryId, workflow.definition);
  }
  const jobId =
    vmJobId ??
    (yield* (yield* Crypto.Crypto).randomUUIDv4.pipe(
      Effect.catch(() => relayInternalErrorResponse("internal_error")),
    ));
  const now = DateTime.formatIso(yield* DateTime.now);
  const job = {
    origin: { kind: "manual" as const, userId: submitterUserId },
    jobId,
    repositoryId,
    workflowId: workflow.workflowId,
    runtime: null,
    instruction: payload.instruction,
    status: "queued" as const,
    detail: vm ? "Waiting for a VM slot." : null,
    ...(vm ? { queueReason: { code: "vm_waiting_capacity" as const, retryAt: null } } : {}),
    workflow: null,
    progress: null,
    createdAt: now,
    updatedAt: now,
  };
  const saved = yield* store.createManualJob(
    {
      jobId,
      repositoryId,
      organizationId,
      submitterUserId,
      repositoryCanonicalKey: vm?.github.canonicalKey ?? null,
      status: "queued",
      record: job,
      revision: 0,
      leaseUntil: null,
      pendingControl: null,
      createdAt: now,
      checkedAt: now,
    },
    {
      expectedRevision: workflow.revision,
      expectedTargetKind: payload.expectedTargetKind,
      hasReviewedRevision: payload.expectedRevision !== undefined,
      ...(vm ? { vm } : {}),
    },
  );
  if (vm) return jobForClient(saved);
  return (yield* refreshWorkflowJobForClient(jobId)) ?? job;
});

export const workflowsApi = HttpApiBuilder.group(RelayApi, "workflows", (handlers) =>
  handlers
    .handle("list", ({ params }) =>
      Effect.gen(function* () {
        const membership = yield* authorizeWorkflowRepository(params.repositoryId);
        return {
          workflows: yield* (yield* Workflows).list(params.repositoryId),
          automationSupported: true,
          automationSummaries: yield* automationSummaries(params.repositoryId).pipe(
            Effect.mapError((cause) => new WorkflowPersistenceError({ cause })),
          ),
          vmAuthoring: { models: yield* vmModels },
          vmExecutionAvailable:
            (yield* ThreadVmRuntimeConfiguration).settings?.workflowExecutionEnabled === true,
          vmAutomationAvailable: yield* vmAutomationAvailable(
            membership.organization.organizationId,
          ),
        };
      }).pipe(errors),
    )
    .handle("save", ({ params, payload }) =>
      saveRepositoryWorkflow(params.repositoryId, payload).pipe(errors),
    )
    .handle("listJobs", ({ params }) =>
      Effect.gen(function* () {
        yield* authorizeWorkflowRepository(params.repositoryId);
        const rows = yield* (yield* Workflows).listJobs(params.repositoryId);
        const recovery = yield* vmRecoveries(
          rows.filter(({ record }) => record.vmAdmission).map(({ jobId }) => jobId),
        );
        return {
          jobs: rows.map(({ record }) => ({
            ...(recovery.has(record.jobId) ? { vmRecovery: recovery.get(record.jobId)! } : {}),
            jobId: record.jobId,
            repositoryId: record.repositoryId,
            workflowId: record.workflowId,
            runtime: record.runtime,
            targetKind: record.vmAdmission ? ("vm" as const) : (record.runtime?.kind ?? "machine"),
            instruction: record.instruction.slice(0, 280),
            status: record.status,
            detail: record.detail?.slice(0, 500) ?? null,
            createdAt: record.createdAt,
            updatedAt: record.updatedAt,
          })),
        };
      }).pipe(errors),
    )
    .handle("pageActiveJobs", ({ query }) =>
      Effect.gen(function* () {
        const { userId } = yield* RelayClientPrincipal;
        return yield* pageActiveWorkflowRuns(yield* RelayDb, userId, query);
      }).pipe(errors),
    )
    .handle("pageJobs", ({ params, query }) =>
      Effect.gen(function* () {
        yield* authorizeWorkflowRepository(params.repositoryId);
        const page = yield* (yield* Workflows).pageJobs(params.repositoryId, query);
        const recovery = yield* vmRecoveries(
          page.jobs.filter((job) => job.targetKind === "vm").map((job) => job.jobId),
        );
        return {
          ...page,
          jobs: page.jobs.map((job) => {
            const vmRecovery = recovery.get(job.jobId);
            return vmRecovery
              ? {
                  ...job,
                  vmRecovery,
                  detail: null,
                  needsAttention:
                    vmRecovery.state === "recovery_error" ||
                    ((vmRecovery.state === "paused" || vmRecovery.state === "saved") &&
                      job.needsAttention),
                }
              : job;
          }),
        };
      }).pipe(errors),
    )
    .handle("run", ({ params, payload }) =>
      runRepositoryWorkflow(params.repositoryId, payload).pipe(errors),
    )
    .handle("getJob", ({ params, query }) =>
      Effect.gen(function* () {
        const membership = yield* authorizeWorkflowRepository(params.repositoryId);
        const row = yield* (yield* Workflows).getJob(params.jobId);
        if (
          !row ||
          row.repositoryId !== params.repositoryId ||
          row.organizationId !== membership.organization.organizationId
        )
          return yield* tenancyNotFound("repository_not_found");
        const job = (yield* refreshWorkflowJobForClient(params.jobId)) ?? jobForClient(row);
        if (!job.vmAdmission) return yield* withLinearStatusWarning(job);
        const latestMembership = yield* authorizeWorkflowRepository(params.repositoryId);
        const latestRow = (yield* (yield* Workflows).getJob(params.jobId)) ?? row;
        if (latestRow.organizationId !== latestMembership.organization.organizationId)
          return yield* tenancyNotFound("repository_not_found");
        const selected = yield* withViewerControls(latestRow, latestMembership).pipe(
          Effect.flatMap(withLinearStatusWarning),
        );
        const activity = yield* readWorkflowAgentActivity(
          (yield* RelayDb).$client,
          latestRow,
          latestMembership.userId,
          query.agentMessages,
        );
        return activity ? { ...selected, agentActivity: activity } : selected;
      }).pipe(errors),
    )
    .handle("getJobResult", ({ params }) =>
      Effect.gen(function* () {
        const membership = yield* authorizeWorkflowRepository(params.repositoryId);
        const sql = (yield* RelayDb).$client;
        const scope = { ...params, organizationId: membership.organization.organizationId };
        return yield* sql
          .withTransaction(
            Effect.gen(function* () {
              yield* requireWorkflowVmViewer(sql, scope, membership.userId);
              return (yield* readWorkflowVmBinding(sql, scope)).placement;
            }),
          )
          .pipe(Effect.catchTag("SqlError", (cause) => new WorkflowPersistenceError({ cause })));
      }).pipe(errors),
    )
    .handle("continueInVm", ({ params }) => workflowVmFollowUp(params, true).pipe(errors))
    .handle("getVmFollowUp", ({ params }) => workflowVmFollowUp(params, false).pipe(errors))
    .handle("listSavedResults", ({ params, query }) =>
      listSavedWorkflowResults({ ...params, ...query }),
    )
    .handle("readSavedResult", ({ params }) => readSavedWorkflowResult(params))
    .handle("getSavedHistory", ({ params, query }) =>
      getSavedWorkflowHistory({ ...params, ...query }),
    )
    .handle("getSavedAttachment", ({ params }) => getSavedWorkflowAttachment(params))
    .handle("respond", ({ params, payload }) => respondToWorkflowJob(params, payload).pipe(errors)),
);
import {
  listSavedWorkflowResults,
  readSavedWorkflowResult,
  getSavedWorkflowHistory,
  getSavedWorkflowAttachment,
} from "./WorkflowResultsApi.ts";

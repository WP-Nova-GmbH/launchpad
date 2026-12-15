import { reconcileWorkflowVmFollowUpPush } from "../jobs/WorkflowVmFollowUpPush.ts";
import { readWorkflowVmRecoveries } from "../threads/WorkflowVmRecovery.ts";
import {
  openWorkflowVmFollowUp,
  readWorkflowVmFollowUp,
} from "../threads/WorkflowVmFollowUpLifecycle.ts";
import { RelayApi, RelayClientPrincipal } from "@t3tools/contracts/relay";
import { sameOrganizationSkills } from "@t3tools/contracts";
import {
  WorkflowConflictError,
  WorkflowInvalidError,
  WorkflowManualControl,
  RespondToWorkflowJob,
  isTerminalWorkflowJob,
  workflowApprovalCanRetry,
  workflowIsFinishing,
  type RepositoryWorkflowJob,
} from "@t3tools/contracts/workflows";
import * as Crypto from "effect/Crypto";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as HttpApiBuilder from "effect/unstable/httpapi/HttpApiBuilder";
import { wakeWorkflows } from "../jobs/WorkflowWake.ts";
import { Workflows, WorkflowPersistenceError, type WorkflowJobRecord } from "../jobs/Workflows.ts";
import { refreshWorkflowJob } from "../jobs/WorkflowDispatcher.ts";
import { pageActiveWorkflowRuns } from "../jobs/ActiveWorkflowRuns.ts";
import { readWorkflowAgentActivity } from "../jobs/WorkflowAgentActivity.ts";
import {
  isWorkflowCheckpointResponse,
  lockWorkflowVmCheckpoint,
  pendingWorkflowVmCheckpoint,
} from "../jobs/WorkflowVmCheckpoint.ts";
import { ThreadVmRuntimeConfiguration } from "../threads/ThreadVmRuntimeConfiguration.ts";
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
const vmModels = ThreadVmRuntimeConfiguration.pipe(
  Effect.map(({ settings }) => settings?.workflowModelCatalog ?? null),
);

export const workflowsApi = HttpApiBuilder.group(RelayApi, "workflows", (handlers) =>
  handlers
    .handle("readVmModels", ({ params }) =>
      Effect.gen(function* () {
        yield* authorizeWorkflowRepository(params.repositoryId);
        return yield* vmModels;
      }).pipe(errors),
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
        const recovery = yield* vmRecoveries(page.jobs.map((job) => job.jobId));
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
        if (!job.vmAdmission) return job;
        const latestMembership = yield* authorizeWorkflowRepository(params.repositoryId);
        const latestRow = (yield* (yield* Workflows).getJob(params.jobId)) ?? row;
        if (latestRow.organizationId !== latestMembership.organization.organizationId)
          return yield* tenancyNotFound("repository_not_found");
        const selected = yield* withViewerControls(latestRow, latestMembership);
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

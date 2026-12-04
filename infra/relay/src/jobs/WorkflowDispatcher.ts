import { WorkflowOrigin } from "@t3tools/contracts";
import { RelayJobId } from "@t3tools/contracts/relay";
import {
  WORKFLOW_PROTOCOL,
  workflowUsesConversationSteps,
  workflowUsesOrganizationSkills,
  WORKFLOW_VM_PUBLISHING_PROTOCOL,
  WorkflowInvalidError,
  WorkflowManualControl,
  WorkflowResultSaving,
  isTerminalWorkflowJob,
  type WorkflowControl,
  type WorkflowControlResult,
  type RepositoryWorkflowJob,
  type WorkflowVmDispatchBinding,
} from "@t3tools/contracts/workflows";
import * as DateTime from "effect/DateTime";
import * as Crypto from "effect/Crypto";
import * as Effect from "effect/Effect";
import * as HttpClientError from "effect/unstable/http/HttpClientError";
import * as Schema from "effect/Schema";
import * as Option from "effect/Option";
import { RelayDb } from "../db.ts";
import { readWorkflowVmBinding } from "./WorkflowVmBinding.ts";
import {
  authorizeWorkflowVmCheckpoint,
  authorizeWorkflowVmPublishingRetry,
  isWorkflowCheckpointResponse,
  lockWorkflowVmCheckpoint,
  restoreSupersededWorkflowCheckpoint,
} from "./WorkflowVmCheckpoint.ts";
import { WorkflowVmPreparation } from "./WorkflowVmPreparation.ts";
import * as Semaphore from "effect/Semaphore";
import { AutomaticOffers } from "../workflowEvents/AutomaticOffer.ts";
import { blocked, originalAuthority, WorkflowQueued } from "../workflowEvents/OriginalAuthority.ts";
import { ThreadVmRuntimeConfiguration } from "../threads/ThreadVmRuntimeConfiguration.ts";
import { ThreadArtifactObjectStorage } from "../threads/ThreadArtifactObjects.ts";
import { readCardPublishedHead } from "../boards/CardVmPublishing.ts";
import { hasReboundWorkflowCheckpoint } from "../threads/WorkflowVmWorkspace.ts";
import {
  makeWorkflowVmRecovery,
  workflowPublishingCancellationDetail,
} from "../threads/WorkflowVmRecovery.ts";
import {
  releaseWorkflowPublishingRecovery,
  workflowPublishingCancellationOutcome,
} from "../threads/WorkflowVmPublishingRecovery.ts";
import { queueReasonText } from "../workflowSources/IssueContext.ts";
import {
  EnvironmentConnector,
  type EnvironmentConnectorError,
} from "../environments/EnvironmentConnector.ts";
import { requireMaintainableRepository, requireVisibleRepository } from "../http/TenancyApi.ts";
import { Organizations } from "../tenancy/Organizations.ts";
import { GithubApp } from "../tenancy/GithubApp.ts";
import { Repositories } from "../tenancy/Repositories.ts";
import {
  boardAuthorizesCancel,
  Workflows,
  WorkflowPersistenceError,
  type WorkflowJobRecord,
  type WorkflowDispatchScope,
} from "./Workflows.ts";
import { validateWorkflowTarget, vmWorkflowExecutionUnavailable } from "./WorkflowTarget.ts";
import {
  knownWorkflowVmPublishingCancellation,
  observeWorkflowVmPublishingCancellation,
  readWorkflowVmPublishCommands,
  readWorkflowVmPublishing,
  type WorkflowVmPublication,
} from "./WorkflowVmPublishing.ts";
export { validateWorkflowTarget } from "./WorkflowTarget.ts";

const decodeOrigin = Schema.decodeUnknownEffect(WorkflowOrigin);

const sameManualControl = Schema.toEquivalence(WorkflowManualControl);
const sameResultSaving = Schema.toEquivalence(Schema.UndefinedOr(WorkflowResultSaving));
const isWorkflowInvalidError = Schema.is(WorkflowInvalidError);
const isWorkflowQueued = Schema.is(WorkflowQueued);

const publishingRunnerUpdate = "Update the workflow VM runner before publishing.";
const boardRunnerUpdate = "Update the workflow VM runner before running board stages.";
const cardConversationBusy = "Waiting for the card's current conversation turn to finish.";

function vmStartControl(
  job: RepositoryWorkflowJob,
  origin: WorkflowOrigin,
  control: WorkflowControl,
  cardPublishedHead: string | null | undefined,
): WorkflowControl {
  if (control.operation !== "start") return control;
  if (origin.kind === "board" && job.board)
    return {
      ...control,
      issueKey: job.board.issueKey,
      routes: job.board.routes,
      ...(cardPublishedHead === undefined ? {} : { cardPublishedHead }),
    };
  if (origin.kind === "automation" && job.issueSnapshot)
    return { ...control, issueKey: job.issueSnapshot.identifier };
  return control;
}

function supportsVmPublishing(result: WorkflowControlResult) {
  return (result.vmPublishingProtocol ?? 0) >= WORKFLOW_VM_PUBLISHING_PROTOCOL;
}

function isMachinePreflightUnavailable(error: EnvironmentConnectorError) {
  if (error._tag === "EnvironmentMintRequestTimedOut") return true;
  if (
    error._tag !== "EnvironmentMintRequestFailed" ||
    !HttpClientError.isHttpClientError(error.cause)
  )
    return false;
  const { reason } = error.cause;
  // Cloudflare can return HTTP 530 when a managed tunnel is disconnected.
  return (
    reason._tag === "TransportError" ||
    ((reason._tag === "StatusCodeError" || reason._tag === "DecodeError") &&
      [502, 503, 504, 530].includes(reason.response.status))
  );
}

type CheckpointDispatch = NonNullable<
  NonNullable<WorkflowJobRecord["pendingControl"]>["checkpointDispatch"]
>;
const sameWorkflowVmDispatch = (attempt: CheckpointDispatch, binding: WorkflowVmDispatchBinding) =>
  attempt.allocationId === binding.allocationId &&
  attempt.operationId === binding.operationId &&
  attempt.environmentId === binding.environmentId &&
  attempt.generation === binding.generation;

const clearUnacceptedOffer = (job: RepositoryWorkflowJob): RepositoryWorkflowJob => ({
  ...job,
  workflow: null,
  runtime: null,
  issueSnapshot: undefined,
  offerAuthority: undefined,
  startAttempted: undefined,
  instruction: job.event ? `${job.event.identifier}: ${job.event.title}` : job.instruction,
  status: "queued",
});

const canDeliverControl = Effect.fnUntraced(function* (
  row: WorkflowJobRecord,
  userId: string,
  allowRepositoryMember: boolean,
) {
  if (boardAuthorizesCancel(row)) return true;
  const membership = yield* (yield* Organizations).getMembershipForUser({ userId });
  if (membership?.organization.organizationId !== row.organizationId) return false;
  const scope = { membership, repositoryId: row.repositoryId };
  const authorization = allowRepositoryMember
    ? requireVisibleRepository(scope).pipe(Effect.asVoid)
    : requireMaintainableRepository(scope).pipe(Effect.asVoid);
  return yield* authorization.pipe(
    Effect.as(true),
    Effect.catchTags({
      RelayTenancyForbiddenError: () => Effect.succeed(false),
      RelayTenancyNotFoundError: () => Effect.succeed(false),
    }),
  );
});

const queuedWorkflowVmReason = Effect.fnUntraced(function* (
  row: WorkflowJobRecord,
  codexConnectionId: string,
) {
  const store = yield* Workflows;
  const workflow = yield* store.get(row.record.workflowId);
  if (
    !workflow ||
    workflow.archived ||
    workflow.repositoryId !== row.repositoryId ||
    workflow.organizationId !== row.organizationId
  )
    return "workflow_unavailable" as const;
  const repository = yield* (yield* Repositories).getById({ repositoryId: row.repositoryId });
  if (repository?.organizationId !== row.organizationId) return "workflow_unavailable" as const;
  if (workflow.definition.target.kind !== "vm") return "vm_target_changed" as const;
  const connection = yield* store.getWorkflowVmCodexConnection(row.organizationId);
  if (connection && connection.connectionId !== codexConnectionId)
    return "vm_codex_replaced" as const;
  if (connection?.status !== "connected") return "vm_waiting_codex" as const;
  if ((yield* store.getWorkflowVmLimit(row.organizationId)) === 0)
    return "vm_limit_disabled" as const;
  return "vm_waiting_capacity" as const;
});

export const refreshWorkflowJob = Effect.fn("WorkflowDispatcher.refresh")(function* (
  jobId: string,
) {
  const store = yield* Workflows;
  let row = yield* store.claim(jobId);
  if (!row) return (yield* store.getJob(jobId))?.record ?? null;
  const leaseUntil = row.leaseUntil!;
  const update = (
    previous: WorkflowJobRecord,
    record: RepositoryWorkflowJob,
    pending = previous.pendingControl,
    release = false,
  ) => store.updateJob(previous, record, pending, release, leaseUntil);
  if (
    isTerminalWorkflowJob(row.record.status) &&
    !row.record.progress?.resultSaving &&
    row.pendingControl?.response.operation !== "retry_saving"
  ) {
    yield* store.release(jobId, leaseUntil);
    return row.record;
  }
  const refresh = Effect.gen(function* () {
    const now = DateTime.formatIso(yield* DateTime.now);
    let job = row!.record;
    const automaticVm = !!job.vmAdmission && job.origin?.kind === "automation";
    const vmExecutionEnabled = automaticVm
      ? Option.getOrUndefined(yield* Effect.serviceOption(ThreadVmRuntimeConfiguration))?.settings
          ?.workflowExecutionEnabled === true
      : false;
    const preparation = job.vmAdmission
      ? yield* Effect.serviceOption(WorkflowVmPreparation)
      : Option.none();
    const rejectVmStart = Effect.fnUntraced(function* (detail: string) {
      row = yield* update(
        row!,
        {
          ...job,
          status: "cancelling",
          startAttempted: false,
          vmCancellationConfirmed: true,
          vmStartRejection: detail,
          queueReason: null,
          detail,
          updatedAt: now,
        },
        null,
      );
      return Option.isSome(preparation)
        ? yield* preparation.value.advance(row, leaseUntil)
        : row.record;
    });
    const vmRuntime = job.runtime?.kind === "vm" ? job.runtime : null;
    if (job.vmAdmission && vmRuntime === null) {
      if (row!.pendingControl?.response.operation === "cancel")
        return (yield* store.settleQueuedVmCancellation(row!, leaseUntil)).record;
      if (job.status !== "queued") return job;
      if (automaticVm) {
        if ((job.queueReason?.retryAt ?? 0) > Date.parse(now)) return job;
        if (!vmExecutionEnabled) return yield* blocked("vm_execution_disabled");
        const db = yield* Effect.serviceOption(RelayDb);
        if (Option.isNone(db)) return yield* blocked("source_unavailable");
        yield* db.value.$client.withTransaction(
          originalAuthority(row!).pipe(Effect.provideService(RelayDb, db.value)),
        );
      }
      const code = yield* queuedWorkflowVmReason(row!, job.vmAdmission.codexConnectionId);
      if (
        code === "vm_waiting_capacity" &&
        job.queueReason?.code === "target_invalid" &&
        (job.queueReason.retryAt ?? 0) > Date.parse(now)
      )
        return job;
      const detail = queueReasonText[code];
      if (
        job.queueReason?.code !== code ||
        job.queueReason.retryAt !== null ||
        job.detail !== detail
      )
        row = yield* update(row!, {
          ...job,
          queueReason: { code, retryAt: null },
          detail,
          updatedAt: now,
        });
      return Option.isSome(preparation)
        ? yield* preparation.value.advance(row!, leaseUntil)
        : row!.record;
    }
    let vm: Effect.Success<ReturnType<typeof readWorkflowVmBinding>> | null = null;
    const db = vmRuntime ? yield* Effect.serviceOption(RelayDb) : Option.none();
    const github = vmRuntime ? yield* Effect.serviceOption(GithubApp) : Option.none();
    const observePublication = (publication: WorkflowVmPublication) =>
      Option.isSome(db) && Option.isSome(github)
        ? observeWorkflowVmPublishingCancellation(publication).pipe(
            Effect.provideService(RelayDb, db.value),
            Effect.provideService(GithubApp, github.value),
          )
        : Effect.succeed(null);
    if (vmRuntime) {
      if (job.status === "cancelling" && job.vmCancellationConfirmed === true)
        return Option.isSome(preparation)
          ? yield* preparation.value.advance(row!, leaseUntil)
          : job;
      if (Option.isSome(db)) {
        vm = yield* readWorkflowVmBinding(db.value.$client, {
          jobId,
          organizationId: row!.organizationId,
          repositoryId: row!.repositoryId,
          threadId: vmRuntime.threadId,
        }).pipe(Effect.catchTag("RelayTenancyNotFoundError", () => Effect.succeed(null)));
      }
      if (
        !vm ||
        (row!.pendingControl?.response.operation === "cancel" && job.startAttempted === false)
      ) {
        const objects = yield* Effect.serviceOption(ThreadArtifactObjectStorage);
        const crypto = yield* Effect.serviceOption(Crypto.Crypto);
        if (!vm && Option.isSome(db) && Option.isSome(objects) && Option.isSome(crypto)) {
          const recovered = yield* makeWorkflowVmRecovery(db.value.$client, objects.value)
            .advance(row!, leaseUntil, observePublication)
            .pipe(
              Effect.provideService(Crypto.Crypto, crypto.value),
              Effect.mapError((cause) => new WorkflowPersistenceError({ cause })),
            );
          if (recovered) return recovered;
        }
        if (row!.pendingControl?.supersededCheckpoint || row!.pendingControl?.checkpointDispatch)
          return job;
        if (!isTerminalWorkflowJob(job.status) && Option.isSome(preparation))
          return yield* preparation.value.advance(row!, leaseUntil);
        return job;
      }
      if (
        Option.isSome(db) &&
        !(vm.binding.cardId !== undefined && job.progress === null) &&
        !(yield* hasReboundWorkflowCheckpoint(db.value.$client, vm.binding).pipe(
          Effect.mapError((cause) => new WorkflowPersistenceError({ cause })),
        ))
      )
        return job;
      const attemptedCheckpoint =
        row!.pendingControl?.checkpointDispatch ??
        row!.pendingControl?.supersededCheckpoint?.dispatch;
      if (attemptedCheckpoint && !sameWorkflowVmDispatch(attemptedCheckpoint, vm.binding))
        return job;
      if (
        job.origin?.kind === "board" &&
        job.startAttempted === false &&
        !row!.pendingControl &&
        job.queueReason?.code === "environment_busy" &&
        (job.queueReason.retryAt ?? 0) > Date.parse(now)
      )
        return job;
      if (automaticVm && job.startAttempted === false && !row!.pendingControl) {
        if ((job.queueReason?.retryAt ?? 0) > Date.parse(now)) return job;
        if (!vmExecutionEnabled) return yield* blocked("vm_execution_disabled");
      }
    }
    const connector = yield* EnvironmentConnector;
    const origin = yield* decodeOrigin(
      job.origin ??
        (row!.submitterUserId ? { kind: "manual", userId: row!.submitterUserId } : undefined),
    );
    const dispatchIdentity = () => ({
      userId: origin.kind === "manual" ? origin.userId : null,
      workflowOrigin: origin,
      ...(row!.pendingControl ? { requestedBy: row!.pendingControl.userId } : {}),
    });
    const minimumProtocol =
      job.workflow === null ? WORKFLOW_PROTOCOL : origin.kind === "automation" ? 8 : 4;
    if ((job.requiredProtocol ?? 2) < minimumProtocol) {
      row = yield* update(
        row!,
        { ...job, requiredProtocol: minimumProtocol, updatedAt: now },
        row!.pendingControl,
        false,
      );
      job = row.record;
    }
    let workflow = job.workflow;
    if (row!.pendingControl?.response.operation === "cancel") {
      if (workflow === null) {
        row = yield* update(
          row!,
          { ...job, status: "cancelled", detail: "Cancelled before acceptance.", updatedAt: now },
          null,
          false,
        );
        return row.record;
      }
      if (
        origin.kind === "automation" &&
        job.runtime?.kind === "machine" &&
        job.startAttempted === false &&
        job.progress === null
      )
        return (yield* store.settlePreparedMachineCancellation(row!, leaseUntil)).record;
    }
    // Queued jobs adopt the current definition. A dispatching offer stays frozen
    // through timeout and retries until the executor answers authoritatively.
    if (workflow === null) {
      if (origin.kind === "automation") {
        if (
          job.queueReason?.retryAt &&
          job.queueReason.retryAt > (yield* DateTime.now).epochMilliseconds
        )
          return job;
        const automatic = yield* Effect.serviceOption(AutomaticOffers);
        if (automatic._tag === "None")
          return yield* new WorkflowQueued({ code: "source_unavailable", retryAt: null });
        row = yield* automatic.value.prepare(row!, leaseUntil);
        job = row.record;
        workflow = job.workflow!;
      } else {
        workflow = yield* store.get(job.workflowId);
        if (workflow === null || workflow.archived) {
          row = yield* update(
            row!,
            {
              ...job,
              queueReason: undefined,
              detail: "The workflow is archived or unavailable. Restore it or cancel this job.",
              updatedAt: now,
            },
            row!.pendingControl,
            false,
          );
          return row.record;
        }
        if (workflow.definition.target.kind === "vm")
          return yield* vmWorkflowExecutionUnavailable();
        const canonicalKey = yield* validateWorkflowTarget(
          row!.organizationId,
          job.repositoryId,
          workflow.definition,
        );
        const machineTarget = workflow.definition.target;
        const publishing = workflow.definition.steps.filter((step) => step.kind === "action");
        const protocol = WORKFLOW_PROTOCOL;
        const binding = {
          organizationId: row!.organizationId,
          repositoryId: job.repositoryId,
          projectId: machineTarget.projectId,
        };
        const probe = yield* connector
          .dispatchJob({
            ...dispatchIdentity(),
            environmentId: machineTarget.environmentId,
            jobId: RelayJobId.make(jobId),
            repositoryCanonicalKey: canonicalKey,
            baseBranch: "HEAD",
            instruction: job.instruction,
            workflowControl: { ...binding, operation: "status" },
          })
          .pipe(Effect.catchIf(isMachinePreflightUnavailable, () => Effect.succeed(null)));
        if (probe === null)
          return (yield* update(row!, {
            ...job,
            queueReason: { code: "environment_offline", retryAt: null },
            detail: queueReasonText.environment_offline,
            updatedAt: now,
          })).record;
        if (
          !probe.workflowResult ||
          probe.workflowResult.protocol < protocol ||
          (workflowUsesOrganizationSkills(workflow.definition) &&
            !probe.workflowResult.organizationSkillPrompts) ||
          (workflowUsesConversationSteps(workflow.definition) &&
            !probe.workflowResult.conversationSteps) ||
          publishing.some((step) => !probe.workflowResult?.actions?.includes(step.action))
        )
          return (yield* update(row!, {
            ...job,
            queueReason: { code: "environment_update", retryAt: null },
            detail: "Update this environment to a version that supports repository workflows.",
            updatedAt: now,
          })).record;
        if (probe.workflowResult.progress !== null)
          return yield* new WorkflowInvalidError({
            message: "Unexpected job acceptance before this workflow was offered.",
          });
        if (probe.workflowResult.outcome !== "missing")
          return yield* new WorkflowInvalidError({
            message: probe.workflowResult.detail ?? "Workflow execution is unavailable.",
          });
        job = {
          ...job,
          runtime: machineTarget,
          startAttempted: false,
          workflow,
          requiredProtocol: protocol,
          status: "dispatching",
          queueReason: undefined,
          detail: "Offering this workflow to its environment.",
          updatedAt: now,
        };
        row = yield* store.bindManualOffer(
          { ...row!, repositoryCanonicalKey: canonicalKey },
          job,
          leaseUntil,
        );
      }
    }
    const runtime = job.runtime;
    if (
      !runtime ||
      (vm
        ? workflow.definition.target.kind !== "vm"
        : runtime.kind !== "machine" || workflow.definition.target.kind !== "machine")
    )
      return yield* new WorkflowInvalidError({
        message: "This workflow has no supported execution binding.",
      });
    const destination = vm?.binding ?? (runtime.kind === "machine" ? runtime : null);
    if (!destination) return job;
    const binding = {
      organizationId: row!.organizationId,
      repositoryId: job.repositoryId,
      projectId: destination.projectId,
    };
    const canonicalKey = vm?.snapshot.canonicalKey ?? row!.repositoryCanonicalKey;
    if (canonicalKey === null)
      return yield* new WorkflowInvalidError({
        message: "The offered repository binding is missing.",
      });
    const cardId = vm?.binding.cardId;
    const cardPublishedHead =
      cardId !== undefined && Option.isSome(db)
        ? yield* readCardPublishedHead(db.value.$client, cardId).pipe(
            Effect.mapError((cause) => new WorkflowPersistenceError({ cause })),
          )
        : undefined;
    const dispatch = (workflowControl: WorkflowControl) =>
      connector
        .dispatchJob({
          ...dispatchIdentity(),
          environmentId: destination.environmentId,
          jobId: RelayJobId.make(jobId),
          repositoryCanonicalKey: canonicalKey,
          baseBranch: vm?.snapshot.branch ?? "HEAD",
          instruction: job.instruction,
          workflowControl: vm
            ? vmStartControl(job, origin, workflowControl, cardPublishedHead)
            : workflowControl,
          ...(vm ? { workflowVmBinding: vm.binding } : {}),
        })
        .pipe(
          Effect.tap((reply) =>
            vm &&
            reply.workflowResult?.progress &&
            reply.workflowResult.progress.threadId !== vm.binding.threadId
              ? Effect.fail(
                  new WorkflowInvalidError({
                    message: "Workflow progress belongs to a different VM thread.",
                  }),
                )
              : Effect.void,
          ),
        );
    const withdrawControl = (previous: WorkflowJobRecord, pendingOperation: string) =>
      update(
        previous,
        {
          ...previous.record,
          ...(vm && pendingOperation === "cancel" && previous.record.status === "cancelling"
            ? { status: previous.record.progress?.status ?? "preparing" }
            : {}),
          detail:
            "The saved response author no longer has permission. A permitted repository member must respond.",
          pendingManualControl: null,
          updatedAt: now,
        },
        pendingOperation === "cancel"
          ? restoreSupersededWorkflowCheckpoint(previous.pendingControl)
          : null,
        false,
      );
    let control: WorkflowControl = { ...binding, operation: "status" };
    let memberCanDeliver = false;
    let reconcilingCheckpoint = false;
    if (row!.pendingControl) {
      // A saved response is only deliverable while its author still has the checkpoint's role.
      const pending = row!.pendingControl;
      const response = pending.response;
      const checkpointResponse = isWorkflowCheckpointResponse(response);
      const ownVmCancellation =
        vm &&
        origin.kind === "manual" &&
        row!.submitterUserId === pending.userId &&
        (response.operation === "cancel" || response.operation === "retry_cancellation");
      const memberCheckpoint = checkpointResponse && job.progress?.checkpoint?.role === "member";
      memberCanDeliver = memberCheckpoint || Boolean(ownVmCancellation);
      if (!(yield* canDeliverControl(row!, pending.userId, memberCanDeliver))) {
        if (
          !pending.checkpointDispatch ||
          (!checkpointResponse && response.operation !== "retry_action")
        ) {
          row = yield* withdrawControl(row!, response.operation);
          return row.record;
        }
        // An earlier send can still be in flight. Poll without sending it again
        // or dropping the proof needed to safely cancel it.
        reconcilingCheckpoint = true;
      } else control = { ...binding, ...response };
    } else if (job.progress === null)
      control = { ...binding, operation: "start", workflow, runtime };
    if (control.operation === "start" && (job.requiredProtocol ?? 2) < WORKFLOW_PROTOCOL) {
      const reconciled = yield* dispatch({ ...binding, operation: "status" });
      const known = reconciled.workflowResult;
      if (known?.outcome === "cancelled" && known.protocol >= (job.requiredProtocol ?? 2))
        return (yield* update(
          row!,
          {
            ...job,
            status: "cancelled",
            detail: known.detail ?? "Cancelled before acceptance.",
            updatedAt: now,
          },
          null,
          false,
        )).record;
      if (known?.progress && known.protocol >= (job.requiredProtocol ?? 2)) {
        return (yield* update(
          row!,
          {
            ...job,
            progress: known.progress,
            status: known.progress.status,
            detail: known.detail ?? known.progress.detail,
            updatedAt: now,
          },
          row!.pendingControl,
          false,
        )).record;
      }
      if (!known || known.protocol < WORKFLOW_PROTOCOL)
        return yield* new WorkflowInvalidError({
          message: "Update this environment to reconcile the pinned workflow offer.",
        });
    }
    const manualControl =
      control.operation === "pause" || control.operation === "resume" ? control : null;
    const manual = manualControl !== null;
    // Status reconciles and may start an unreserved step. Use the already-confirmed job
    // capability so Pause reaches the executor before any advancing probe.
    if (manual && !job.progress?.manualPauseSupported)
      return yield* new WorkflowInvalidError({
        message: "This job has no confirmed manual Pause/Resume capability.",
      });
    if (manual && (job.requiredProtocol ?? 2) < 6) {
      row = yield* update(row!, { ...job, requiredProtocol: 6 }, row!.pendingControl, false);
      job = row.record;
    }
    let knownRetryOutcome: WorkflowControlResult | undefined;
    if (
      control.operation === "approve" ||
      control.operation === "input" ||
      control.operation === "request_changes" ||
      control.operation === "retry_action"
    ) {
      const capability = yield* dispatch({ ...binding, operation: "status" });
      if (
        control.operation === "request_changes" &&
        control.organizationSkills?.length &&
        !capability.workflowResult?.organizationSkillPrompts
      ) {
        if (!capability.workflowResult || row!.pendingControl?.checkpointDispatch)
          return yield* new WorkflowInvalidError({
            message:
              "Could not confirm this environment supports the selected organization skills.",
          });
        return (yield* update(
          row!,
          {
            ...job,
            detail: "Update this environment before requesting changes with an organization skill.",
            updatedAt: now,
          },
          null,
          false,
        )).record;
      }
      if (
        !capability.workflowResult ||
        capability.workflowResult.protocol < (job.requiredProtocol ?? 4)
      )
        return yield* new WorkflowInvalidError({
          message: "Update this environment before responding to this workflow.",
        });
      if (
        vm &&
        control.operation === "retry_action" &&
        !supportsVmPublishing(capability.workflowResult)
      ) {
        if (!capability.workflowResult.progress)
          return yield* new WorkflowInvalidError({ message: publishingRunnerUpdate });
        knownRetryOutcome = capability.workflowResult;
        // An older runner can still confirm a publication that was already sent.
        reconcilingCheckpoint = !!row!.pendingControl?.checkpointDispatch;
      }
      if (vm && row!.pendingControl) {
        const current = yield* store.getJob(jobId);
        if (!current || current.revision !== row!.revision || current.leaseUntil !== leaseUntil)
          return current?.record ?? job;
        if (!(yield* canDeliverControl(row!, row!.pendingControl.userId, memberCanDeliver)))
          return row!.pendingControl.checkpointDispatch
            ? job
            : (yield* withdrawControl(row!, control.operation)).record;
      }
      if (vm && row!.pendingControl?.responseId && isWorkflowCheckpointResponse(control)) {
        const progress = job.progress;
        const reported = capability.workflowResult.progress;
        const status = control.operation === "input" ? "awaiting_input" : "awaiting_review";
        if (
          capability.workflowResult.outcome === "accepted" &&
          row!.status === status &&
          progress?.status === status &&
          reported?.status === status &&
          progress.revision === control.expectedRevision &&
          reported.revision === progress.revision &&
          reported.generation === progress.generation &&
          progress.checkpoint?.checkpointId === control.checkpointId &&
          reported.checkpoint?.checkpointId === control.checkpointId
        ) {
          // The outbox may change independently of the executor's progress revision.
          if (!sameResultSaving(progress.resultSaving, reported.resultSaving)) {
            row = yield* update(row!, {
              ...job,
              progress: { ...progress, resultSaving: reported.resultSaving },
              updatedAt: now,
            });
            job = row.record;
          }
          if (reported.resultSaving) return job;
        }
      }
      if (
        vm &&
        !knownRetryOutcome &&
        Option.isSome(db) &&
        row!.pendingControl?.responseId &&
        (isWorkflowCheckpointResponse(control) || control.operation === "retry_action")
      ) {
        const sql = db.value.$client;
        const binding = vm.binding;
        const expectedRevision = row!.revision;
        const claimed = yield* sql.withTransaction(
          Effect.gen(function* () {
            const current = yield* lockWorkflowVmCheckpoint(sql, jobId);
            if (current?.revision !== expectedRevision || current.leaseUntil !== leaseUntil)
              return null;
            const pending =
              control.operation === "retry_action"
                ? yield* authorizeWorkflowVmPublishingRetry(sql, current)
                : yield* authorizeWorkflowVmCheckpoint(sql, current);
            if (!pending) return null;
            const active = yield* readWorkflowVmBinding(sql, binding, "active", true).pipe(
              Effect.catchTag("RelayTenancyNotFoundError", () => Effect.succeed(null)),
            );
            if (
              !active ||
              active.binding.operationId !== binding.operationId ||
              active.binding.allocationId !== binding.allocationId
            )
              return null;
            const checkpointDispatch = {
              allocationId: binding.allocationId,
              operationId: binding.operationId,
              environmentId: binding.environmentId,
              generation: binding.generation,
            };
            const previous = pending.checkpointDispatch;
            if (previous && !sameWorkflowVmDispatch(previous, binding)) return null;
            // The job revision CAS makes this the durable send winner over Cancel.
            return yield* update(current, current.record, {
              ...current.pendingControl!,
              checkpointDispatch,
            });
          }),
        );
        if (!claimed) return (yield* store.getJob(jobId))?.record ?? job;
        row = claimed;
        job = claimed.record;
      }
    }
    const mayRetireOffer = !vm && job.startAttempted === false;
    const firstVmStart = vm !== null && automaticVm && job.startAttempted === false;
    const vmPublishing =
      vm !== null && workflow.definition.steps.some((step) => step.kind === "action");
    const usesOrganizationSkills = workflowUsesOrganizationSkills(workflow.definition);
    const usesConversationSteps = workflowUsesConversationSteps(workflow.definition);
    let knownStart: WorkflowControlResult | undefined;
    if (
      (origin.kind === "automation" ||
        origin.kind === "board" ||
        vmPublishing ||
        usesOrganizationSkills ||
        usesConversationSteps) &&
      control.operation === "start"
    ) {
      const { workflowResult: capability } = yield* dispatch({ ...binding, operation: "status" });
      const missingCapability =
        origin.kind === "board" &&
        (capability?.protocol ?? 0) < (job.requiredProtocol ?? WORKFLOW_PROTOCOL)
          ? boardRunnerUpdate
          : usesOrganizationSkills && !capability?.organizationSkillPrompts
            ? "Update this environment before running workflows with organization skills."
            : usesConversationSteps && !capability?.conversationSteps
              ? "Update this environment before running workflows with Conversation steps."
              : null;
      if (missingCapability) {
        const detail = missingCapability;
        if (
          capability?.outcome === "missing" &&
          !capability.progress &&
          job.startAttempted === false
        ) {
          if (vm) return yield* rejectVmStart(detail);
          return (yield* update(row!, {
            ...job,
            detail,
            queueReason: { code: "environment_update", retryAt: null },
            updatedAt: now,
          })).record;
        }
        return yield* new WorkflowInvalidError({ message: detail });
      }
      const publishingError =
        vmPublishing && capability && !supportsVmPublishing(capability)
          ? publishingRunnerUpdate
          : workflow.definition.steps.some(
                (step) => step.kind === "action" && !capability?.actions?.includes(step.action),
              )
            ? "This environment does not support the workflow's publishing steps."
            : null;
      if (
        vmPublishing &&
        job.startAttempted === false &&
        capability?.outcome === "missing" &&
        capability.progress === null &&
        publishingError
      )
        return yield* rejectVmStart(publishingError);
      if (!capability || capability.protocol < (job.requiredProtocol ?? 8)) {
        // A confirmed missing result relinquishes an unaccepted offer; unknown delivery stays pinned.
        if (mayRetireOffer && capability?.outcome === "missing" && capability.progress === null)
          return (yield* update(
            { ...row!, repositoryCanonicalKey: null },
            {
              ...clearUnacceptedOffer(job),
              queueReason: { code: "environment_update", retryAt: null },
              requiredProtocol: WORKFLOW_PROTOCOL,
              detail: "Update this environment before running automatic workflows.",
              updatedAt: now,
            },
            row!.pendingControl,
            false,
          )).record;
        return yield* new WorkflowInvalidError({
          message: vmPublishing
            ? publishingRunnerUpdate
            : "Update this environment to reconcile this automatic workflow.",
        });
      }
      if (vm && !firstVmStart && (capability.progress || capability.outcome === "cancelled"))
        knownStart = capability;
      if (automaticVm && !firstVmStart && !vmExecutionEnabled && !knownStart) return job;
      if (!knownStart && publishingError)
        return yield* new WorkflowInvalidError({ message: publishingError });
      // Persist before sending: a crash or timeout leaves every later delivery frozen.
      if (origin.kind === "automation" && (mayRetireOffer || firstVmStart)) {
        const automatic = yield* Effect.serviceOption(AutomaticOffers);
        if (automatic._tag === "None")
          return yield* new WorkflowQueued({ code: "source_unavailable", retryAt: null });
        row = firstVmStart
          ? yield* automatic.value.beginVmStart(row!, leaseUntil, vm!.binding, vmExecutionEnabled)
          : yield* automatic.value.beginStart(row!, leaseUntil, now);
        job = row.record;
      }
    }
    if (control.operation === "start" && origin.kind !== "automation" && !knownStart) {
      row = yield* update(row!, { ...job, startAttempted: true }, row!.pendingControl, false);
      job = row.record;
    }
    const outcome = knownStart ?? knownRetryOutcome ?? (yield* dispatch(control)).workflowResult;
    if (!outcome)
      return yield* new WorkflowInvalidError({
        message: "This environment did not answer with the workflow protocol.",
      });
    if (outcome.protocol < (job.requiredProtocol ?? 2))
      return yield* new WorkflowInvalidError({
        message:
          "Update this environment to confirm workflow cleanup. This job remains owned by its environment.",
      });
    if (outcome.progress) {
      // Monotonic executor revisions and terminal fences reject stale reports.
      if ((job.progress?.revision ?? -1) > outcome.progress.revision) return job;
      const receipt = outcome.progress.lastManualControl;
      const manualAcknowledged =
        manualControl && receipt && sameManualControl(receipt, manualControl);
      const keepPending =
        outcome.outcome === "busy" ||
        (manual && !manualAcknowledged && outcome.outcome !== "conflict") ||
        (reconcilingCheckpoint &&
          outcome.progress.revision === job.progress?.revision &&
          outcome.progress.checkpoint?.checkpointId === job.progress?.checkpoint?.checkpointId);
      let progress = outcome.progress;
      let detail = outcome.detail ?? progress.detail;
      if (
        vm &&
        !supportsVmPublishing(outcome) &&
        progress.status === "paused" &&
        progress.actions?.some(
          (action) =>
            action.stepId === progress.stepId &&
            action.generation === progress.generation &&
            action.state !== "completed",
        )
      )
        detail = publishingRunnerUpdate;
      let publicationOutcome = job.publicationOutcome;
      const activeStep = job.workflow?.definition.steps.find(
        (step) => step.id === job.progress?.stepId,
      );
      if (vm && Option.isSome(db) && progress.status === "cancelled") {
        const sql = db.value.$client;
        const actionId =
          activeStep?.kind === "action"
            ? `workflow:${jobId}:action:${activeStep.id}:${job.progress?.generation ?? 0}`
            : undefined;
        const [running] = yield* sql`SELECT 1 FROM relay_workflow_vm_publish_commands
          WHERE job_id=${jobId} AND stopped_at IS NULL`.pipe(
          Effect.mapError((cause) => new WorkflowPersistenceError({ cause })),
        );
        if (running) return job;
        const publication = yield* readWorkflowVmPublishing(sql, jobId, actionId).pipe(
          Effect.mapError((cause) => new WorkflowPersistenceError({ cause })),
        );
        if (publication) {
          const commands = actionId
            ? yield* readWorkflowVmPublishCommands(sql, jobId, actionId).pipe(
                Effect.mapError((cause) => new WorkflowPersistenceError({ cause })),
              )
            : [];
          const possiblyDelivered = commands.some((command) => !command.rejected);
          const observed =
            knownWorkflowVmPublishingCancellation(publication) ??
            (possiblyDelivered ? yield* observePublication(publication) : null);
          if (observed && !publication.outcome && publication.operation === "push")
            yield* sql`UPDATE relay_workflow_vm_publications SET record=record || ${sql.json({ outcome: observed })}
              WHERE job_id=${jobId} AND action_id=${publication.actionId} AND record->'outcome'='null'::jsonb`.pipe(
              Effect.mapError((cause) => new WorkflowPersistenceError({ cause })),
            );
          detail =
            workflowPublishingCancellationDetail(
              publication.operation,
              observed,
              possiblyDelivered,
            ) ?? detail;
          publicationOutcome = yield* workflowPublishingCancellationOutcome(
            sql,
            jobId,
            publication,
            observed,
            possiblyDelivered,
          ).pipe(Effect.mapError((cause) => new WorkflowPersistenceError({ cause })));
          progress = {
            ...progress,
            detail,
            pullRequestUrl: observed?.pullRequestUrl ?? progress.pullRequestUrl ?? null,
          };
        }
      }
      const next: RepositoryWorkflowJob = {
        ...job,
        progress,
        ...(vm ? { queueReason: null } : {}),
        pendingManualControl: keepPending ? job.pendingManualControl : null,
        status: progress.status,
        detail,
        ...(publicationOutcome ? { publicationOutcome } : {}),
        updatedAt: now,
      };
      row = yield* update(row!, next, keepPending ? row!.pendingControl : null, false);
      if (
        vm &&
        Option.isSome(db) &&
        isTerminalWorkflowJob(row.record.status) &&
        row.record.progress?.executionReleased
      )
        yield* releaseWorkflowPublishingRecovery(db.value.$client, row.jobId).pipe(
          Effect.mapError((cause) => new WorkflowPersistenceError({ cause })),
        );
      return row.record;
    }
    if (vm && control.operation === "start" && outcome.outcome === "invalid_configuration")
      return yield* rejectVmStart(
        outcome.detail?.trim() || "The workflow configuration is invalid.",
      );
    if (outcome.protocol >= 2 && outcome.outcome === "cancelled") {
      if (vm && Option.isSome(preparation)) {
        row = yield* update(row!, {
          ...job,
          status: "cancelling",
          startAttempted: false,
          vmCancellationConfirmed: true,
          queueReason: null,
          detail: "Workflow never started. Cleaning up the VM.",
          updatedAt: now,
        });
        return yield* preparation.value.advance(row, leaseUntil);
      }
      row = yield* update(
        row!,
        { ...job, status: "cancelled", detail: "Cancelled before acceptance.", updatedAt: now },
        null,
        false,
      );
      return row.record;
    }
    if (control.operation === "cancel" && outcome.outcome === "missing") {
      row = yield* update(
        row!,
        {
          ...job,
          status: "cancelling",
          detail:
            "Cancellation is not confirmed. Update the environment to finish cancelling this job.",
          updatedAt: now,
        },
        row!.pendingControl,
        false,
      );
      return row.record;
    }
    if (
      control.operation === "start" &&
      firstVmStart &&
      ["busy", "unavailable", "missing"].includes(outcome.outcome)
    ) {
      const code = outcome.outcome === "busy" ? "environment_busy" : "target_invalid";
      return (yield* update(row!, {
        ...job,
        startAttempted: false,
        issueSnapshot: undefined,
        offerAuthority: undefined,
        instruction: job.event ? `${job.event.identifier}: ${job.event.title}` : job.instruction,
        queueReason: { code, retryAt: Date.parse(now) + 30_000 },
        detail: outcome.detail ?? queueReasonText[code],
        updatedAt: now,
      })).record;
    }
    if (control.operation === "start" && origin.kind === "board" && outcome.outcome === "busy")
      return (yield* update(row!, {
        ...job,
        startAttempted: false,
        queueReason: { code: "environment_busy", retryAt: Date.parse(now) + 10_000 },
        detail: outcome.detail ?? cardConversationBusy,
        updatedAt: now,
      })).record;
    if (
      control.operation === "start" &&
      mayRetireOffer &&
      ["busy", "unavailable", "missing"].includes(outcome.outcome)
    ) {
      const automatic = origin.kind === "automation";
      const code =
        outcome.outcome === "busy" ? "environment_busy" : automatic ? "target_invalid" : undefined;
      row = yield* update(
        { ...row!, repositoryCanonicalKey: null },
        {
          ...clearUnacceptedOffer(job),
          queueReason: code
            ? { code, retryAt: automatic ? Date.parse(now) + 30_000 : null }
            : undefined,
          detail: outcome.detail ?? "Waiting for the selected environment.",
          updatedAt: now,
        },
        null,
        false,
      );
      return row.record;
    }
    row = yield* update(
      row!,
      {
        ...job,
        detail:
          outcome.detail ??
          "The accepted job could not be reconciled. Its definition remains pinned.",
        updatedAt: now,
      },
      row!.pendingControl,
      false,
    );
    return row.record;
  });
  return yield* refresh.pipe(
    Effect.catch((error) =>
      Effect.gen(function* () {
        const latest = yield* store.getJob(jobId);
        if (
          !latest ||
          isTerminalWorkflowJob(latest.record.status) ||
          latest.revision !== row!.revision ||
          latest.leaseUntil !== leaseUntil
        )
          return latest?.record ?? null;
        if (
          latest.record.vmAdmission &&
          latest.record.origin?.kind === "automation" &&
          isWorkflowQueued(error)
        ) {
          const timestamp = yield* DateTime.now;
          return (yield* update(latest, {
            ...latest.record,
            queueReason: {
              code: error.code,
              retryAt: error.retryAt ?? timestamp.epochMilliseconds + 30_000,
            },
            detail: queueReasonText[error.code],
            updatedAt: DateTime.formatIso(timestamp),
          })).record;
        }
        if (
          !latest.record.vmAdmission &&
          latest.record.origin?.kind === "automation" &&
          (latest.record.workflow === null ||
            (latest.record.startAttempted === false && isWorkflowQueued(error)))
        ) {
          const reason = isWorkflowQueued(error)
            ? error
            : { code: "source_unavailable" as const, retryAt: null };
          const queueReason = {
            code: reason.code,
            retryAt: reason.retryAt ?? (yield* DateTime.now).epochMilliseconds + 30_000,
          };
          return (yield* update(
            { ...latest, repositoryCanonicalKey: null },
            {
              ...clearUnacceptedOffer(latest.record),
              queueReason,
              detail: queueReasonText[reason.code],
              updatedAt: DateTime.formatIso(yield* DateTime.now),
            },
            latest.pendingControl,
            false,
          )).record;
        }
        const detail = isWorkflowInvalidError(error)
          ? error.message
          : latest.record.vmAdmission
            ? "Could not reach the workflow VM or confirm its response. Launchpad will retry automatically."
            : "Waiting for the selected environment to reconnect or acknowledge the job.";
        return (yield* update(
          latest,
          {
            ...latest.record,
            ...(latest.submitterUserId !== null &&
            !latest.record.vmAdmission &&
            latest.record.workflow === null
              ? { queueReason: undefined }
              : {}),
            detail,
            updatedAt: DateTime.formatIso(yield* DateTime.now),
          },
          latest.pendingControl,
          false,
        )).record;
      }),
    ),
    Effect.ensuring(store.release(jobId, leaseUntil).pipe(Effect.ignoreCause({ log: true }))),
  );
});

// Shared by HTTP wakes and periodic recovery in this isolate; overlapping wakes are best effort.
const drainGate = Semaphore.makeUnsafe(1);
export const deliverPendingWorkflowJobs = Effect.fn("WorkflowDispatcher.deliverPending")(function* (
  scope: WorkflowDispatchScope = {},
) {
  yield* drainGate
    .withPermitsIfAvailable(1)(
      Effect.gen(function* () {
        const rows = yield* (yield* Workflows).pendingJobs(scope);
        yield* Effect.forEach(
          rows,
          (row) => refreshWorkflowJob(row.jobId).pipe(Effect.ignoreCause({ log: true })),
          { concurrency: 4, discard: true },
        );
      }),
    )
    .pipe(Effect.asVoid);
});

import { ThreadId } from "@t3tools/contracts";
import { RelayThreadVmInitialThread, RelayThreadVmSetupErrorCode } from "@t3tools/contracts/relay";
import {
  isTerminalWorkflowJob,
  type RepositoryWorkflow,
  type WorkflowQueueReason,
} from "@t3tools/contracts/workflows";
import {
  LAUNCHPAD_JOB_BRANCH_PREFIX,
  cardBranchName,
  jobBranchName,
} from "@t3tools/shared/workflowStorage";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { RelaySecretBox } from "../auth/SecretBox.ts";
import { advanceCardVmJob, cardIsOpen } from "../boards/CardVm.ts";
import { readCardRebuildSource } from "../boards/CardVmRebuild.ts";
import { cardVmEstablished, resetUnusedCardPlacement, saveCardVm } from "../boards/CardVmRecord.ts";
import { cardThreadId } from "../boards/CardVmSql.ts";
import { RelayConfiguration } from "../Config.ts";
import { RelayDb } from "../db.ts";
import { GithubApp } from "../tenancy/GithubApp.ts";
import { makeThreadPlacementStore } from "../threads/ThreadPlacementStore.ts";
import { makeThreadVmCapacityStore } from "../threads/ThreadVmCapacityStore.ts";
import { ThreadVmRuntimeConfiguration } from "../threads/ThreadVmRuntimeConfiguration.ts";
import { queueReasonText } from "../workflowSources/IssueContext.ts";
import {
  lockOriginalAuthority,
  blocked,
  isWorkflowSourceBlocker,
} from "../workflowEvents/OriginalAuthority.ts";
import {
  withFrozenWorkflowRunConfiguration,
  WorkflowRunConfigurationError,
} from "./WorkflowRunConfiguration.ts";
import { Workflows, WorkflowPersistenceError, type WorkflowJobRecord } from "./Workflows.ts";
import { readVmRunDefinition } from "./WorkflowVmDefinition.ts";
import { recheckWorkflowVmGitHub, resolveWorkflowVmGitHub } from "./WorkflowVmGithub.ts";

const unavailable = () => new WorkflowRunConfigurationError({ reason: "unavailable" });
const encodeInitialThread = Schema.encodeEffect(Schema.fromJsonString(RelayThreadVmInitialThread));
const isSetupErrorCode = Schema.is(RelayThreadVmSetupErrorCode);
const setupFailures: Record<RelayThreadVmSetupErrorCode, string> = {
  repository_unavailable: "Repository checkout failed.",
  unsupported_git_dependencies:
    "The repository uses Git submodules or Git LFS, which workflow VMs cannot check out.",
  workspace_not_empty: "The workflow VM's workspace was not empty before checkout.",
  identity_changed: "The workflow VM changed identity during setup.",
  setup_failed: "Preparing the repository workspace failed.",
  baseline_import_failed: "Setting up the workflow's starting thread in the VM failed.",
  baseline_unconfirmed: "Setting up the workflow's starting thread could not be confirmed.",
  setup_unconfirmed: "Repository checkout could not be confirmed.",
  provider_credentials_missing: "The workflow VM is missing its agent credentials.",
  provider_version_mismatch: "The workflow VM's agent version does not match this relay.",
  unsupported_provider: "The workflow VM does not support the selected agent.",
};
const setupFailure = (code: string | null | undefined) =>
  isSetupErrorCode(code) ? setupFailures[code] : "Workflow VM setup failed.";

export const advanceWorkflowVmPreparation = Effect.fn("workflowVm.advancePreparation")(
  function* (row: WorkflowJobRecord, expectedLease: string) {
    const job = row.record;
    const admission = job.vmAdmission;
    const { settings } = yield* ThreadVmRuntimeConfiguration;
    if (!admission || isTerminalWorkflowJob(job.status)) return job;

    const sql = (yield* RelayDb).$client;
    const store = yield* Workflows;
    const capacity = makeThreadVmCapacityStore(sql);
    const [preparation] =
      job.runtime?.kind === "vm"
        ? yield* sql<{
            capacityState: string;
            allocationState: string;
            nativePauseConfirmed: boolean;
            setupPhase: string | null;
            blocker: string | null;
          }>`SELECT c.state AS "capacityState",a.state AS "allocationState",
          a.native_paused_generation IS NOT DISTINCT FROM p.generation AS "nativePauseConfirmed",s.phase AS "setupPhase",
          COALESCE(s.error_code,p.error_code) AS blocker
        FROM relay_thread_vm_capacity c
        JOIN relay_thread_vm_provisions p ON p.operation_id=c.operation_id AND p.allocation_id=c.allocation_id
        JOIN relay_thread_vm_allocations a ON a.allocation_id=p.allocation_id
        JOIN relay_thread_placements t ON t.thread_id=a.thread_id AND t.organization_id=a.organization_id
          AND t.repository_id=${row.repositoryId} AND t.workflow_job_id=${job.jobId}
          AND t.audience='repository' AND t.generation=p.generation
        LEFT JOIN relay_thread_vm_setups s ON s.allocation_id=a.allocation_id
        WHERE c.operation_id=${job.jobId} AND a.thread_id=${job.runtime.threadId}
          AND a.allocation_id=${job.jobId} AND a.organization_id=${row.organizationId}
          AND a.resource_kind='organization_workflow'`
        : [];
    const cardId = job.origin?.kind === "board" ? job.origin.cardId : undefined;
    if (
      cardId !== undefined &&
      !preparation &&
      (job.runtime?.kind === "vm" || (yield* cardVmEstablished(sql, cardId, job.jobId)))
    ) {
      const advanced = yield* advanceCardVmJob(row, expectedLease, cardId);
      if (advanced !== "rebuild") return advanced;
    }
    const runtimeThreadId =
      job.runtime?.kind === "vm" ? job.runtime.threadId : `workflow:${job.jobId}`;
    // Setup failure and its deleting fence commit together. Later cancels cannot change that outcome.
    const checkoutFailed = job.startAttempted === false && preparation?.setupPhase === "failed";
    const createRejected =
      preparation?.blocker === "create_rejected" ||
      preparation?.blocker === "create_memory_unavailable";
    const createRejectedAfterCancel = preparation?.blocker === "create_rejected_after_cancel";
    const operation = row.pendingControl?.response.operation;
    const acknowledgedCancellation =
      job.vmCancellationConfirmed === true || job.progress?.status === "cancelling";
    const pausedCancellation =
      preparation?.allocationState === "paused" &&
      preparation.capacityState === "released" &&
      preparation.nativePauseConfirmed &&
      (acknowledgedCancellation || operation === "cancel" || operation === "retry_cancellation");
    const cancelPaused =
      pausedCancellation && !(cardId !== undefined && (yield* cardIsOpen(sql, cardId)));
    if (
      job.status === "cancelling" &&
      job.runtime?.kind === "vm" &&
      !checkoutFailed &&
      !createRejected &&
      !createRejectedAfterCancel &&
      ((job.startAttempted === false &&
        (operation === "cancel" || job.vmCancellationConfirmed === true)) ||
        cancelPaused)
    ) {
      return yield* sql.withTransaction(
        Effect.gen(function* () {
          const authorized =
            (cancelPaused && acknowledgedCancellation) ||
            job.vmCancellationConfirmed === true ||
            (yield* store.canSettleVmCancellation(row));
          const [current] = yield* sql`SELECT job_id FROM relay_workflow_jobs
          WHERE job_id=${job.jobId} AND revision=${row.revision} AND lease_until=${expectedLease}
            AND lease_until::timestamptz>clock_timestamp() FOR NO KEY UPDATE`;
          if (!current) return (yield* store.getJob(job.jobId))?.record ?? job;
          if (!authorized)
            return (yield* store.updateJob(
              row,
              {
                ...job,
                status: cancelPaused ? (job.progress?.status ?? "preparing") : "preparing",
                detail:
                  "Cancellation was withdrawn because the requester no longer has permission.",
                updatedAt: DateTime.formatIso(yield* DateTime.now),
              },
              null,
              false,
              expectedLease,
            )).record;
          const [placement] = yield* sql`SELECT thread_id FROM relay_thread_placements
          WHERE workflow_job_id=${job.jobId} AND generation=1 AND thread_id=${runtimeThreadId} FOR NO KEY UPDATE`;
          if (!placement) return job;
          const [allocation] = yield* sql<{
            state: string;
            computeRef: string | null;
            nativePausedGeneration: number | null;
          }>`
          SELECT state,compute_ref AS "computeRef",native_paused_generation AS "nativePausedGeneration"
          FROM relay_thread_vm_allocations
          WHERE allocation_id=${job.jobId} AND thread_id=${runtimeThreadId}
            AND resource_kind='organization_workflow' FOR UPDATE`;
          const [provision] = yield* sql<{
            phase: string;
          }>`SELECT phase FROM relay_thread_vm_provisions
          WHERE allocation_id=${job.jobId} AND operation_id=${job.jobId} AND generation=1 FOR UPDATE`;
          if (!allocation || !provision) return job;
          if (cancelPaused) {
            if (
              allocation.state !== "paused" ||
              allocation.nativePausedGeneration !== 1 ||
              !allocation.computeRef ||
              provision.phase !== "created"
            )
              return job;
            const [released] = yield* sql`SELECT operation_id FROM relay_thread_vm_capacity
              WHERE operation_id=${job.jobId} AND allocation_id=${job.jobId}
                AND compute_ref=${allocation.computeRef} AND state='released' FOR SHARE`;
            if (!released) return job;
          }
          if (
            allocation.state !== "deleted" &&
            provision.phase === "pending" &&
            allocation.computeRef === null
          ) {
            yield* capacity.cancelUnstarted(job.jobId);
            yield* sql`UPDATE relay_thread_vm_provisions SET phase='cancelled',claim_id=NULL,claim_until=NULL
            WHERE allocation_id=${job.jobId}`;
            yield* sql`UPDATE relay_thread_vm_allocations SET state='deleted',deleted_at=clock_timestamp()
            WHERE allocation_id=${job.jobId}`;
          } else if (allocation.state !== "deleted") {
            yield* sql`UPDATE relay_thread_vm_allocations SET state='deleting' WHERE allocation_id=${job.jobId}`;
            if (job.vmCancellationConfirmed === true) return job;
            return (yield* store.updateJob(
              row,
              {
                ...job,
                vmCancellationConfirmed: true,
                ...(cancelPaused ? { queueReason: null } : {}),
                detail: cancelPaused
                  ? "Deleting the paused workflow VM to finish cancellation."
                  : "Cleaning up the workflow VM before execution.",
                updatedAt: DateTime.formatIso(yield* DateTime.now),
              },
              row.pendingControl,
              false,
              expectedLease,
            )).record;
          }
          const status = job.vmStartRejection ? "failed" : "cancelled";
          return (yield* store.updateJob(
            row,
            {
              ...job,
              status,
              queueReason: null,
              detail: job.vmStartRejection ?? "Cancelled before workflow execution.",
              updatedAt: DateTime.formatIso(yield* DateTime.now),
            },
            null,
            false,
            expectedLease,
          )).record;
        }),
      );
    }
    // Confirmed deletion settles an interrupted run even if the guest can no longer respond.
    if (preparation?.allocationState === "deleted" && preparation.capacityState === "released") {
      return yield* sql.withTransaction(
        Effect.gen(function* () {
          const cancelled =
            !job.vmStartRejection &&
            !checkoutFailed &&
            !createRejected &&
            job.status === "cancelling" &&
            (acknowledgedCancellation ||
              ((operation === "cancel" || operation === "retry_cancellation") &&
                (yield* store.canSettleVmCancellation(row))));
          const status = cancelled ? "cancelled" : "failed";
          const detail =
            job.vmStartRejection ??
            (checkoutFailed
              ? `${setupFailure(preparation.blocker)} Start a new run to try again.`
              : cancelled
                ? createRejectedAfterCancel
                  ? "Cancelled before the workflow VM was created."
                  : "Cancelled after the workflow VM stopped."
                : createRejected || createRejectedAfterCancel
                  ? "VM creation was rejected. Check the compute host configuration and start a new run."
                  : preparation.blocker === "workflow_template_stale"
                    ? "The saved workflow VM build is no longer selected. Start a new run."
                    : job.startAttempted === false
                      ? "The workflow VM stopped before execution began. Start a new run to try again."
                      : "The workflow VM was lost and its result could not be confirmed. Start a new run to try again.");
          return (yield* store.updateJob(
            row,
            {
              ...job,
              status,
              detail,
              queueReason: null,
              pendingManualControl: null,
              progress: job.progress && {
                ...job.progress,
                status,
                underlyingStatus: status,
                detail,
                manualPause: null,
                approvalPending: false,
                retryableApproval: false,
                retryableCancellation: false,
                retryablePreparation: false,
              },
              updatedAt: DateTime.formatIso(yield* DateTime.now),
            },
            null,
            false,
            expectedLease,
          )).record;
        }),
      );
    }
    if (preparation?.allocationState === "paused" && !checkoutFailed) {
      const detail =
        "The workflow VM is paused. This run is waiting for the VM to come back online.";
      if (
        job.detail === detail &&
        job.queueReason?.code === "environment_offline" &&
        job.queueReason.retryAt === null
      )
        return job;
      return (yield* store.updateJob(
        row,
        {
          ...job,
          detail,
          queueReason: { code: "environment_offline", retryAt: null },
          updatedAt: DateTime.formatIso(yield* DateTime.now),
        },
        row.pendingControl,
        false,
        expectedLease,
      )).record;
    }
    if (job.status === "preparing" || checkoutFailed) {
      if (!preparation) return job;
      const status = "preparing";
      let detail = "Preparing the workflow VM.";
      let code: WorkflowQueueReason["code"] | null = null;
      const awaitingAutomaticStart =
        job.origin?.kind === "automation" && job.startAttempted === false;
      const codex =
        awaitingAutomaticStart && !checkoutFailed
          ? yield* store.getWorkflowVmCodexConnection(row.organizationId)
          : null;
      if (checkoutFailed) {
        detail = `${setupFailure(preparation.blocker)} Cleaning up the workflow VM.`;
      } else if (
        preparation.capacityState === "waiting" &&
        isWorkflowSourceBlocker(preparation.blocker)
      ) {
        code = preparation.blocker;
        detail = queueReasonText[code];
      } else if (awaitingAutomaticStart && settings?.workflowExecutionEnabled !== true) {
        code = "vm_execution_disabled";
        detail = queueReasonText[code];
      } else if (
        awaitingAutomaticStart &&
        codex &&
        codex.connectionId !== admission.codexConnectionId
      ) {
        code = "vm_codex_replaced";
        detail = queueReasonText[code];
      } else if (awaitingAutomaticStart && codex?.status !== "connected") {
        code = "vm_waiting_codex";
        detail = queueReasonText[code];
      } else if (
        awaitingAutomaticStart &&
        !checkoutFailed &&
        admission.claude &&
        !(yield* store.getClaudeVmGatewayReady(row.organizationId))
      ) {
        code = "vm_waiting_claude";
        detail = queueReasonText[code];
      } else if (preparation.capacityState === "waiting") {
        if (preparation.blocker === "workflow_codex_unavailable") {
          code = "vm_waiting_codex";
          detail = queueReasonText[code];
        } else if (preparation.blocker === "workflow_claude_unavailable") {
          code = "vm_waiting_claude";
          detail = queueReasonText[code];
        } else if (preparation.blocker === "workflow_template_unverified") {
          code = "target_invalid";
          detail = "The saved workflow VM build could not be verified. Waiting to retry.";
        } else if (preparation.blocker === "workflow_disabled" && !awaitingAutomaticStart) {
          code = "target_invalid";
          detail = "Workflow VM starts are disabled. This preparation will wait.";
        } else {
          code = "vm_waiting_capacity";
          detail = queueReasonText[code];
        }
      } else if (preparation.blocker === "enrollment_build_mismatch") {
        code = "target_invalid";
        detail =
          "This VM booted an unverified build. Cancel the run and check the selected runner.";
      } else if (preparation.blocker === "setup_access_denied") {
        code = "target_invalid";
        detail =
          "The VM could not access the repository. Check the GitHub App's repository access.";
      } else if (preparation.blocker === "startup_access_denied") {
        code = "target_invalid";
        detail =
          "The workflow VM no longer has access to its repository. Check the repository settings.";
      } else if (preparation.blocker === "setup_unconfirmed") {
        detail = "Repository checkout could not be confirmed. Retrying VM setup.";
      } else if (preparation.blocker === "startup_unconfirmed") {
        detail = "The workflow VM server has not confirmed startup. Retrying.";
      }
      if (
        job.status === status &&
        job.detail === detail &&
        (job.queueReason?.code ?? null) === code
      )
        return job;
      return (yield* store.updateJob(
        row,
        {
          ...job,
          status,
          detail,
          queueReason: code ? { code, retryAt: null } : null,
          updatedAt: DateTime.formatIso(yield* DateTime.now),
        },
        null,
        false,
        expectedLease,
      )).record;
    }
    if (!settings || job.status !== "queued") return job;
    const automatic = job.origin?.kind === "automation";
    if (automatic && settings.workflowExecutionEnabled !== true)
      return yield* blocked("vm_execution_disabled");
    const operationId = job.jobId;
    const threadId = ThreadId.make(
      cardId === undefined ? `workflow:${job.jobId}` : cardThreadId(cardId),
    );
    const identity = {
      jobId: job.jobId,
      organizationId: row.organizationId,
      repositoryId: row.repositoryId,
      threadId,
    };

    // Capacity waits need a durable position but no usable placement or guest authority.
    yield* capacity.configure(settings.hostId, settings.maxRunningVms);
    yield* sql.withTransaction(
      Effect.gen(function* () {
        const [current] = yield* sql`SELECT job_id FROM relay_workflow_jobs
          WHERE job_id=${job.jobId} AND status='queued' AND pending_control IS NULL
            AND revision=${row.revision} AND lease_until=${expectedLease}
            AND lease_until::timestamptz>clock_timestamp() FOR NO KEY UPDATE`;
        if (!current) return yield* unavailable();
        if (cardId !== undefined) yield* resetUnusedCardPlacement(sql, cardId, job.jobId);
        yield* makeThreadPlacementStore(sql).prepareWorkflow({
          ...identity,
          workflowJobId: job.jobId,
          operationId,
          waiting: true,
        });
        yield* sql`INSERT INTO relay_thread_vm_allocations
          (allocation_id,thread_id,organization_id,resource_kind,template_id,state)
          VALUES (${job.jobId},${threadId},${row.organizationId},'organization_workflow',${settings.compute.templateId},'creating')
          ON CONFLICT DO NOTHING`;
        const [allocation] = yield* sql`SELECT allocation_id FROM relay_thread_vm_allocations
          WHERE allocation_id=${job.jobId} AND thread_id=${threadId} AND organization_id=${row.organizationId}
            AND resource_kind='organization_workflow' AND runtime_protocol='native-v1' AND state='creating'`;
        if (!allocation) return yield* unavailable();
        yield* capacity.request({
          operationId,
          allocationId: job.jobId,
          hostId: settings.hostId,
          kind: "create",
        });
      }),
    );
    if (
      settings.workflowExecutionEnabled !== true ||
      job.queueReason?.code !== "vm_waiting_capacity"
    )
      return job;

    const block = Effect.fnUntraced(function* (detail: string) {
      const timestamp = yield* DateTime.now;
      return (yield* store.updateJob(
        row,
        {
          ...job,
          queueReason: { code: "target_invalid", retryAt: timestamp.epochMilliseconds + 30_000 },
          detail,
          updatedAt: DateTime.formatIso(timestamp),
        },
        null,
        false,
        expectedLease,
      )).record;
    });
    const resolved = yield* readVmRunDefinition(job, automatic, settings.workflowModelCatalog);
    if (resolved.kind === "missing") return job;
    if (resolved.kind === "rejected")
      return (yield* store.rejectQueuedVmStart(
        row,
        resolved.definition.revision,
        resolved.issue,
        expectedLease,
      )).record;
    if (resolved.kind === "blocked") return yield* block(resolved.detail);
    const { definition, workflow, publishing, initialModel, baseBranch } = resolved;
    if (!(yield* capacity.hasWorkflowSlot(settings.hostId, row.organizationId))) return job;
    const app = yield* Effect.serviceOption(GithubApp);
    if (Option.isNone(app)) return yield* block("Configure the organization's GitHub App.");
    const git = yield* resolveWorkflowVmGitHub({
      ...identity,
      baseBranch,
      publishingSteps: definition.definition.steps,
    }).pipe(
      Effect.provideService(GithubApp, app.value),
      Effect.catchTag("WorkflowInvalidError", ({ message }) => block(message)),
    );
    if ("jobId" in git) return git;
    const card = cardId === undefined ? null : yield* readCardRebuildSource(sql, cardId);
    if (card?.kind === "wait")
      return yield* block("Waiting to read the card's latest saved result. Launchpad will retry.");
    if (card?.kind === "unavailable")
      return yield* block(
        "The latest saved result could not be verified. Restore the saved result and retry, or reset the card to start over without it.",
      );
    const rebuild = card?.kind === "rebuild" ? card : null;
    const commitSha = rebuild?.baseCommit ?? git.commitSha;

    const box = yield* RelaySecretBox;
    const linearWorkflow = Option.getOrUndefined(
      yield* Effect.serviceOption(RelayConfiguration),
    )?.linearWorkflow;
    const freezeConfiguration = withFrozenWorkflowRunConfiguration(
      sql,
      box,
      identity,
      Effect.gen(function* () {
        const [current] = yield* sql<{ record: RepositoryWorkflow; revision: number }>`
          SELECT record,revision FROM relay_repository_workflows WHERE workflow_id=${job.workflowId}
            AND repository_id=${row.repositoryId} FOR SHARE`;
        if (current?.revision !== definition.revision) return yield* unavailable();
        const reserved = yield* capacity.admitNext(settings.hostId, {
          workflowEnabled: true,
          workflowOperationId: operationId,
          ...(linearWorkflow ? { linearWorkflow } : {}),
        });
        if (!reserved) return yield* unavailable();
        yield* recheckWorkflowVmGitHub(sql, identity, git);
        const codex = yield* store.getWorkflowVmCodexConnection(row.organizationId, true);
        if (codex?.status !== "connected" || codex.connectionId !== admission.codexConnectionId)
          return yield* unavailable();
        if (admission.claude && !(yield* store.getClaudeVmGatewayReady(row.organizationId, true)))
          return yield* unavailable();
        yield* sql`UPDATE relay_thread_vm_allocations SET template_id=${settings.compute.templateId}
          WHERE allocation_id=${job.jobId}`;
        yield* sql`INSERT INTO relay_thread_vm_provisions
          (allocation_id,operation_id,generation,workflow_snapshot)
          VALUES (${job.jobId},${operationId},1,${sql.json({
            ...git,
            commitSha,
            templateBuildId: settings.templateBuildId,
            ...(publishing ? { workflowPublishing: true } : {}),
            ...(cardId === undefined ? {} : { cardId }),
          })})`;
        const timestamp = DateTime.formatIso(yield* DateTime.now);
        const initialState = yield* encodeInitialThread({
          title: definition.definition.name,
          createdAt: timestamp,
          modelSelection: initialModel,
        });
        yield* sql`INSERT INTO relay_thread_vm_setups (allocation_id,canonical_key,branch,revision,initial_state)
          VALUES (${job.jobId},${git.canonicalKey},
            ${
              cardId === undefined
                ? jobBranchName(job.jobId, publishing ? LAUNCHPAD_JOB_BRANCH_PREFIX : undefined)
                : cardBranchName(cardId)
            },
            ${commitSha},${initialState})`;
        if (cardId !== undefined)
          yield* saveCardVm(sql, {
            cardId,
            baseCommit: commitSha,
            createdAt: timestamp,
            rebuild: rebuild && {
              allocationId: job.jobId,
              resultId: rebuild.resultId,
              patch: rebuild.patch,
            },
          });
        yield* store.updateJob(
          { ...row, repositoryCanonicalKey: git.canonicalKey },
          {
            ...job,
            workflow,
            status: "preparing",
            runtime: { kind: "vm", threadId },
            startAttempted: false,
            queueReason: null,
            detail: "Preparing the workflow VM.",
            updatedAt: timestamp,
          },
          null,
          false,
          expectedLease,
        );
      }),
    );
    const freeze = yield* (
      automatic || cardId !== undefined
        ? sql.withTransaction(lockOriginalAuthority(row).pipe(Effect.andThen(freezeConfiguration)))
        : freezeConfiguration
    ).pipe(Effect.result);
    if (freeze._tag === "Success") return (yield* store.getJob(job.jobId))?.record ?? job;
    if (freeze.failure._tag !== "WorkflowRunConfigurationError") return yield* freeze.failure;
    if (freeze.failure.reason === "not_allowed") return yield* block(freeze.failure.message);
    if (freeze.failure.reason === "storage")
      return yield* new WorkflowPersistenceError({ cause: freeze.failure });
    return (yield* store.getJob(job.jobId))?.record ?? job;
  },
  Effect.catchTag("SqlError", (cause) => new WorkflowPersistenceError({ cause })),
);

export class WorkflowVmPreparation extends Context.Service<
  WorkflowVmPreparation,
  {
    readonly advance: (
      ...args: Parameters<typeof advanceWorkflowVmPreparation>
    ) => Effect.Effect<
      Effect.Success<ReturnType<typeof advanceWorkflowVmPreparation>>,
      Effect.Error<ReturnType<typeof advanceWorkflowVmPreparation>>
    >;
  }
>()("launchpad-relay/jobs/WorkflowVmPreparation") {}

export const workflowVmPreparationLayer = Layer.effect(
  WorkflowVmPreparation,
  Effect.gen(function* () {
    const dependencies = yield* Effect.context<
      Effect.Services<ReturnType<typeof advanceWorkflowVmPreparation>> | GithubApp
    >();
    return WorkflowVmPreparation.of({
      advance: (...args) =>
        advanceWorkflowVmPreparation(...args).pipe(Effect.provide(dependencies)),
    });
  }),
);

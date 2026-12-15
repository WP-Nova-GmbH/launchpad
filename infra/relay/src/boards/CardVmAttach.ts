import type { PgClient } from "@effect/sql-pg/PgClient";
import { ThreadId } from "@t3tools/contracts";
import type { RepositoryWorkflow } from "@t3tools/contracts/workflows";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { RelaySecretBox } from "../auth/SecretBox.ts";
import { RelayDb } from "../db.ts";
import {
  withFrozenWorkflowRunConfiguration,
  WorkflowRunConfigurationError,
} from "../jobs/WorkflowRunConfiguration.ts";
import { readWorkflowVmBinding } from "../jobs/WorkflowVmBinding.ts";
import { lockWorkflowVmCheckpoint } from "../jobs/WorkflowVmCheckpoint.ts";
import { readVmRunDefinition } from "../jobs/WorkflowVmDefinition.ts";
import {
  checkWorkflowVmPublishingAccess,
  recheckWorkflowVmGitHub,
} from "../jobs/WorkflowVmGithub.ts";
import { Workflows, WorkflowPersistenceError, type WorkflowJobRecord } from "../jobs/Workflows.ts";
import { GithubApp } from "../tenancy/GithubApp.ts";
import { ThreadVmRuntimeConfiguration } from "../threads/ThreadVmRuntimeConfiguration.ts";
import { workflowVmExecutionReleased } from "../threads/WorkflowVmFollowUpState.ts";
import { cardThreadId } from "./CardVmSql.ts";

const unavailable = () => new WorkflowRunConfigurationError({ reason: "unavailable" });

type AttachTarget = {
  readonly row: WorkflowJobRecord;
  readonly expectedLease: string;
  readonly cardId: string;
  readonly previousJobId: string;
  readonly workflow: RepositoryWorkflow;
  readonly revision: number;
  readonly vm: Effect.Success<ReturnType<typeof readWorkflowVmBinding>>;
  readonly publishing: boolean;
};

const requireReleasedCardVm = Effect.fnUntraced(function* (
  sql: PgClient,
  target: AttachTarget,
  threadId: string,
) {
  if (!(yield* lockWorkflowVmCheckpoint(sql, target.previousJobId))) return yield* unavailable();
  const [released] = yield* sql`SELECT 1 FROM relay_thread_placements t
    JOIN relay_workflow_jobs j ON j.job_id=t.workflow_job_id
    LEFT JOIN relay_workflow_vm_follow_ups f ON f.job_id=j.job_id
    WHERE t.thread_id=${threadId} AND t.workflow_job_id=${target.previousJobId}
      AND t.operation_id IS NULL AND ${workflowVmExecutionReleased(sql)}
      AND f.operation_id IS NULL AND f.reclaim_operation_id IS NULL`;
  if (!released) return yield* unavailable();
  const current = yield* readWorkflowVmBinding(
    sql,
    {
      jobId: target.previousJobId,
      threadId,
      organizationId: target.row.organizationId,
      repositoryId: target.row.repositoryId,
    },
    "active",
    true,
  ).pipe(Effect.catchTag("RelayTenancyNotFoundError", () => unavailable()));
  if (current.allocationId !== target.vm.allocationId || current.cardId !== target.cardId)
    return yield* unavailable();
  if (target.publishing)
    yield* recheckWorkflowVmGitHub(sql, current.binding, target.vm.snapshot).pipe(
      Effect.catchTag("WorkflowInvalidError", () => unavailable()),
    );
});

const acceptAttach = Effect.fnUntraced(function* (sql: PgClient, target: AttachTarget) {
  const { row, cardId, previousJobId } = target;
  const job = row.record;
  const store = yield* Workflows;
  const threadId = ThreadId.make(cardThreadId(cardId));
  const [current] = yield* sql<{ revision: number }>`SELECT revision FROM relay_repository_workflows
    WHERE workflow_id=${job.workflowId} AND repository_id=${row.repositoryId} FOR SHARE`;
  if (current?.revision !== target.revision) return yield* unavailable();
  const codex = yield* store.getWorkflowVmCodexConnection(row.organizationId, true);
  if (codex?.status !== "connected" || codex.connectionId !== job.vmAdmission?.codexConnectionId)
    return yield* unavailable();
  if (job.vmAdmission.claude && !(yield* store.getClaudeVmGatewayReady(row.organizationId, true)))
    return yield* unavailable();
  yield* requireReleasedCardVm(sql, target, threadId);
  const [moved] = yield* sql`UPDATE relay_thread_placements SET workflow_job_id=${job.jobId}
    WHERE thread_id=${threadId} AND workflow_job_id=${previousJobId} AND operation_id IS NULL
    RETURNING thread_id`;
  const [claimed] = moved
    ? yield* sql`UPDATE relay_board_card_vms
      SET previous_job_id=${previousJobId},attach_job_id=NULL,wake_operation_id=NULL
      WHERE card_id=${cardId} AND (attach_job_id IS NULL OR attach_job_id=${job.jobId})
      RETURNING card_id`
    : [];
  if (!claimed) return yield* unavailable();
  yield* store.updateJob(
    row,
    {
      ...job,
      workflow: target.workflow,
      status: "preparing",
      runtime: { kind: "vm", threadId },
      startAttempted: false,
      queueReason: null,
      detail: "Preparing the workflow VM.",
      updatedAt: DateTime.formatIso(yield* DateTime.now),
    },
    null,
    false,
    target.expectedLease,
  );
});

const blockAttach = Effect.fnUntraced(function* (
  row: WorkflowJobRecord,
  expectedLease: string,
  detail: string,
) {
  const timestamp = yield* DateTime.now;
  return (yield* (yield* Workflows).updateJob(
    row,
    {
      ...row.record,
      queueReason: { code: "target_invalid", retryAt: timestamp.epochMilliseconds + 30_000 },
      detail,
      updatedAt: DateTime.formatIso(timestamp),
    },
    null,
    false,
    expectedLease,
  )).record;
});

export const attachToCardVm = Effect.fnUntraced(function* (
  row: WorkflowJobRecord,
  expectedLease: string,
  cardId: string,
  previousJobId: string,
) {
  const job = row.record;
  const store = yield* Workflows;
  const { settings } = yield* ThreadVmRuntimeConfiguration;
  const resolved = yield* readVmRunDefinition(job, false, settings?.workflowModelCatalog);
  if (resolved.kind === "missing") return job;
  if (resolved.kind === "rejected")
    return (yield* store.rejectQueuedVmStart(
      row,
      resolved.definition.revision,
      resolved.issue,
      expectedLease,
    )).record;
  if (resolved.kind === "blocked") return yield* blockAttach(row, expectedLease, resolved.detail);
  const sql = (yield* RelayDb).$client;
  const identity = {
    jobId: job.jobId,
    organizationId: row.organizationId,
    repositoryId: row.repositoryId,
    threadId: cardThreadId(cardId),
  };
  const vm = yield* readWorkflowVmBinding(sql, { ...identity, jobId: previousJobId }).pipe(
    Effect.catchTag("RelayTenancyNotFoundError", () => Effect.succeed(null)),
  );
  if (!vm || vm.cardId !== cardId) return job;
  if (resolved.publishing) {
    const app = yield* Effect.serviceOption(GithubApp);
    if (Option.isNone(app))
      return yield* blockAttach(row, expectedLease, "Configure the organization's GitHub App.");
    const check = yield* recheckWorkflowVmGitHub(sql, identity, vm.snapshot).pipe(
      Effect.andThen(
        checkWorkflowVmPublishingAccess(vm.snapshot, resolved.workflow.definition.steps),
      ),
      Effect.provideService(GithubApp, app.value),
      Effect.catchTag("WorkflowInvalidError", ({ message }) =>
        blockAttach(row, expectedLease, message),
      ),
    );
    if (check) return check;
  }
  const target = {
    row,
    expectedLease,
    cardId,
    previousJobId,
    workflow: resolved.workflow,
    revision: resolved.definition.revision,
    vm,
    publishing: resolved.publishing,
  };
  const frozen = yield* withFrozenWorkflowRunConfiguration(
    sql,
    yield* RelaySecretBox,
    identity,
    acceptAttach(sql, target),
    vm.binding,
  ).pipe(Effect.result);
  if (frozen._tag === "Success") return (yield* store.getJob(job.jobId))?.record ?? job;
  if (frozen.failure._tag !== "WorkflowRunConfigurationError") return yield* frozen.failure;
  if (
    frozen.failure.reason === "not_allowed" ||
    frozen.failure.reason === "missing_disk_configuration"
  )
    return yield* blockAttach(row, expectedLease, frozen.failure.message);
  if (frozen.failure.reason === "storage")
    return yield* new WorkflowPersistenceError({ cause: frozen.failure });
  return (yield* store.getJob(job.jobId))?.record ?? job;
});

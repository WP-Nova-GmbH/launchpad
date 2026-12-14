import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts";
import { DEFAULT_WORKFLOW_VM_LIMIT } from "@t3tools/contracts/relay";
import {
  WorkflowConflictError,
  type RepositoryWorkflow,
  type WorkflowControlResult,
  type WorkflowControl,
} from "@t3tools/contracts/workflows";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import { EnvironmentConnector } from "../environments/EnvironmentConnector.ts";
import { Organizations } from "../tenancy/Organizations.ts";
import { Repositories } from "../tenancy/Repositories.ts";
import { Workflows, WorkflowPersistenceError, type WorkflowJobRecord } from "./Workflows.ts";
import { refreshWorkflowJob } from "./WorkflowDispatcher.ts";
import { WorkflowVmPreparation } from "./WorkflowVmPreparation.ts";

const NOW = "2026-10-08T12:00:00.000Z";
const workflow: RepositoryWorkflow & {
  definition: RepositoryWorkflow["definition"] & {
    target: Extract<RepositoryWorkflow["definition"]["target"], { kind: "machine" }>;
  };
} = {
  workflowId: "flow-1",
  organizationId: "org-1",
  repositoryId: "repo-1",
  revision: 1,
  archived: false,
  createdAt: NOW,
  updatedAt: NOW,
  definition: {
    name: "Implement",
    target: {
      kind: "machine",
      environmentId: EnvironmentId.make("env-1"),
      projectId: ProjectId.make("project-1"),
    },
    steps: [
      {
        id: "agent",
        kind: "agent",
        title: "Agent",
        instruction: "Implement",
        modelSelection: null,
      },
      { id: "review", kind: "review", title: "Review", role: "maintainer" },
    ],
  },
};
const initial: WorkflowJobRecord = {
  jobId: "job-1",
  repositoryId: "repo-1",
  organizationId: "org-1",
  submitterUserId: "user-1",
  repositoryCanonicalKey: null,
  status: "queued",
  revision: 0,
  leaseUntil: null,
  pendingControl: null,
  createdAt: NOW,
  checkedAt: NOW,
  record: {
    jobId: "job-1",
    repositoryId: "repo-1",
    workflowId: "flow-1",
    runtime: null,
    instruction: "Fix issue",
    status: "queued",
    detail: null,
    workflow: null,
    progress: null,
    createdAt: NOW,
    updatedAt: NOW,
  },
};
const accepted: WorkflowControlResult = {
  protocol: 10,
  outcome: "accepted",
  detail: null,
  progress: {
    revision: 1,
    status: "running",
    threadId: ThreadId.make("workflow:job-1:agent"),
    detail: null,
    checkpoint: null,
    manualPauseSupported: true,
  },
};
const missing: WorkflowControlResult = {
  protocol: 10,
  outcome: "missing",
  detail: null,
  progress: null,
};

const harness = Effect.gen(function* () {
  const row = yield* Ref.make(initial);
  const definition = yield* Ref.make<RepositoryWorkflow>(workflow);
  const codex = yield* Ref.make<{
    connectionId: string;
    status: "connected" | "disconnected" | "reconnect_required";
  } | null>(null);
  const workflowVmLimit = yield* Ref.make<number>(DEFAULT_WORKFLOW_VM_LIMIT);
  const claudeReady = yield* Ref.make(false);
  const repositoryAvailable = yield* Ref.make(true);
  const permissionOutage = yield* Ref.make(false);
  const controls = yield* Ref.make<ReadonlyArray<WorkflowControl>>([]);
  const updateJob: Workflows["Service"]["updateJob"] = (
    previous,
    record,
    pendingControl = previous.pendingControl,
    releaseLease = true,
  ) =>
    Effect.gen(function* () {
      if ((yield* Ref.get(row)).revision !== previous.revision)
        return yield* new WorkflowConflictError({ message: "Job changed" });
      return yield* Ref.updateAndGet(row, (value) => ({
        ...value,
        record,
        status: record.status,
        repositoryCanonicalKey: previous.repositoryCanonicalKey,
        pendingControl,
        revision: value.revision + 1,
        leaseUntil: releaseLease ? null : value.leaseUntil,
      }));
    });
  const layer = Layer.mergeAll(
    Layer.mock(Organizations)({
      getMembershipForUser: ({ userId }) =>
        Effect.succeed({
          organization: { organizationId: "org-1", name: "Org", createdAt: NOW },
          userId,
          role: "member" as const,
          joinedAt: NOW,
        }),
    }),
    Layer.mock(Workflows)({
      get: () => Ref.get(definition),
      getJob: () => Ref.get(row),
      getWorkflowVmCodexConnection: () => Ref.get(codex),
      getWorkflowVmLimit: () => Ref.get(workflowVmLimit),
      getClaudeVmGatewayReady: () => Ref.get(claudeReady),
      claim: () =>
        Ref.modify(row, (value) =>
          value.leaseUntil
            ? [null, value]
            : [
                { ...value, leaseUntil: "lease-1" },
                { ...value, leaseUntil: "lease-1" },
              ],
        ),
      updateJob,
      settleQueuedVmCancellation: (previous, expectedLease) =>
        Effect.gen(function* () {
          if (yield* Ref.get(permissionOutage))
            return yield* new WorkflowPersistenceError({ cause: "Permission store unavailable" });
          return yield* updateJob(
            previous,
            { ...previous.record, status: "cancelled", queueReason: null },
            null,
            false,
            expectedLease,
          );
        }),
      release: (_id, leaseUntil) =>
        Ref.update(row, (value) =>
          value.leaseUntil === leaseUntil ? { ...value, leaseUntil: null } : value,
        ),
    }),
    Layer.mock(Repositories)({
      getAccess: () => Effect.succeed("maintainer" as const),
      getById: () =>
        Ref.get(repositoryAvailable).pipe(
          Effect.map((available) =>
            available
              ? {
                  repositoryId: "repo-1",
                  organizationId: "org-1",
                  name: "Repo",
                  canonicalKeys: ["github.com/acme/repo"],
                  createdAt: NOW,
                }
              : null,
          ),
        ),
    }),
    Layer.mock(EnvironmentConnector)({
      dispatchJob: (input) =>
        Effect.gen(function* () {
          if (input.workflowControl)
            yield* Ref.update(controls, (all) => [...all, input.workflowControl!]);
          return { accepted: false, workflowResult: missing };
        }),
    }),
  );
  return {
    row,
    definition,
    codex,
    claudeReady,
    workflowVmLimit,
    repositoryAvailable,
    controls,
    permissionOutage,
    refresh: refreshWorkflowJob("job-1").pipe(Effect.provide(layer)),
  };
});

it.effect("ends a queued Machine job once without reaching its environment", () =>
  Effect.gen(function* () {
    const h = yield* harness;
    const ended = yield* h.refresh;
    assert.equal(ended?.status, "failed");
    assert.equal(
      ended?.detail,
      "Machine workflows were removed. Run this work from the repository's board.",
    );
    const { revision } = yield* Ref.get(h.row);
    assert.deepStrictEqual(yield* h.refresh, ended);
    assert.equal((yield* Ref.get(h.row)).revision, revision);
    assert.lengthOf(yield* Ref.get(h.controls), 0);
  }),
);

const vmWorkflow: RepositoryWorkflow = {
  ...workflow,
  definition: { ...workflow.definition, target: { kind: "vm", baseBranch: null } },
};
const vmAdmission = { codexConnectionId: "original-connection", hasSecrets: false };
const vmReviewJob: WorkflowJobRecord = {
  ...initial,
  status: "awaiting_review",
  pendingControl: {
    userId: "maintainer",
    response: { operation: "approve", expectedRevision: 5, checkpointId: "saved" },
  },
  record: {
    ...initial.record,
    status: "awaiting_review",
    vmAdmission,
    runtime: { kind: "vm", threadId: ThreadId.make("vm-thread") },
    workflow: vmWorkflow,
    progress: {
      ...accepted.progress!,
      status: "awaiting_review",
      revision: 5,
      checkpoint: {
        checkpointId: "saved",
        turnId: "turn",
        checkpointRef: "ref",
        checkpointTurnCount: 1,
      },
    },
  },
};

for (const automated of [false, true])
  it.effect(
    automated
      ? "keeps an automatic VM run queued when VM execution is disabled"
      : "shows manual VM preparation failures and clears them on recovery",
    () =>
      Effect.gen(function* () {
        const h = yield* harness;
        yield* Ref.set(h.definition, vmWorkflow);
        yield* Ref.set(h.workflowVmLimit, 1);
        yield* Ref.set(h.codex, {
          connectionId: vmAdmission.codexConnectionId,
          status: "connected" as const,
        });
        yield* Ref.update(h.row, (row) => ({
          ...row,
          record: {
            ...row.record,
            vmAdmission,
            ...(automated
              ? {
                  origin: {
                    kind: "automation" as const,
                    organizationId: "org-1",
                    repositoryId: "repo-1",
                    workflowId: "flow-1",
                    source: {
                      provider: "linear" as const,
                      applicationId: "app",
                      workspaceId: "ws",
                      connectionId: "connection",
                      grantId: "grant",
                    },
                    occurrenceId: "event",
                  },
                }
              : {}),
          },
        }));
        const message =
          "Could not reach the workflow VM or confirm its response. Launchpad will retry automatically.";
        const failed = yield* h.refresh.pipe(
          Effect.provideService(WorkflowVmPreparation, {
            advance: () =>
              Effect.fail(new WorkflowPersistenceError({ cause: "VM preparation unavailable" })),
          }),
        );
        if (automated) {
          assert.equal(failed?.status, "queued");
          assert.equal(failed?.queueReason?.code, "vm_execution_disabled");
          return;
        }
        assert.equal(failed?.detail, message);
        assert.equal(failed?.status, "queued");
        assert.deepStrictEqual(failed?.queueReason, {
          code: "vm_waiting_capacity",
          retryAt: null,
        });
        assert.equal((yield* Ref.get(h.row)).record.detail, message);
        assert.isNull((yield* Ref.get(h.row)).leaseUntil);

        const recovered = yield* h.refresh;
        assert.notEqual(recovered?.detail, message);
        assert.equal(recovered?.queueReason?.code, "vm_waiting_capacity");
      }),
  );

it.effect("redacts unexpected VM failures while preserving a pending approval and progress", () =>
  Effect.gen(function* () {
    const h = yield* harness;
    yield* Ref.set(h.row, vmReviewJob);
    const failed = yield* h.refresh.pipe(
      Effect.provideService(WorkflowVmPreparation, {
        advance: () =>
          Effect.fail(
            new WorkflowPersistenceError({
              cause: new Error("VM request failed: Authorization: Bearer vm-auth-secret"),
            }),
          ),
      }),
    );
    assert.equal(
      failed?.detail,
      "Could not reach the workflow VM or confirm its response. Launchpad will retry automatically.",
    );
    assert.equal(failed?.status, vmReviewJob.record.status);
    assert.deepStrictEqual(failed?.progress, vmReviewJob.record.progress);
    assert.deepStrictEqual(failed?.runtime, vmReviewJob.record.runtime);
    assert.deepStrictEqual(failed?.workflow, vmReviewJob.record.workflow);
    const row = yield* Ref.get(h.row);
    assert.equal(row.record.detail, failed?.detail);
    assert.deepStrictEqual(row.pendingControl, vmReviewJob.pendingControl);
    assert.isNull(row.leaseUntil);
    assert.lengthOf(yield* Ref.get(h.controls), 0);
  }),
);

for (const changed of ["revision", "lease", "terminal"] as const)
  it.effect(`does not overwrite a VM job changed during a failed refresh (${changed})`, () =>
    Effect.gen(function* () {
      const h = yield* harness;
      yield* Ref.set(h.row, vmReviewJob);
      const result = yield* h.refresh.pipe(
        Effect.provideService(WorkflowVmPreparation, {
          advance: () =>
            Effect.gen(function* () {
              yield* Ref.update(h.row, (row): WorkflowJobRecord => ({
                ...row,
                revision: row.revision + (changed === "revision" ? 1 : 0),
                leaseUntil: changed === "lease" ? "lease-2" : row.leaseUntil,
                status: changed === "terminal" ? "cancelled" : "cancelling",
                pendingControl:
                  changed === "terminal"
                    ? null
                    : { userId: "canceller", response: { operation: "cancel" as const } },
                record: {
                  ...row.record,
                  status: changed === "terminal" ? "cancelled" : "cancelling",
                  detail: "Cancellation requested during refresh.",
                },
              }));
              return yield* new WorkflowPersistenceError({ cause: "Stale VM failure" });
            }),
        }),
      );
      const row = yield* Ref.get(h.row);
      assert.deepStrictEqual(result, row.record);
      assert.equal(result?.detail, "Cancellation requested during refresh.");
      assert.equal(result?.status, changed === "terminal" ? "cancelled" : "cancelling");
      assert.equal(row.revision, changed === "revision" ? 1 : 0);
      assert.equal(row.leaseUntil, changed === "lease" ? "lease-2" : null);
      assert.equal(
        row.pendingControl?.response.operation ?? null,
        changed === "terminal" ? null : "cancel",
      );
    }),
  );

it.effect("keeps a queued VM admission bound to its original target kind and Codex identity", () =>
  Effect.gen(function* () {
    const h = yield* harness;
    yield* Ref.set(h.definition, vmWorkflow);
    yield* Ref.update(h.row, (row) => ({ ...row, record: { ...row.record, vmAdmission } }));
    yield* Ref.set(h.codex, {
      connectionId: vmAdmission.codexConnectionId,
      status: "disconnected" as const,
    });
    assert.equal((yield* h.refresh)?.queueReason?.code, "vm_waiting_codex");

    yield* Ref.set(h.codex, {
      connectionId: vmAdmission.codexConnectionId,
      status: "connected" as const,
    });
    assert.equal((yield* h.refresh)?.queueReason?.code, "vm_waiting_capacity");
    const revision = (yield* Ref.get(h.row)).revision;
    yield* h.refresh;
    assert.equal((yield* Ref.get(h.row)).revision, revision);

    yield* Ref.set(h.definition, { ...workflow, revision: 2 });
    assert.equal((yield* h.refresh)?.queueReason?.code, "vm_target_changed");
    yield* Ref.set(h.definition, { ...vmWorkflow, revision: 3 });
    assert.equal((yield* h.refresh)?.queueReason?.code, "vm_waiting_capacity");

    yield* Ref.set(h.codex, {
      connectionId: "replacement-connection",
      status: "connected" as const,
    });
    const blocked = yield* h.refresh;
    assert.equal(blocked?.queueReason?.code, "vm_codex_replaced");
    assert.deepStrictEqual(blocked?.vmAdmission, vmAdmission);
    assert.isNull(blocked?.runtime);
    assert.isNull(blocked?.workflow);

    yield* Ref.set(h.repositoryAvailable, false);
    assert.equal((yield* h.refresh)?.queueReason?.code, "workflow_unavailable");
    assert.lengthOf(yield* Ref.get(h.controls), 0);
  }),
);

it.effect("keeps a queued Claude VM job waiting until Claude for VMs is connected", () =>
  Effect.gen(function* () {
    const h = yield* harness;
    yield* Ref.set(h.definition, vmWorkflow);
    yield* Ref.update(h.row, (row) => ({
      ...row,
      record: { ...row.record, vmAdmission: { ...vmAdmission, claude: true } },
    }));
    yield* Ref.set(h.codex, {
      connectionId: vmAdmission.codexConnectionId,
      status: "connected" as const,
    });
    const waiting = yield* h.refresh;
    assert.equal(waiting?.queueReason?.code, "vm_waiting_claude");
    assert.equal(waiting?.detail, "Waiting for Claude for VMs. Ask an admin to connect it.");

    yield* Ref.set(h.claudeReady, true);
    assert.equal((yield* h.refresh)?.queueReason?.code, "vm_waiting_capacity");

    yield* Ref.set(h.claudeReady, false);
    yield* Ref.update(h.row, (row) => ({ ...row, record: { ...row.record, vmAdmission } }));
    assert.equal((yield* h.refresh)?.queueReason?.code, "vm_waiting_capacity");
  }),
);

it.effect("shows a disabled VM limit until an organization admin raises it", () =>
  Effect.gen(function* () {
    const h = yield* harness;
    yield* Ref.set(h.definition, vmWorkflow);
    yield* Ref.update(h.row, (row) => ({ ...row, record: { ...row.record, vmAdmission } }));
    yield* Ref.set(h.workflowVmLimit, 0);
    assert.equal((yield* h.refresh)?.queueReason?.code, "vm_waiting_codex");

    yield* Ref.set(h.codex, {
      connectionId: vmAdmission.codexConnectionId,
      status: "connected" as const,
    });
    const disabled = yield* h.refresh;
    assert.equal(disabled?.status, "queued");
    assert.equal(disabled?.queueReason?.code, "vm_limit_disabled");
    assert.include(disabled?.detail ?? "", "Workflow VMs limit");

    yield* Ref.set(h.definition, workflow);
    assert.equal((yield* h.refresh)?.queueReason?.code, "vm_target_changed");
    yield* Ref.set(h.definition, vmWorkflow);
    assert.equal((yield* h.refresh)?.queueReason?.code, "vm_limit_disabled");

    yield* Ref.set(h.workflowVmLimit, 1);
    const waiting = yield* h.refresh;
    assert.equal(waiting?.status, "queued");
    assert.equal(waiting?.queueReason?.code, "vm_waiting_capacity");
    assert.lengthOf(yield* Ref.get(h.controls), 0);
  }),
);

for (const prepared of [false, true])
  it.effect(
    `keeps cancellation local only before VM preparation (${prepared ? "prepared" : "unprepared"})`,
    () =>
      Effect.gen(function* () {
        const h = yield* harness;
        const pendingControl = {
          userId: "user-1",
          response: { operation: "cancel" as const },
        };
        yield* Ref.update(h.row, (row): WorkflowJobRecord => ({
          ...row,
          status: "cancelling",
          pendingControl,
          record: {
            ...row.record,
            vmAdmission,
            status: "cancelling",
            queueReason: { code: "vm_target_changed", retryAt: null },
            ...(prepared
              ? {
                  runtime: { kind: "vm" as const, threadId: ThreadId.make("vm-thread") },
                  workflow: vmWorkflow,
                }
              : {}),
          },
        }));
        const result = yield* h.refresh;
        assert.equal(result?.status, prepared ? "cancelling" : "cancelled");
        const row = yield* Ref.get(h.row);
        assert.deepStrictEqual(row.pendingControl, prepared ? pendingControl : null);
        if (!prepared) assert.isNull(result?.queueReason);
        assert.lengthOf(yield* Ref.get(h.controls), 0);
      }),
  );

it.effect("retries pending queued VM cancellation after a storage outage", () =>
  Effect.gen(function* () {
    const h = yield* harness;
    yield* Ref.update(h.row, (row): WorkflowJobRecord => ({
      ...row,
      status: "cancelling",
      pendingControl: { userId: "user-1", response: { operation: "cancel" } },
      record: { ...row.record, vmAdmission, status: "cancelling" },
    }));
    yield* Ref.set(h.permissionOutage, true);
    assert.equal((yield* h.refresh)?.status, "cancelling");
    assert.isNotNull((yield* Ref.get(h.row)).pendingControl);

    yield* Ref.set(h.permissionOutage, false);
    assert.equal((yield* h.refresh)?.status, "cancelled");
    assert.isNull((yield* Ref.get(h.row)).pendingControl);
    assert.lengthOf(yield* Ref.get(h.controls), 0);
  }),
);

it.effect("never prepares or wakes a terminal VM just to refresh a pending saved result", () =>
  Effect.gen(function* () {
    const h = yield* harness;
    const record = {
      ...vmReviewJob.record,
      status: "cancelled" as const,
      progress: {
        ...vmReviewJob.record.progress!,
        status: "cancelled" as const,
        resultSaving: {
          publicationId: "11111111-1111-4111-8111-111111111111",
          state: "saving" as const,
          resultId: null,
          detail: null,
          retryable: false,
        },
      },
    };
    yield* Ref.set(h.row, { ...vmReviewJob, pendingControl: null, status: "cancelled", record });
    const result = yield* h.refresh.pipe(
      Effect.provideService(WorkflowVmPreparation, {
        advance: () => Effect.die("Saving must never wake or recreate terminal compute"),
      }),
    );
    assert.deepEqual(result, record);
    assert.equal((yield* Ref.get(h.controls)).length, 0);
  }),
);

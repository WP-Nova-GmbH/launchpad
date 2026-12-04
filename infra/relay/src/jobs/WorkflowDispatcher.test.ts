import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts";
import { DEFAULT_WORKFLOW_VM_LIMIT } from "@t3tools/contracts/relay";
import {
  WorkflowInvalidError,
  WorkflowConflictError,
  type RepositoryWorkflow,
  type WorkflowControlResult,
  type WorkflowControl,
} from "@t3tools/contracts/workflows";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as HttpClientError from "effect/unstable/http/HttpClientError";
import * as HttpClientRequest from "effect/unstable/http/HttpClientRequest";
import * as HttpClientResponse from "effect/unstable/http/HttpClientResponse";
import {
  EnvironmentConnector,
  EnvironmentMintRequestFailed,
  EnvironmentMintRequestTimedOut,
} from "../environments/EnvironmentConnector.ts";
import { Machines, type MachineRecord } from "../machines/Machines.ts";
import { OrganizationProjectCatalog } from "../projects/OrganizationProjectCatalog.ts";
import { Organizations } from "../tenancy/Organizations.ts";
import { Repositories, RepositoryPersistenceError } from "../tenancy/Repositories.ts";
import { Workflows, WorkflowPersistenceError, type WorkflowJobRecord } from "./Workflows.ts";
import { refreshWorkflowJob, validateWorkflowTarget } from "./WorkflowDispatcher.ts";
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
const machine: MachineRecord = {
  machineId: "machine-1",
  organizationId: "org-1",
  role: "agent_executor",
  label: "Executor",
  computeKind: "docker",
  computeRef: null,
  seedExpiresAt: NOW,
  environmentId: "env-1",
  environmentPublicKey: "key",
  endpointHttpBaseUrl: "https://env.example",
  endpointWsBaseUrl: "wss://env.example",
  endpointProviderKind: "cloudflare_tunnel",
  createdByUserId: "user-1",
  enrolledAt: NOW,
  deprovisionedAt: null,
  createdAt: NOW,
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
  const target = yield* Ref.make<MachineRecord | null>(machine);
  const codex = yield* Ref.make<{
    connectionId: string;
    status: "connected" | "disconnected" | "reconnect_required";
  } | null>(null);
  const workflowVmLimit = yield* Ref.make<number>(DEFAULT_WORKFLOW_VM_LIMIT);
  const repositoryAvailable = yield* Ref.make(true);
  const mode = yield* Ref.make<
    | "online"
    | "offline"
    | "lost_start"
    | "busy"
    | "missing"
    | "old"
    | "legacy"
    | "protocol2"
    | "protocol3"
    | "protocol5"
    | "publishing"
    | "conversation"
    | "pause-waiting"
    | "cancel_during_approve"
  >("online");
  const dispatchFailure = yield* Ref.make<{
    operation: "status" | "start";
    error: EnvironmentMintRequestFailed;
  } | null>(null);
  const permissionOutage = yield* Ref.make(false);
  const role = yield* Ref.make<"maintainer" | "developer" | null>("maintainer");
  const reply = yield* Ref.make<WorkflowControlResult | null>(null);
  const offers = yield* Ref.make<ReadonlyArray<RepositoryWorkflow>>([]);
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
      bindManualOffer: (previous, record, expectedLease) =>
        updateJob(previous, record, previous.pendingControl, false, expectedLease),
      release: (_id, leaseUntil) =>
        Ref.update(row, (value) =>
          value.leaseUntil === leaseUntil ? { ...value, leaseUntil: null } : value,
        ),
    }),
    Layer.mock(Machines)({ getActiveByEnvironmentId: () => Ref.get(target) }),
    Layer.mock(Repositories)({
      getAccess: () =>
        Ref.get(permissionOutage).pipe(
          Effect.flatMap((offline) =>
            offline
              ? Effect.fail(
                  new RepositoryPersistenceError({
                    operation: "load-access",
                    cause: "Permission store unavailable",
                  }),
                )
              : Ref.get(role),
          ),
        ),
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
    Layer.mock(OrganizationProjectCatalog)({
      listForOrganization: () =>
        Effect.succeed([
          {
            environmentId: "env-1",
            machineId: "machine-1",
            machineLabel: "Executor",
            projectId: "wrong-checkout",
            title: "Wrong",
            repositoryCanonicalKey: "github.com/acme/wrong",
            createdAt: NOW,
            updatedAt: NOW,
            catalogUpdatedAt: NOW,
          },
          {
            environmentId: "env-1",
            machineId: "machine-1",
            machineLabel: "Executor",
            projectId: "project-1",
            title: "Repo",
            repositoryCanonicalKey: "github.com/acme/repo",
            createdAt: NOW,
            updatedAt: NOW,
            catalogUpdatedAt: NOW,
          },
        ]),
    }),
    Layer.mock(EnvironmentConnector)({
      dispatchJob: (input) =>
        Effect.gen(function* () {
          if (input.workflowControl)
            yield* Ref.update(controls, (all) => [...all, input.workflowControl!]);
          const failure = yield* Ref.get(dispatchFailure);
          if (failure && input.workflowControl?.operation === failure.operation)
            return yield* failure.error;
          const current = yield* Ref.get(mode);
          if (current === "pause-waiting") {
            const prior = (yield* Ref.get(row)).record.progress!;
            const pause = input.workflowControl;
            if (pause?.operation === "pause" && pause.expectedRevision !== prior.revision)
              return {
                accepted: true,
                workflowResult: { ...accepted, outcome: "conflict" as const, progress: prior },
              };
            if (pause?.operation === "pause")
              return {
                accepted: true,
                workflowResult: {
                  ...accepted,
                  progress: {
                    ...prior,
                    revision: prior.revision + 1,
                    status: "paused" as const,
                    underlyingStatus: "waiting_capacity" as const,
                    manualPause: { state: "paused" as const },
                    lastManualControl: pause,
                  },
                },
              };
            // As in the real runner, an advancing status probe can reserve the free slot.
            yield* Ref.update(row, (value) => ({
              ...value,
              record: {
                ...value.record,
                progress: {
                  ...prior,
                  revision: prior.revision + 1,
                  status: "running" as const,
                },
              },
            }));
            return {
              accepted: true,
              workflowResult: {
                ...accepted,
                progress: { ...prior, revision: prior.revision + 1, status: "running" as const },
              },
            };
          }
          if (current === "offline")
            return yield* new EnvironmentMintRequestTimedOut({
              environmentId: "env-1",
              operation: "dispatch-job",
              timeoutMs: 5000,
            });
          if (current === "protocol5")
            return {
              accepted: false,
              workflowResult: { ...((yield* Ref.get(reply)) ?? missing), protocol: 5 as const },
            };
          if (current === "protocol3")
            return {
              accepted: false,
              workflowResult: { ...((yield* Ref.get(reply)) ?? missing), protocol: 3 as const },
            };
          if (current === "protocol2")
            return {
              accepted: false,
              workflowResult: { ...((yield* Ref.get(reply)) ?? missing), protocol: 2 as const },
            };
          if (
            current === "cancel_during_approve" &&
            input.workflowControl?.operation === "approve"
          ) {
            yield* Ref.update(row, (value) => ({
              ...value,
              revision: value.revision + 1,
              status: "cancelling" as const,
              record: { ...value.record, status: "cancelling" as const },
              pendingControl: { userId: "canceller", response: { operation: "cancel" as const } },
            }));
          }
          if (current === "conversation") {
            if (input.workflowControl?.operation === "start") {
              const offered = input.workflowControl.workflow;
              yield* Ref.update(offers, (all) => [...all, offered]);
              return { accepted: true, workflowResult: { ...accepted, conversationSteps: true } };
            }
            return { accepted: false, workflowResult: { ...missing, conversationSteps: true } };
          }
          if (current === "publishing") {
            if (input.workflowControl?.operation === "start") {
              yield* Ref.update(offers, (all) => [
                ...all,
                input.workflowControl!.operation === "start"
                  ? input.workflowControl!.workflow
                  : workflow,
              ]);
              return {
                accepted: true,
                workflowResult: {
                  ...accepted,
                  protocol: 10 as const,
                  actions: ["push" as const, "open_pull_request" as const],
                },
              };
            }
            return {
              accepted: false,
              workflowResult: {
                ...((yield* Ref.get(reply)) ?? missing),
                protocol: 10 as const,
                actions: ["push" as const, "open_pull_request" as const],
              },
            };
          }
          const override = yield* Ref.get(reply);
          if (override) return { accepted: true, workflowResult: override };
          if (current === "old") return { accepted: true };
          if (current === "legacy")
            return { accepted: false, workflowResult: { ...missing, protocol: 1 as const } };
          if (input.workflowControl?.operation === "start") {
            yield* Ref.update(offers, (all) => [
              ...all,
              input.workflowControl!.operation === "start"
                ? input.workflowControl!.workflow
                : workflow,
            ]);
            if (current === "lost_start")
              return yield* new EnvironmentMintRequestTimedOut({
                environmentId: "env-1",
                operation: "dispatch-job",
                timeoutMs: 5000,
              });
            if (current === "busy")
              return { accepted: false, workflowResult: { ...missing, outcome: "busy" as const } };
            return { accepted: true, workflowResult: accepted };
          }
          if (input.workflowControl?.operation === "cancel")
            return {
              accepted: false,
              workflowResult:
                current === "missing"
                  ? { ...missing, protocol: 1 }
                  : { ...missing, outcome: "cancelled" as const },
            };
          if (input.workflowControl?.operation === "retry_preparation")
            return {
              accepted: true,
              workflowResult: {
                ...accepted,
                progress: {
                  ...accepted.progress!,
                  status: "preparing" as const,
                  revision: input.workflowControl.expectedRevision + 1,
                },
              },
            };
          if (input.workflowControl?.operation === "retry_cancellation")
            return {
              accepted: true,
              workflowResult: {
                ...accepted,
                progress: {
                  ...accepted.progress!,
                  status: "cancelling" as const,
                  revision: input.workflowControl.expectedRevision + 1,
                },
              },
            };
          return {
            accepted: true,
            workflowResult: ((yield* Ref.get(row)).record.progress ?? null) ? accepted : missing,
          };
        }),
    }),
  );
  return {
    row,
    reply,
    definition,
    codex,
    workflowVmLimit,
    repositoryAvailable,
    target,
    mode,
    dispatchFailure,
    offers,
    controls,
    role,
    permissionOutage,
    refresh: refreshWorkflowJob("job-1").pipe(Effect.provide(layer)),
    validate: validateWorkflowTarget("org-1", "repo-1", workflow.definition).pipe(
      Effect.provide(layer),
    ),
  };
});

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

for (const operation of ["retry_preparation", "retry_cancellation"] as const)
  it.effect(`redelivers a pending ${operation} with its original observed revision`, () =>
    Effect.gen(function* () {
      const h = yield* harness;
      yield* h.refresh;
      const response = { operation, expectedRevision: 5 };
      const status =
        operation === "retry_preparation" ? ("paused" as const) : ("cancelling" as const);
      yield* Ref.update(h.row, (value) => ({
        ...value,
        status,
        record: {
          ...value.record,
          status,
          progress: {
            ...accepted.progress!,
            status,
            revision: 5,
            retryablePreparation: operation === "retry_preparation",
            retryableCancellation: operation === "retry_cancellation",
          },
        },
        pendingControl: { userId: "maintainer", response },
      }));
      yield* Ref.set(h.mode, "offline");
      yield* h.refresh;
      assert.deepStrictEqual((yield* Ref.get(h.row)).pendingControl?.response, response);
      yield* Ref.set(h.mode, "online");
      yield* h.refresh;
      assert.deepStrictEqual(
        (yield* Ref.get(h.controls)).filter((control) => control.operation === operation),
        [
          {
            organizationId: "org-1",
            repositoryId: "repo-1",
            projectId: workflow.definition.target.projectId,
            ...response,
          },
          {
            organizationId: "org-1",
            repositoryId: "repo-1",
            projectId: workflow.definition.target.projectId,
            ...response,
          },
        ],
      );
      assert.isNull((yield* Ref.get(h.row)).pendingControl);
      assert.strictEqual((yield* Ref.get(h.row)).record.progress?.revision, 6);
    }),
  );

it.effect("retains offline jobs and negotiates capability before creating an offer", () =>
  Effect.gen(function* () {
    const h = yield* harness;
    yield* Ref.set(h.mode, "offline");
    const offline = yield* h.refresh;
    assert.strictEqual(offline?.status, "queued");
    assert.isNull(offline?.workflow);
    assert.deepStrictEqual(offline?.queueReason, { code: "environment_offline", retryAt: null });
    assert.strictEqual(offline?.detail, "Waiting for the selected environment to reconnect.");
    assert.strictEqual((yield* Ref.get(h.offers)).length, 0);
    yield* Ref.set(h.mode, "old");
    const updateRequired = yield* h.refresh;
    assert.strictEqual(updateRequired?.status, "queued");
    assert.deepStrictEqual(updateRequired?.queueReason, {
      code: "environment_update",
      retryAt: null,
    });
    assert.strictEqual((yield* Ref.get(h.offers)).length, 0);
    assert.include(updateRequired!.detail!, "Update this environment");
    yield* Ref.set(h.mode, "online");
    const running = yield* h.refresh;
    assert.strictEqual(running?.status, "running");
    assert.isUndefined(running?.queueReason);
  }),
);

it.effect(
  "keeps a skill-bearing workflow queued on an executor that only understands plain text",
  () =>
    Effect.gen(function* () {
      const h = yield* harness;
      yield* Ref.update(h.definition, (current) => ({
        ...current,
        definition: {
          ...current.definition,
          steps: current.definition.steps.map((step) =>
            step.kind === "agent" ? { ...step, organizationSkills: ["review"] } : step,
          ),
        },
      }));
      const result = yield* h.refresh;
      assert.equal(result?.queueReason?.code, "environment_update");
      assert.lengthOf(yield* Ref.get(h.offers), 0);
    }),
);

it.effect(
  "offers a Conversation workflow only to an executor that supports Conversation steps",
  () =>
    Effect.gen(function* () {
      const h = yield* harness;
      yield* Ref.update(h.definition, (current) => ({
        ...current,
        definition: {
          ...current.definition,
          steps: current.definition.steps.map((step) =>
            step.kind === "agent" ? { ...step, conversation: { role: "member" as const } } : step,
          ),
        },
      }));
      const held = yield* h.refresh;
      assert.equal(held?.status, "queued");
      assert.deepStrictEqual(held?.queueReason, { code: "environment_update", retryAt: null });
      assert.lengthOf(yield* Ref.get(h.offers), 0);
      yield* Ref.set(h.mode, "conversation");
      assert.equal((yield* h.refresh)?.status, "running");
      assert.lengthOf(yield* Ref.get(h.offers), 1);
    }),
);

const workflowRequest = HttpClientRequest.post("https://env.example/api/t3-connect/workflow-job");
const wrapDispatchFailure = (cause: unknown) =>
  new EnvironmentMintRequestFailed({
    environmentId: "env-1",
    operation: "dispatch-job",
    cause,
  });
const workflowResponse = (status: number) =>
  HttpClientResponse.fromWeb(workflowRequest, new Response("Unavailable", { status }));

it.effect.each([
  {
    name: "transport failure",
    reason: new HttpClientError.TransportError({ request: workflowRequest }),
  },
  ...[502, 503, 504, 530].map((status) => ({
    name: "HTTP " + status,
    reason: new HttpClientError.DecodeError({
      request: workflowRequest,
      response: workflowResponse(status),
    }),
  })),
])("queues manual Machine runs as offline after a preflight $name", ({ reason }) =>
  Effect.gen(function* () {
    const h = yield* harness;
    yield* Ref.set(h.dispatchFailure, {
      operation: "status" as const,
      error: wrapDispatchFailure(new HttpClientError.HttpClientError({ reason })),
    });

    const offline = yield* h.refresh;
    assert.strictEqual(offline?.status, "queued");
    assert.deepStrictEqual(offline?.queueReason, { code: "environment_offline", retryAt: null });
    assert.strictEqual(offline?.detail, "Waiting for the selected environment to reconnect.");
    assert.deepStrictEqual(
      (yield* Ref.get(h.controls)).map(({ operation }) => operation),
      ["status"],
    );
    yield* Ref.set(h.dispatchFailure, null);
    const running = yield* h.refresh;
    assert.strictEqual(running?.status, "running");
    assert.isUndefined(running?.queueReason);
  }),
);

it.effect.each([
  {
    name: "a rejected preflight request",
    operation: "status",
    error: wrapDispatchFailure(
      new HttpClientError.HttpClientError({
        reason: new HttpClientError.StatusCodeError({
          request: workflowRequest,
          response: workflowResponse(403),
        }),
      }),
    ),
    status: "queued",
  },
  {
    name: "a local preflight failure",
    operation: "status",
    error: wrapDispatchFailure(new Error("Could not sign the dispatch request.")),
    status: "queued",
  },
  {
    name: "an unconfirmed start with a gateway failure",
    operation: "start",
    error: wrapDispatchFailure(
      new HttpClientError.HttpClientError({
        reason: new HttpClientError.DecodeError({
          request: workflowRequest,
          response: workflowResponse(502),
        }),
      }),
    ),
    status: "dispatching",
  },
] as const)("keeps the existing diagnostic for $name", ({ operation, error, status }) =>
  Effect.gen(function* () {
    const h = yield* harness;
    yield* Ref.set(h.dispatchFailure, { operation, error });

    const result = yield* h.refresh;
    assert.strictEqual(result?.status, status);
    assert.isUndefined(result?.queueReason);
    assert.include(result!.detail!, "reconnect or acknowledge");
    if (operation === "start") assert.strictEqual(result?.workflow?.revision, workflow.revision);
  }),
);

it.effect("requires the fence-aware protocol before offering a workflow", () =>
  Effect.gen(function* () {
    const h = yield* harness;
    yield* Ref.set(h.mode, "legacy");
    yield* h.refresh;
    assert.strictEqual((yield* Ref.get(h.offers)).length, 0);
    assert.isNull((yield* Ref.get(h.row)).record.workflow);
    assert.include((yield* Ref.get(h.row)).record.detail!, "Update this environment");
  }),
);

it.effect(
  "pins uncertain offers across relay recovery and adopts edits only after explicit busy refusal",
  () =>
    Effect.gen(function* () {
      const h = yield* harness;
      yield* Ref.set(h.mode, "lost_start");
      const unconfirmed = yield* h.refresh;
      assert.strictEqual(unconfirmed?.status, "dispatching");
      assert.isUndefined(unconfirmed?.queueReason);
      assert.include(unconfirmed!.detail!, "reconnect or acknowledge");
      yield* Ref.update(h.definition, (value) => ({ ...value, revision: 2 }));
      yield* Ref.set(h.mode, "online");
      yield* h.refresh;
      assert.deepStrictEqual(
        (yield* Ref.get(h.offers)).map((value) => value.revision),
        [1, 1],
      );
      const busy = yield* harness;
      yield* Ref.set(busy.mode, "busy");
      const waiting = yield* busy.refresh;
      assert.strictEqual(waiting?.status, "queued");
      assert.isNull(waiting?.workflow);
      assert.deepStrictEqual(waiting?.queueReason, { code: "environment_busy", retryAt: null });
      yield* Ref.set(busy.target, null);
      const invalidTarget = yield* busy.refresh;
      assert.strictEqual(invalidTarget?.status, "queued");
      assert.isUndefined(invalidTarget?.queueReason);
      assert.include(invalidTarget!.detail!, "Choose an enrolled organization environment");
      yield* Ref.set(busy.target, machine);
      yield* Ref.update(busy.definition, (value) => ({ ...value, revision: 2 }));
      yield* Ref.set(busy.mode, "online");
      yield* busy.refresh;
      assert.deepStrictEqual(
        (yield* Ref.get(busy.offers)).map((value) => value.revision),
        [1, 2],
      );
    }),
);

it.effect("cancels queued work locally and keeps uncertain/offline cancellation pending", () =>
  Effect.gen(function* () {
    const h = yield* harness;
    yield* Ref.update(h.row, (value) => ({
      ...value,
      pendingControl: { userId: "maintainer", response: { operation: "cancel" as const } },
    }));
    assert.strictEqual((yield* h.refresh)?.status, "cancelled");
    assert.strictEqual((yield* Ref.get(h.offers)).length, 0);
    const offered = yield* harness;
    yield* Ref.set(offered.mode, "lost_start");
    yield* offered.refresh;
    yield* Ref.update(offered.row, (value) => ({
      ...value,
      status: "cancelling" as const,
      record: { ...value.record, status: "cancelling" as const },
      pendingControl: { userId: "maintainer", response: { operation: "cancel" as const } },
    }));
    yield* Ref.set(offered.mode, "offline");
    assert.strictEqual((yield* offered.refresh)?.status, "cancelling");
    assert.isNotNull((yield* Ref.get(offered.row)).pendingControl);
    yield* Ref.set(offered.mode, "missing");
    assert.strictEqual((yield* offered.refresh)?.status, "cancelling");
    assert.isNotNull((yield* Ref.get(offered.row)).pendingControl);
    yield* Ref.set(offered.mode, "online");
    assert.strictEqual((yield* offered.refresh)?.status, "cancelled");
    assert.strictEqual((yield* offered.refresh)?.status, "cancelled");
  }),
);

it.effect(
  "uses the exact enrolled checkout and refuses other organizations and personal environments",
  () =>
    Effect.gen(function* () {
      const h = yield* harness;
      assert.strictEqual(yield* h.validate, "github.com/acme/repo");
      yield* Ref.set(h.target, { ...machine, organizationId: "another-org" });
      assert.instanceOf(yield* Effect.flip(h.validate), WorkflowInvalidError);
      yield* Ref.set(h.target, null);
      assert.instanceOf(yield* Effect.flip(h.validate), WorkflowInvalidError);
    }),
);

it.effect("pins protocol 10 with the offer and rejects downgrade completion or approval", () =>
  Effect.gen(function* () {
    const h = yield* harness;
    yield* h.refresh;
    assert.strictEqual((yield* Ref.get(h.row)).record.requiredProtocol, 10);
    const progress = { ...accepted.progress!, status: "done" as const, revision: 20 };
    yield* Ref.set(h.reply, { ...accepted, progress });
    yield* Ref.set(h.mode, "protocol2");
    const held = yield* h.refresh;
    assert.strictEqual(held?.status, "running");
    assert.include(held!.detail!, "Update this environment");
    assert.strictEqual((yield* Ref.get(h.row)).record.workflow?.revision, 1);
    yield* Ref.update(h.row, (row) => ({
      ...row,
      status: "awaiting_review" as const,
      record: {
        ...row.record,
        status: "awaiting_review" as const,
        progress: {
          ...accepted.progress!,
          status: "awaiting_review" as const,
          revision: 5,
          checkpoint: {
            checkpointId: "saved",
            turnId: "turn",
            checkpointRef: "ref",
            checkpointTurnCount: 1,
          },
        },
      },
      pendingControl: {
        userId: "maintainer",
        response: {
          operation: "approve" as const,
          expectedRevision: 5,
          checkpointId: "saved",
        },
      },
    }));
    yield* h.refresh;
    assert.strictEqual(
      (yield* Ref.get(h.controls)).filter((control) => control.operation === "approve").length,
      0,
    );
    assert.isNotNull((yield* Ref.get(h.row)).pendingControl);
  }),
);
it.effect(
  "acknowledges pending approval, follows later progress and loses CAS to cancellation",
  () =>
    Effect.gen(function* () {
      const h = yield* harness;
      yield* h.refresh;
      const pending = {
        ...accepted.progress!,
        status: "awaiting_review" as const,
        revision: 6,
        approvalPending: true,
        checkpoint: {
          checkpointId: "saved",
          turnId: "turn",
          checkpointRef: "ref",
          checkpointTurnCount: 1,
        },
      };
      yield* Ref.update(h.row, (row) => ({
        ...row,
        status: "awaiting_review" as const,
        record: {
          ...row.record,
          status: "awaiting_review" as const,
          progress: { ...pending, revision: 5, approvalPending: false },
        },
        pendingControl: {
          userId: "maintainer",
          response: {
            operation: "approve" as const,
            expectedRevision: 5,
            checkpointId: "saved",
          },
        },
      }));
      yield* Ref.set(h.reply, { ...accepted, progress: pending });
      assert.isTrue((yield* h.refresh)?.progress?.approvalPending);
      assert.isNull((yield* Ref.get(h.row)).pendingControl);
      yield* Ref.set(h.reply, {
        ...accepted,
        progress: {
          ...pending,
          revision: 7,
          approvalPending: false,
          retryableApproval: true,
        },
      });
      assert.isTrue((yield* h.refresh)?.progress?.retryableApproval);
      yield* Ref.update(h.row, (row) => ({
        ...row,
        pendingControl: {
          userId: "maintainer",
          response: {
            operation: "approve" as const,
            expectedRevision: 7,
            checkpointId: "saved",
          },
        },
      }));
      yield* Ref.set(h.reply, {
        ...accepted,
        progress: { ...pending, revision: 9, status: "done", approvalPending: false },
      });
      yield* Ref.set(h.mode, "cancel_during_approve");
      const cancelled = yield* h.refresh;
      assert.strictEqual(cancelled?.status, "cancelling");
      assert.strictEqual((yield* Ref.get(h.row)).pendingControl?.response.operation, "cancel");
    }),
);

it.effect(
  "an active V3 offer upgrades before progress and preserves its pending control on downgrade",
  () =>
    Effect.gen(function* () {
      const h = yield* harness;
      yield* h.refresh;
      yield* Ref.update(h.row, (row) => ({
        ...row,
        record: { ...row.record, requiredProtocol: 3 as const },
        pendingControl: { userId: "maintainer", response: { operation: "cancel" as const } },
      }));
      const before = yield* Ref.get(h.row);
      yield* Ref.set(h.reply, {
        ...accepted,
        progress: { ...accepted.progress!, revision: 20, status: "done" },
      });
      yield* Ref.set(h.mode, "protocol3");
      const held = yield* h.refresh;
      const after = yield* Ref.get(h.row);
      assert.strictEqual(held?.requiredProtocol, 4);
      assert.strictEqual(held?.status, "running");
      assert.deepStrictEqual(after.pendingControl, before.pendingControl);
      assert.deepStrictEqual(after.record.workflow, before.record.workflow);
      assert.include(held!.detail!, "Update this environment");
    }),
);

it.effect("rechecks saved checkpoint roles before delivering after reconnect", () =>
  Effect.gen(function* () {
    const h = yield* harness;
    yield* h.refresh;
    const checkpoint = {
      kind: "input" as const,
      checkpointId: "input-1",
      stepId: "brief",
      generation: 0,
      question: "What next?",
      role: "member" as const,
    };
    const saveResponse = (role: "member" | "maintainer") =>
      Ref.update(h.row, (row) => ({
        ...row,
        pendingControl: {
          userId: "responder",
          response: {
            operation: "input" as const,
            checkpointId: "input-1",
            expectedRevision: 3,
            text: "Answer",
          },
        },
        record: {
          ...row.record,
          status: "awaiting_input" as const,
          progress: {
            ...accepted.progress!,
            revision: 3,
            status: "awaiting_input" as const,
            checkpoint: { ...checkpoint, role },
          },
        },
      }));
    yield* saveResponse("maintainer");
    yield* Ref.set(h.permissionOutage, true);
    yield* h.refresh;
    assert.isNotNull((yield* Ref.get(h.row)).pendingControl);
    yield* Ref.set(h.permissionOutage, false);
    yield* Ref.set(h.role, "developer");
    yield* saveResponse("maintainer");
    const blocked = yield* h.refresh;
    assert.include(blocked!.detail!, "no longer has permission");
    assert.isNull((yield* Ref.get(h.row)).pendingControl);
    assert.lengthOf(
      (yield* Ref.get(h.controls)).filter((control) => control.operation === "input"),
      0,
    );
    yield* saveResponse("member");
    yield* h.refresh;
    assert.lengthOf(
      (yield* Ref.get(h.controls)).filter((control) => control.operation === "input"),
      1,
    );
  }),
);

it.effect("ignores board cancel authority on a job that is not a board job", () =>
  Effect.gen(function* () {
    const h = yield* harness;
    yield* h.refresh;
    yield* Ref.set(h.role, "developer");
    yield* Ref.update(h.row, (row) => ({
      ...row,
      status: "cancelling" as const,
      record: { ...row.record, status: "cancelling" as const },
      pendingControl: {
        userId: "responder",
        response: { operation: "cancel" as const },
        authority: "board" as const,
      },
    }));
    const withdrawn = yield* h.refresh;
    assert.include(withdrawn!.detail!, "no longer has permission");
    assert.lengthOf(
      (yield* Ref.get(h.controls)).filter((control) => control.operation === "cancel"),
      0,
    );
  }),
);

it.effect("leaves Review open when the reviewer selects a skill on an older environment", () =>
  Effect.gen(function* () {
    const h = yield* harness;
    yield* h.refresh;
    const progress = {
      ...accepted.progress!,
      status: "awaiting_review" as const,
      checkpoint: {
        checkpointId: "review-1",
        turnId: "turn-1",
        checkpointRef: "ref",
        checkpointTurnCount: 1,
      },
    };
    yield* Ref.set(h.reply, { ...accepted, progress });
    yield* Ref.update(
      h.row,
      (row) =>
        ({
          ...row,
          status: "awaiting_review",
          record: { ...row.record, status: "awaiting_review", progress },
          pendingControl: {
            userId: "user-1",
            response: {
              operation: "request_changes",
              checkpointId: "review-1",
              expectedRevision: progress.revision,
              text: "Check the result",
              organizationSkills: ["review"],
            },
          },
        }) satisfies WorkflowJobRecord,
    );
    const result = yield* h.refresh;
    assert.equal(result?.status, "awaiting_review");
    assert.include(result?.detail ?? "", "Update this environment");
    assert.isNull((yield* Ref.get(h.row)).pendingControl);
    assert.isFalse(
      (yield* Ref.get(h.controls)).some((item) => item.operation === "request_changes"),
    );
  }),
);

it.effect.each([
  "missing-receipt",
  "matching-receipt",
  "conflict",
  "downgrade",
  "offline",
  "revoked",
] as const)(
  "manual controls remain durable until matching evidence or definitive rejection: %s",
  (mode) =>
    Effect.gen(function* () {
      const h = yield* harness;
      yield* h.refresh;
      const response = {
        operation: "pause" as const,
        controlId: "pause-intent",
        expectedRevision: 1,
      };
      yield* Ref.update(h.row, (row) => ({
        ...row,
        pendingControl: { userId: "maintainer", response },
        record: {
          ...row.record,
          requiredProtocol: 6 as const,
          pendingManualControl: response,
        },
      }));
      if (mode === "offline") yield* Ref.set(h.mode, "offline");
      if (mode === "downgrade") yield* Ref.set(h.mode, "protocol5");
      if (mode === "revoked") yield* Ref.set(h.role, "developer");
      yield* Ref.set(h.reply, {
        ...accepted,
        outcome: mode === "conflict" ? "conflict" : "accepted",
        progress: {
          ...accepted.progress!,
          revision: 2,
          manualPause: mode === "conflict" ? null : { state: "requested" },
          lastManualControl: mode === "matching-receipt" ? response : null,
        },
      });
      yield* h.refresh;
      const row = yield* Ref.get(h.row);
      const cleared = mode === "matching-receipt" || mode === "conflict" || mode === "revoked";
      assert.strictEqual(row.pendingControl === null, cleared);
      assert.strictEqual(row.record.pendingManualControl == null, cleared);
      assert.strictEqual(row.record.requiredProtocol, 6);
      if (mode === "matching-receipt") {
        assert.strictEqual(row.record.progress?.manualPause?.state, "requested");
        assert.strictEqual(row.record.status, "running");
      }
      if (mode === "revoked")
        assert.isFalse(
          (yield* Ref.get(h.controls)).some((control) => control.operation === "pause"),
        );
    }),
);

it.effect("a saved Pause holds an accepted capacity waiter before any advancing status probe", () =>
  Effect.gen(function* () {
    const h = yield* harness;
    yield* h.refresh;
    const response = { operation: "pause" as const, controlId: "hold-waiter", expectedRevision: 1 };
    yield* Ref.update(h.row, (row) => ({
      ...row,
      status: "waiting_capacity" as const,
      pendingControl: { userId: "maintainer", response },
      record: {
        ...row.record,
        status: "waiting_capacity" as const,
        pendingManualControl: response,
        progress: {
          ...row.record.progress!,
          status: "waiting_capacity" as const,
        },
      },
    }));
    yield* Ref.set(h.mode, "pause-waiting");
    const result = yield* h.refresh;
    assert.strictEqual(result?.status, "paused");
    assert.strictEqual(result?.progress?.underlyingStatus, "waiting_capacity");
    assert.strictEqual(result?.progress?.revision, 2);
    assert.isNull((yield* Ref.get(h.row)).pendingControl);
  }),
);

it.effect(
  "requires publishing capabilities before offering and retains protocol 10 across downgrade",
  () =>
    Effect.gen(function* () {
      const h = yield* harness;
      yield* Ref.update(h.definition, (value) => ({
        ...value,
        definition: {
          ...value.definition,
          steps: [
            ...value.definition.steps,
            { id: "push", kind: "action" as const, title: "Push branch", action: "push" as const },
            {
              id: "pr",
              kind: "action" as const,
              title: "Open PR",
              action: "open_pull_request" as const,
            },
          ],
        },
      }));
      const unsupported = yield* h.refresh;
      assert.equal(unsupported?.status, "queued");
      assert.equal(unsupported?.queueReason?.code, "environment_update");
      assert.equal((yield* Ref.get(h.offers)).length, 0);
      yield* Ref.set(h.mode, "publishing");
      assert.equal((yield* h.refresh)?.status, "running");
      assert.equal((yield* Ref.get(h.row)).record.requiredProtocol, 10);
      assert.equal((yield* Ref.get(h.offers)).length, 1);
      yield* Ref.set(h.reply, {
        ...accepted,
        protocol: 6,
        progress: { ...accepted.progress!, revision: 99, status: "done" },
      });
      yield* Ref.set(h.mode, "online");
      const held = yield* h.refresh;
      assert.equal(held?.status, "running");
      assert.equal(held?.requiredProtocol, 10);
      assert.include(held!.detail!, "Update this environment");
    }),
);
it.effect("archive blocks unoffered jobs while accepted runs retain their frozen definition", () =>
  Effect.gen(function* () {
    const h = yield* harness;
    yield* Ref.update(h.definition, (value) => ({ ...value, archived: true }));
    assert.equal((yield* h.refresh)?.status, "queued");
    assert.equal((yield* Ref.get(h.offers)).length, 0);
    yield* Ref.update(h.definition, (value) => ({ ...value, archived: false }));
    assert.equal((yield* h.refresh)?.status, "running");
    yield* Ref.update(h.definition, (value) => ({ ...value, archived: true, revision: 2 }));
    const active = yield* h.refresh;
    assert.equal(active?.status, "running");
    assert.equal(active?.workflow?.revision, 1);
  }),
);

it.effect("keeps unoffered automation queued and never adopts the current manual workflow", () =>
  Effect.gen(function* () {
    const h = yield* harness;
    const origin = {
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
    };
    yield* Ref.update(h.row, (row) => ({
      ...row,
      submitterUserId: null,
      record: { ...row.record, origin, requiredProtocol: 8 as const },
    }));
    const result = yield* h.refresh;
    assert.equal(result?.status, "queued");
    assert.isNull(result?.workflow);
    assert.lengthOf(yield* Ref.get(h.offers), 0);
    assert.lengthOf(yield* Ref.get(h.controls), 0);
  }),
);
for (const outcome of ["accepted", "missing", "cancelled"] as const)
  it.effect(`reconciles an uncertain protocol 8 offer through status (${outcome})`, () =>
    Effect.gen(function* () {
      const h = yield* harness;
      yield* Ref.update(h.row, (row) => ({
        ...row,
        repositoryCanonicalKey: "github.com/acme/repo",
        record: {
          ...row.record,
          workflow,
          runtime: workflow.definition.target,
          status: "dispatching" as const,
          requiredProtocol: 8 as const,
        },
      }));
      yield* Ref.set(h.reply, {
        ...(outcome === "accepted" ? accepted : missing),
        protocol: 8,
        outcome,
      });
      const result = yield* h.refresh;
      assert.equal(
        result?.status,
        outcome === "accepted" ? "running" : outcome === "cancelled" ? "cancelled" : "dispatching",
      );
      assert.isNotNull(result?.workflow);
      assert.equal(result?.requiredProtocol, 8);
      assert.isUndefined(result?.startAttempted);
      assert.lengthOf(yield* Ref.get(h.offers), 0);
      assert.deepEqual(
        (yield* Ref.get(h.controls)).map((entry) => entry.operation),
        ["status"],
      );
    }),
  );

it.effect("a frozen automation offer remains pinned until its executor can reconcile", () =>
  Effect.gen(function* () {
    const h = yield* harness;
    const origin = {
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
    };
    yield* Ref.update(h.row, (row) => ({
      ...row,
      submitterUserId: null,
      repositoryCanonicalKey: "github.com/acme/repo",
      record: {
        ...row.record,
        origin,
        workflow,
        runtime: workflow.definition.target,
        status: "dispatching" as const,
        requiredProtocol: 8 as const,
      },
    }));
    yield* Ref.set(h.reply, { ...missing, protocol: 7 as const });
    const result = yield* h.refresh;
    assert.equal(result?.status, "dispatching");
    assert.equal(result?.requiredProtocol, 8);
    assert.isNotNull(result?.workflow);
    assert.lengthOf(yield* Ref.get(h.offers), 0);
    assert.deepStrictEqual(
      (yield* Ref.get(h.controls)).map((control) => control.operation),
      ["status"],
    );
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

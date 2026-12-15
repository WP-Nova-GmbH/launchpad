import { withPrivateThreadOwnerAccess } from "../http/privateThreadAccess.ts";
import { makeThreadVmAllocationStore } from "./ThreadVmAllocationStore.ts";
import { makeThreadVmCapacityStore } from "./ThreadVmCapacityStore.ts";
import type { PgClient } from "@effect/sql-pg/PgClient";
import * as Crypto from "effect/Crypto";
import * as Effect from "effect/Effect";
import type {
  ThreadVmComputeError,
  ThreadVmCreateInput,
  ThreadVmCreated,
  ThreadVmKnownIdentity,
} from "../machines/E2BThreadVmCompute.ts";
import { sealThreadVmTrafficAccessToken } from "./ThreadVmIngressToken.ts";
import { makeThreadVmProvisionStore } from "./ThreadVmProvisionStore.ts";
import { withPreparingWorkflowVm } from "./ThreadVmWorkflowAccess.ts";
import { claudeVmGatewayReady } from "../jobs/WorkflowVmClaude.ts";
import type { RelayInternalError, RelayTenancyNotFoundError } from "@t3tools/contracts/relay";
import type { RelayDb } from "../db.ts";
import type { LinearWorkflowConfiguration } from "../Config.ts";
import type { RepositoryWorkflowJob } from "@t3tools/contracts/workflows";
import { tenancyNotFound } from "../http/tenancyErrors.ts";
import { logThreadMoveMilestone } from "./ThreadMoveMilestone.ts";
import {
  isWorkflowSourceBlocker,
  lockOriginalAuthority,
} from "../workflowEvents/OriginalAuthority.ts";

interface ProvisionCompute {
  readonly create: (
    input: ThreadVmCreateInput,
    templateId?: string,
  ) => Effect.Effect<ThreadVmCreated, ThreadVmComputeError>;
  readonly recoverIngress: (
    sandboxId: string,
    identity: ThreadVmKnownIdentity,
  ) => Effect.Effect<ThreadVmCreated, ThreadVmComputeError>;
  readonly findOperation: (
    operationId: string,
  ) => Effect.Effect<ReadonlyArray<ObservedVm>, ThreadVmComputeError>;
}
interface ObservedVm {
  readonly sandboxId: string;
  readonly metadata: Record<string, string>;
}

/** Creates an inert runner only. Enrollment and execution wait for a durable private connection. */
export function makeThreadVmProvisionWorker(
  sql: PgClient,
  compute: ProvisionCompute,
  templateId: string,
  hostId: string,
  verifyTemplate: Effect.Effect<void, ThreadVmComputeError> = Effect.void,
  workflow?: {
    readonly enabled: boolean;
    readonly buildId: string;
    readonly linearWorkflow?: LinearWorkflowConfiguration;
    readonly verifyTemplate: (
      templateId: string,
      buildId: string,
    ) => Effect.Effect<void, ThreadVmComputeError>;
  },
) {
  const store = makeThreadVmProvisionStore(sql);
  const allocations = makeThreadVmAllocationStore(sql);
  const verifiedWorkflowBuild = workflow?.enabled
    ? { templateRef: templateId, buildId: workflow.buildId }
    : undefined;
  const runOne = Effect.fn("relay.thread_vm_provision.run_one")(function* () {
    const claimId = yield* (yield* Crypto.Crypto).randomUUIDv4;
    yield* makeThreadVmCapacityStore(sql).admitNext(
      hostId,
      workflow
        ? {
            workflowEnabled: workflow.enabled,
            ...(workflow.linearWorkflow ? { linearWorkflow: workflow.linearWorkflow } : {}),
          }
        : "personal",
    );
    const row = yield* store.claim(claimId, hostId, workflow !== undefined, verifiedWorkflowBuild);
    if (!row) return false;
    const claim = { allocationId: row.allocationId, claimId };
    if (row.phase === "pending" && row.allocationState === "deleting") {
      yield* store.cancelUnstarted(claim);
      return true;
    }
    const reconcile = Effect.gen(function* () {
      const allocation = yield* allocations.getAny(row.allocationId);
      if (!allocation || allocation.resourceKind !== row.resourceKind) return;
      const ownerAccess = <A, E, R>(
        effect: Effect.Effect<A, E, R>,
      ): Effect.Effect<A, E | RelayInternalError | RelayTenancyNotFoundError, R | RelayDb> =>
        allocation.resourceKind === "organization_workflow"
          ? withPreparingWorkflowVm(sql, row, () => effect)
          : withPrivateThreadOwnerAccess(
              row.threadId,
              "read",
              allocation.ownerUserId,
              () => effect,
            );
      const finish = Effect.fnUntraced(function* (created: ThreadVmCreated) {
        const known = yield* store.recordObserved({ ...claim, computeRef: created.sandboxId });
        const discard = Effect.gen(function* () {
          yield* store.cancelKnown({ ...claim, computeRef: created.sandboxId });
          yield* store.recordCreated({ ...claim, computeRef: created.sandboxId });
        });
        if (known.allocationState === "deleting") {
          yield* discard;
          return;
        }
        const identity = {
          allocationId: known.allocationId,
          operationId: known.operationId,
          threadId: known.threadId,
          generation: known.generation,
          templateId: known.templateId,
        };
        const recovery = { ...claim, computeRef: created.sandboxId, hostId };
        const noAccess = row.workflowSnapshot
          ? store.defer({ ...claim, errorCode: "compute_unavailable" })
          : discard;
        const admitted = yield* ownerAccess(
          created.trafficAccessToken
            ? store.admitIngressRecovery(recovery)
            : store.beginIngressRecovery(recovery),
        ).pipe(
          Effect.as(true),
          Effect.catchTag("RelayTenancyNotFoundError", () => noAccess.pipe(Effect.as(false))),
        );
        if (!admitted) return;
        const connected = created.trafficAccessToken
          ? created
          : yield* compute
              .recoverIngress(created.sandboxId, identity)
              .pipe(
                Effect.tapError((error) =>
                  error.connectUncertain === false
                    ? store.settleIngressRecovery(recovery)
                    : Effect.void,
                ),
              );
        if (!created.trafficAccessToken && connected.sandboxId === created.sandboxId)
          yield* store.settleIngressRecovery(recovery);
        if (connected.sandboxId !== created.sandboxId || !connected.trafficAccessToken) {
          yield* store.defer({ ...claim, errorCode: "identity_conflict" });
          return;
        }
        const sealedTrafficAccessToken = yield* sealThreadVmTrafficAccessToken(
          { ...identity, computeRef: created.sandboxId },
          connected.trafficAccessToken,
        );
        // Access, claim and capacity may change while connect is in flight.
        // Cancellation records the known ID for cleanup without starting enrollment.
        yield* ownerAccess(
          Effect.gen(function* () {
            yield* store.admitIngressRecovery({ ...claim, computeRef: created.sandboxId, hostId });
            yield* store.recordCreated({
              ...claim,
              computeRef: created.sandboxId,
              sealedTrafficAccessToken,
            });
          }),
        ).pipe(
          Effect.catchTag("RelayTenancyNotFoundError", () => noAccess),
          Effect.catchTag("ThreadVmProvisionConflict", (error) =>
            Effect.gen(function* () {
              const current = yield* store.get(claim.allocationId, row.resourceKind);
              if (
                current?.claimId === claimId &&
                current.phase === "creating" &&
                current.computeRef === created.sandboxId &&
                current.allocationState === "deleting"
              )
                return yield* discard;
              return yield* error;
            }),
          ),
        );
      });
      if (row.phase === "pending") {
        // Base-image availability concerns a new dispatch only; a known or
        // uncertain existing VM must reconcile using its own immutable image.
        const snapshot = row.workflowSnapshot;
        if (snapshot && !workflow?.enabled) {
          yield* store.returnWorkflowReservation({ ...claim, errorCode: "workflow_disabled" });
          return;
        }
        if (
          snapshot &&
          verifiedWorkflowBuild &&
          (row.templateId !== verifiedWorkflowBuild.templateRef ||
            snapshot.templateBuildId !== verifiedWorkflowBuild.buildId)
        ) {
          yield* store.rejectUnstarted({ ...claim, errorCode: "workflow_template_stale" });
          return;
        }
        if (snapshot && workflow) {
          const verified = yield* workflow
            .verifyTemplate(row.templateId, snapshot.templateBuildId)
            .pipe(Effect.result);
          if (verified._tag === "Failure") {
            yield* store.returnWorkflowReservation({
              ...claim,
              errorCode: "workflow_template_unverified",
            });
            return;
          }
        } else {
          const verified = yield* Effect.result(verifyTemplate);
          if (verified._tag === "Failure") {
            if (
              verified.failure.runnerBuildMismatch &&
              (yield* store.rejectUnstarted({ ...claim, errorCode: "move_runner_build_mismatch" }))
            )
              return;
            return yield* verified.failure;
          }
        }
        const selectedTemplate = snapshot ? row.templateId : templateId;
        const begin = snapshot
          ? sql.withTransaction(
              Effect.gen(function* () {
                const [hint] = yield* sql<{
                  jobId: string;
                  organizationId: string;
                  repositoryId: string;
                  record: RepositoryWorkflowJob;
                }>`SELECT j.job_id AS "jobId",j.organization_id AS "organizationId",
                  j.repository_id AS "repositoryId",j.record
                FROM relay_thread_placements t JOIN relay_workflow_jobs j ON j.job_id=t.workflow_job_id
                  AND j.organization_id=t.organization_id AND j.repository_id=t.repository_id
                WHERE t.thread_id=${row.threadId} AND t.operation_id=${row.operationId}`;
                if (!hint) return yield* tenancyNotFound("thread_not_found");
                const sourceBlocker =
                  hint.record.origin?.kind === "automation"
                    ? yield* lockOriginalAuthority(hint).pipe(
                        Effect.as(null),
                        Effect.catchTag("WorkflowQueued", (reason) =>
                          Effect.succeed(
                            isWorkflowSourceBlocker(reason.code)
                              ? reason.code
                              : ("source_unavailable" as const),
                          ),
                        ),
                      )
                    : null;
                return yield* withPreparingWorkflowVm(sql, row, (scope) =>
                  Effect.gen(function* () {
                    if (
                      scope.workflowJobId !== hint.jobId ||
                      scope.organizationId !== hint.organizationId ||
                      scope.repositoryId !== hint.repositoryId
                    )
                      return yield* tenancyNotFound("thread_not_found");
                    if (sourceBlocker) {
                      yield* store.returnWorkflowReservation({
                        ...claim,
                        errorCode: sourceBlocker,
                      });
                      return false;
                    }
                    const [codex] = yield* sql`SELECT connection_id FROM relay_codex_vm_connections
                      WHERE organization_id=${scope.organizationId} AND connection_id=${scope.codexConnectionId}
                        AND status='connected' AND (refresh_started_at IS NULL
                          OR refresh_started_at::timestamptz > clock_timestamp()-interval '6 seconds') FOR SHARE`;
                    if (!codex) {
                      yield* store.returnWorkflowReservation({
                        ...claim,
                        errorCode: "workflow_codex_unavailable",
                      });
                      return false;
                    }
                    if (
                      scope.claude &&
                      !(yield* claudeVmGatewayReady(sql, scope.organizationId, true))
                    ) {
                      yield* store.returnWorkflowReservation({
                        ...claim,
                        errorCode: "workflow_claude_unavailable",
                      });
                      return false;
                    }
                    yield* store.beginCreate({ ...claim, templateId: selectedTemplate });
                    return true;
                  }),
                );
              }),
            )
          : ownerAccess(store.beginCreate({ ...claim, templateId: selectedTemplate })).pipe(
              Effect.as(true),
            );
        // A lost reply or expired worker claim must never repeat creation.
        const admitted = yield* begin.pipe(
          Effect.catchTag("RelayTenancyNotFoundError", () =>
            (snapshot
              ? store.defer({ ...claim, errorCode: "compute_unavailable" })
              : store.rejectUnstarted(claim)
            ).pipe(Effect.as(false)),
          ),
        );
        if (!admitted) return;
        const milestone = (name: "vm_create_started" | "vm_created") =>
          row.resourceKind === "personal"
            ? logThreadMoveMilestone(name, { operationId: row.operationId })
            : Effect.void;
        yield* milestone("vm_create_started");
        yield* compute
          .create(
            {
              allocationId: row.allocationId,
              operationId: row.operationId,
              threadId: row.threadId,
              generation: row.generation,
              environment: {},
            },
            selectedTemplate,
          )
          .pipe(
            Effect.catchTag("ThreadVmComputeError", (error) => {
              if (!error.createRejected) return Effect.fail(error);
              return store
                .rejectCreate(
                  {
                    allocationId: row.allocationId,
                    operationId: row.operationId,
                    generation: row.generation,
                    threadId: row.threadId,
                    resourceKind: row.resourceKind,
                  },
                  error.createRejectionReason === "memory_unavailable"
                    ? "create_memory_unavailable"
                    : "create_rejected",
                )
                .pipe(
                  Effect.flatMap((settled) =>
                    settled ? Effect.succeed(null) : Effect.fail(error),
                  ),
                );
            }),
            Effect.flatMap((created) =>
              created
                ? finish(created).pipe(Effect.tap(() => milestone("vm_created")))
                : Effect.void,
            ),
            Effect.onInterrupt(() =>
              store
                .markCreateUnconfirmed(claim)
                .pipe(Effect.interruptible, Effect.timeout("5 seconds"), Effect.ignore),
            ),
          );
        return;
      }
      const isThisVm = (vm: ObservedVm) =>
        vm.metadata["launchpad.managed"] === "thread-vm-v1" &&
        vm.metadata["launchpad.allocation_id"] === row.allocationId &&
        vm.metadata["launchpad.thread_id"] === row.threadId &&
        vm.metadata["launchpad.generation"] === String(row.generation) &&
        vm.metadata["launchpad.operation_id"] === row.operationId;
      if (row.computeRef) {
        if (row.ingressRecoveryClaimId !== null) {
          const observed = yield* compute.findOperation(row.operationId);
          if (observed.some((vm) => vm.sandboxId !== row.computeRef || !isThisVm(vm))) {
            yield* store.defer({ ...claim, errorCode: "identity_conflict" });
            return;
          }
          yield* store.settleIngressRecovery({
            allocationId: row.allocationId,
            claimId: row.ingressRecoveryClaimId,
            computeRef: row.computeRef,
          });
        }
        yield* finish({ sandboxId: row.computeRef });
        return;
      }
      const absenceIsFinal = yield* store.createWindowClosed(row.allocationId);
      const matches = yield* compute.findOperation(row.operationId);
      if (matches.length === 0 && absenceIsFinal) {
        if (row.allocationState === "deleting") {
          yield* store.cancelAbsentCreate(claim);
          return;
        }
        if (yield* store.rejectCreate(row)) return;
      }
      const found = matches[0];
      if (matches.length !== 1 || !found || !isThisVm(found)) {
        yield* store.defer({
          ...claim,
          errorCode: matches.length === 0 ? "create_uncertain" : "identity_conflict",
        });
        return;
      }
      yield* finish({ sandboxId: found.sandboxId });
    });
    yield* reconcile.pipe(
      Effect.catchTags({
        ThreadVmComputeError: () => store.defer({ ...claim, errorCode: "compute_unavailable" }),
        ThreadVmIngressTokenUnavailable: () =>
          store.defer({ ...claim, errorCode: "compute_unavailable" }),
        RelayInternalError: () => store.defer({ ...claim, errorCode: "compute_unavailable" }),
      }),
      Effect.catchTag("ThreadVmProvisionConflict", () => Effect.void),
    );
    return true;
  });
  return { runOne };
}

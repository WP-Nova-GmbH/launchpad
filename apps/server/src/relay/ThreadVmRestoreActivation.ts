import { ThreadId } from "@t3tools/contracts";
import * as NodeCrypto from "node:crypto";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import { ServerSecretStore } from "../auth/ServerSecretStore.ts";
import { ServerConfig } from "../config.ts";
import { ServerEnvironmentIdentity } from "../environment/ServerEnvironment.ts";
import { assertThreadTransferRuntime } from "../persistence/ThreadTransferRuntime.ts";
import { makeThreadExecutionFence } from "../persistence/ThreadExecutionFence.ts";
import { readInstalledThreadVm } from "./ThreadVmEnrollment.ts";
import { makeExecutorRelayApiClient } from "./executorRelayClient.ts";
import {
  assertThreadTransferProbeCheckpoint,
  prepareThreadTransfer,
} from "./ThreadTransferReadiness.ts";
import { inspectVmWorkloads, withSealedVmWorkloads } from "../vmWorkload.ts";
import { VmWorkloadTracking } from "../vmWorkloadCommand.ts";
import { configureThreadVmRepository } from "./ThreadVmRepositoryBinding.ts";
import { assertWorkflowVmRestoreReady } from "./ThreadVmWorkflowRestore.ts";
import { make as makeWorkflowRunStore } from "../jobs/WorkflowRunStore.ts";
import {
  readThreadVmRestoreState,
  encodeThreadVmRestoreState,
  THREAD_VM_RESTORE_STATE_SECRET,
} from "./ThreadVmRestoreInstall.ts";
export class ThreadVmRestoreActivationError extends Schema.TaggedError<ThreadVmRestoreActivationError>()(
  "ThreadVmRestoreActivationError",
  {},
) {
  override get message() {
    return "The restored VM is waiting for its setup to be verified and its ownership to be confirmed.";
  }
}
/** Only the server coordinator runs readiness. Uncertain setup is never replayed,
 * a missing native conversation never falls back to a fresh one, and relay
 * acknowledgement precedes local queue activation. */
export const activateRestoredThreadVm = Effect.fn("ThreadVmRestoreActivation.activate")(
  function* (threadId: string) {
    const vm = yield* readInstalledThreadVm();
    if (!vm || vm.scope.threadId !== threadId || vm.scope.generation <= 1) return false;
    const state = yield* readThreadVmRestoreState();
    if (!state) return false;
    const receipt = state.receipt,
      sql = yield* SqlClient.SqlClient,
      fences = makeThreadExecutionFence(sql),
      owner = yield* fences.get(threadId);
    const workflow = state.recovery.workflow;
    if (
      !owner ||
      !["active", "frozen"].includes(owner.phase) ||
      owner.operationId !== vm.operationId
    )
      return false;
    if (
      receipt.environmentId !== vm.environmentId ||
      receipt.operationId !== vm.operationId ||
      receipt.scope.allocationId !== vm.scope.allocationId ||
      receipt.scope.threadId !== threadId ||
      receipt.scope.repositoryId !== vm.scope.repositoryId ||
      receipt.scope.generation !== vm.scope.generation ||
      owner.environmentId !== vm.environmentId ||
      owner.generation !== vm.scope.generation ||
      owner.projectId !== receipt.projectId ||
      owner.relayUrl !== vm.relayUrl ||
      vm.environmentId !== (yield* (yield* ServerEnvironmentIdentity).getEnvironmentId)
    )
      return yield* new ThreadVmRestoreActivationError();
    const warm = !state.recovery.reset && (yield* VmWorkloadTracking);
    if (workflow && !warm) return yield* new ThreadVmRestoreActivationError();
    const reopen = Effect.gen(function* () {
      if (!warm) return;
      const inventory = yield* inspectVmWorkloads({ type: "inspect" });
      if (inventory.sealedBy === null) return;
      const operation = NodeCrypto.createHash("sha256")
        .update(vm.operationId)
        .digest("hex")
        .slice(0, 32);
      if (inventory.sealedBy !== operation || !inventory.stopped)
        return yield* new ThreadVmRestoreActivationError();
      yield* inspectVmWorkloads({
        type: "reopen",
        bootId: inventory.bootId,
        operationId: vm.operationId,
      });
    });
    if (state.phase === "activated" && owner.phase === "active") {
      yield* reopen;
      return false;
    }
    // Activation acknowledgement already includes Git setup; the gate may have
    // reopened before a crash left the local ownership fence frozen.
    if (owner.phase === "frozen" && state.phase !== "activated") {
      const configureGit = configureThreadVmRepository(owner, receipt.checkoutPath, "import");
      yield* warm ? withSealedVmWorkloads(vm.operationId, configureGit) : configureGit;
    }
    const secrets = yield* ServerSecretStore;
    const { stateDir } = yield* ServerConfig;
    if (state.phase === "installed") {
      if (owner.phase !== "frozen") return yield* new ThreadVmRestoreActivationError();
      if (workflow) {
        yield* withSealedVmWorkloads(
          vm.operationId,
          assertWorkflowVmRestoreReady(state.recovery, receipt.manifestSha256),
        );
      } else {
        const readiness = prepareThreadTransfer({
          threadId: ThreadId.make(threadId),
          operationId: vm.operationId,
          generation: vm.scope.generation,
          manifestSha256: receipt.manifestSha256,
          stateDir,
        });
        yield* warm ? withSealedVmWorkloads(vm.operationId, readiness) : readiness;
      }
      yield* secrets.set(
        THREAD_VM_RESTORE_STATE_SECRET,
        new TextEncoder().encode(yield* encodeThreadVmRestoreState({ ...state, phase: "ready" })),
      );
    }
    if (owner.phase === "frozen") {
      if (workflow) yield* assertWorkflowVmRestoreReady(state.recovery, receipt.manifestSha256);
      else {
        yield* assertThreadTransferRuntime(sql, vm.operationId);
        yield* assertThreadTransferProbeCheckpoint({ operationId: vm.operationId, stateDir });
      }
    }
    const client = yield* makeExecutorRelayApiClient({
      url: vm.relayUrl,
      issuer: vm.relayIssuer,
      environmentCredential: vm.environmentCredential,
    });
    const confirmation = yield* client.threadEnvironment
      .confirmRestoreActivation({
        params: { environmentId: vm.environmentId, threadId: ThreadId.make(threadId) },
        payload: receipt,
      })
      .pipe(Effect.timeout("15 seconds"));
    if (!confirmation.ready) return false;
    // Persist acknowledgement before opening execution: a crash cannot leave
    // an active provider runtime looking like an unfinished import on restart.
    yield* secrets.set(
      THREAD_VM_RESTORE_STATE_SECRET,
      new TextEncoder().encode(yield* encodeThreadVmRestoreState({ ...state, phase: "activated" })),
    );
    yield* reopen;
    if (owner.phase === "frozen")
      yield* sql.withTransaction(
        Effect.gen(function* () {
          yield* fences.activate({
            threadId,
            generation: vm.scope.generation,
            operationId: vm.operationId,
            ...(workflow ? { workflowCheckpoint: workflow.checkpoint } : {}),
            ...(workflow?.publishing ? { publishing: workflow.publishing } : {}),
          });
          if (workflow)
            yield* (yield* makeWorkflowRunStore).republishRestoredCheckpoint(
              workflow.binding,
              workflow.checkpoint.publicationRevision,
              workflow.latestPublicationRevision ?? workflow.publishing?.latestPublicationRevision,
            );
        }),
      );
    return true;
  },
  Effect.mapError(() => new ThreadVmRestoreActivationError()),
);

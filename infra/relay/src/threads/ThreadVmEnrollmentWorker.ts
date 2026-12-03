import { makeThreadVmResetEnrollmentStore } from "./ThreadVmResetEnrollmentStore.ts";
import { makeThreadVmRestoreEnrollmentStore } from "./ThreadVmRestoreEnrollmentStore.ts";
import type { PgClient } from "@effect/sql-pg/PgClient";
import { ThreadId } from "@t3tools/contracts";
import {
  RelayRepositoryId,
  type RelayThreadVmBootstrap,
  type RelayThreadVmEnrollmentReceipt,
} from "@t3tools/contracts/relay";
import {
  GIT_BACKED_WORKSPACE_TRANSFER_FORMAT,
  THIN_WORKSPACE_TRANSFER_FORMAT,
} from "@t3tools/shared/threadTransferEncoding";
import * as Crypto from "effect/Crypto";
import * as Effect from "effect/Effect";
import { withPrivateThreadOwnerAccess } from "../http/privateThreadAccess.ts";
import type { ThreadVmComputeError } from "../machines/E2BThreadVmCompute.ts";
import { makeThreadVmAllocationStore } from "./ThreadVmAllocationStore.ts";
import {
  makeThreadVmEnrollmentStore,
  ThreadVmEnrollmentInvalid,
} from "./ThreadVmEnrollmentStore.ts";
import { makeThreadVmMoveDestinationStore } from "./ThreadVmMoveDestinationStore.ts";
import { makeThreadVmProvisionStore } from "./ThreadVmProvisionStore.ts";
import { makeThreadPlacementStore } from "./ThreadPlacementStore.ts";

type Deliver = (
  sandboxId: string,
  input: RelayThreadVmBootstrap,
  workflow?: boolean,
  workflowRunnerTemplateRef?: string,
) => Effect.Effect<RelayThreadVmEnrollmentReceipt, ThreadVmComputeError>;
/** Retries only the immutable enrollment, never VM creation or execution activation. */
export function makeThreadVmEnrollmentWorker(
  sql: PgClient,
  deliver: Deliver,
  relay: { url: string; issuer: string },
  hostId: string,
  includeWorkflow = false,
) {
  const provisions = makeThreadVmProvisionStore(sql);
  const enrollments = makeThreadVmEnrollmentStore(sql);
  const restores = makeThreadVmRestoreEnrollmentStore(sql);
  const runOne = Effect.fn("relay.thread_vm_enrollment.run_one")(function* () {
    const claimId = yield* (yield* Crypto.Crypto).randomUUIDv4;
    const row = yield* provisions.claimEnrollment(claimId, hostId, includeWorkflow);
    if (!row) return false;
    const claim = { allocationId: row.allocationId, claimId };
    const attempt = Effect.gen(function* () {
      const allocation = yield* makeThreadVmAllocationStore(sql).getAny(row.allocationId);
      if (!allocation || allocation.resourceKind !== row.resourceKind || !row.computeRef)
        return yield* new ThreadVmEnrollmentInvalid();
      if (allocation.resourceKind === "organization_workflow") {
        const { bootstrap, runnerTemplateRef } = yield* restores.withWorkflowEnrollment(
          row,
          (scope) =>
            Effect.gen(function* () {
              return {
                runnerTemplateRef: scope.runnerTemplateRef,
                bootstrap: {
                  version: 1 as const,
                  ...(scope.restore ? { restore: scope.restore } : {}),
                  operationId: row.operationId,
                  templateId: row.templateId,
                  scope: {
                    allocationId: row.allocationId,
                    threadId: ThreadId.make(row.threadId),
                    repositoryId: RelayRepositoryId.make(scope.repositoryId),
                    generation: row.generation,
                  },
                  relayUrl: relay.url,
                  relayIssuer: relay.issuer,
                  seed: yield* enrollments.prepare(row),
                },
              };
            }),
        );
        const receipt = yield* deliver(row.computeRef, bootstrap, true, runnerTemplateRef);
        yield* restores.withWorkflowEnrollment(row, (scope) =>
          Effect.gen(function* () {
            yield* provisions.finishEnrollment({ ...claim, receipt });
            if (scope.restore) {
              if (!(yield* restores.assigned(receipt)))
                return yield* new ThreadVmEnrollmentInvalid();
            } else {
              yield* makeThreadPlacementStore(sql).assignWorkflow({
                ...row,
                workflowJobId: scope.workflowJobId,
                environmentId: receipt.environmentId,
              });
            }
          }),
        );
        return;
      }
      const bootstrap = yield* withPrivateThreadOwnerAccess(
        row.threadId,
        "read",
        allocation.ownerUserId,
        (placement) =>
          Effect.gen(function* () {
            const seed = yield* enrollments.prepare(row);
            const restoring = yield* restores.requested(row);
            // The source offer is immutable, including across enrollment retries and upgrades.
            const [offer] = yield* sql<{ gitBacked: boolean; thin: boolean }>`SELECT
                m.source_formats_json ? ${GIT_BACKED_WORKSPACE_TRANSFER_FORMAT} AS "gitBacked",
                m.source_formats_json ? ${THIN_WORKSPACE_TRANSFER_FORMAT} AS thin
              FROM relay_thread_moves m JOIN relay_thread_vm_move_destinations d USING(operation_id)
              WHERE m.operation_id=${row.operationId} AND d.allocation_id=${row.allocationId}`;
            return {
              version: 1 as const,
              ...(offer?.gitBacked ? { moveGitBackedWorkspace: true as const } : {}),
              ...(offer?.thin ? { moveThinWorkspace: true as const } : {}),
              ...(restoring ? { restore: true as const } : {}),
              operationId: row.operationId,
              templateId: row.templateId,
              scope: {
                allocationId: row.allocationId,
                threadId: ThreadId.make(row.threadId),
                repositoryId: placement.repositoryId,
                generation: row.generation,
              },
              relayUrl: relay.url,
              relayIssuer: relay.issuer,
              seed,
            };
          }),
      );
      // Never hold access or placement locks across a network round trip. The signed
      // exchange and the final receipt each recheck current owner access themselves.
      const receipt = yield* deliver(row.computeRef, bootstrap);
      yield* withPrivateThreadOwnerAccess(row.threadId, "read", allocation.ownerUserId, () =>
        provisions
          .finishEnrollment({ ...claim, receipt })
          .pipe(
            Effect.andThen(makeThreadVmMoveDestinationStore(sql).assigned(receipt)),
            Effect.andThen(restores.assigned(receipt)),
            Effect.andThen(makeThreadVmResetEnrollmentStore(sql).assigned(receipt)),
          ),
      );
    });
    const defer = (
      errorCode:
        | "enrollment_unconfirmed"
        | "enrollment_access_denied"
        | "enrollment_build_mismatch",
    ) =>
      provisions
        .deferEnrollment({ ...claim, errorCode })
        .pipe(Effect.catchTag("ThreadVmProvisionConflict", () => Effect.void));
    yield* attempt.pipe(
      Effect.catchTags({
        RelayTenancyNotFoundError: () => defer("enrollment_access_denied"),
        ThreadVmEnrollmentInvalid: () => defer("enrollment_unconfirmed"),
        ThreadVmComputeError: (error) =>
          defer(
            error.operation === "verify runner"
              ? "enrollment_build_mismatch"
              : "enrollment_unconfirmed",
          ),
        SecretBoxError: () => defer("enrollment_unconfirmed"),
        PlatformError: () => defer("enrollment_unconfirmed"),
        RelayInternalError: () => defer("enrollment_unconfirmed"),
        ThreadVmProvisionConflict: () => Effect.void,
        ThreadPlacementConflict: () => defer("enrollment_unconfirmed"),
      }),
    );
    return true;
  });
  return { runOne };
}

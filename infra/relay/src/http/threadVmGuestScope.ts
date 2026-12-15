import { RelayEnvironmentPrincipal } from "@t3tools/contracts/relay";
import * as Effect from "effect/Effect";
import { RelayDb } from "../db.ts";
import { readPendingThreadVmProviderAuth } from "../threads/ThreadVmPendingProviderAuth.ts";
import { authorizeThreadEnvironment } from "./ThreadEnvironmentApi.ts";
import { withPrivateThreadOwnerAccess } from "./privateThreadAccess.ts";
import { tenancyNotFound } from "./tenancyErrors.ts";

export type ThreadVmGuestRequest = {
  readonly threadId: string;
  readonly environmentId: string;
  readonly generation: number;
};

export interface ThreadVmGuestIdentity {
  readonly allocationId: string;
  readonly environmentId: string;
  readonly generation: number;
  readonly threadId: string;
  readonly organizationId: string;
}

export const requireThreadVmPrincipal = Effect.fnUntraced(function* (input: ThreadVmGuestRequest) {
  const principal = yield* RelayEnvironmentPrincipal;
  if (
    !principal.threadVm ||
    principal.environmentId !== input.environmentId ||
    principal.threadVm.threadId !== input.threadId ||
    principal.threadVm.generation !== input.generation
  )
    return yield* tenancyNotFound("thread_not_found");
  return { ...principal, threadVm: principal.threadVm };
});

export const withPrivateThreadVmGuest = <A, E, R>(
  input: ThreadVmGuestRequest,
  allocationId: string,
  use: (identity: ThreadVmGuestIdentity) => Effect.Effect<A, E, R>,
) =>
  Effect.gen(function* () {
    const sql = (yield* RelayDb).$client;
    const [owner] = yield* sql<{
      userId: string;
    }>`SELECT owner_user_id AS "userId" FROM relay_thread_placements WHERE thread_id=${input.threadId}`;
    if (!owner) return yield* tenancyNotFound("thread_not_found");
    return yield* withPrivateThreadOwnerAccess(input.threadId, "read", owner.userId, (placement) =>
      Effect.gen(function* () {
        yield* authorizeThreadEnvironment(input, placement, true);
        const [running] =
          yield* sql`SELECT 1 FROM relay_thread_vm_allocations WHERE allocation_id=${allocationId}
        AND organization_id=${placement.organizationId} AND owner_user_id=${owner.userId} AND state='running' AND deleted_at IS NULL FOR SHARE`;
        if (!running) return yield* tenancyNotFound("thread_not_found");
        const pending = yield* readPendingThreadVmProviderAuth(sql, input.threadId);
        const exactPending =
          pending?.binding.allocationId === allocationId &&
          pending.binding.environmentId === input.environmentId &&
          pending.binding.generation === input.generation;
        if (!exactPending) {
          if (
            placement.environmentId !== input.environmentId ||
            placement.generation !== input.generation ||
            placement.operationId !== null
          )
            return yield* tenancyNotFound("thread_not_found");
          const ready =
            yield* sql`SELECT 1 FROM relay_thread_vm_ready WHERE allocation_id=${allocationId}
          AND environment_id=${input.environmentId} AND generation=${input.generation} AND phase='ready'`;
          if (!ready.length) return yield* tenancyNotFound("thread_not_found");
        }
        return yield* use({
          ...input,
          allocationId,
          organizationId: placement.organizationId,
        });
      }),
    );
  });

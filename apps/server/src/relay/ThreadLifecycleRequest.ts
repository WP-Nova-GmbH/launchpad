import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import type { makeExecutorRelayApiClient } from "./executorRelayClient.ts";
import type { ThreadHistoryOwner } from "./ThreadHistorySync.ts";

export type ThreadLifecycleClientFor<E, R> = (
  owner: ThreadHistoryOwner,
) => Effect.Effect<Effect.Success<ReturnType<typeof makeExecutorRelayApiClient>>, E, R>;

export const threadOwnerParams = (owner: ThreadHistoryOwner) => ({
  environmentId: EnvironmentId.make(owner.environmentId),
  threadId: ThreadId.make(owner.threadId),
});

export function withRelayConfirmation<Failure>(errorFor: (owner: ThreadHistoryOwner) => Failure) {
  return <A, E, R>(request: Effect.Effect<A, E, R>, owner: ThreadHistoryOwner) =>
    request.pipe(
      Effect.timeout("15 seconds"),
      Effect.mapError(() => errorFor(owner)),
    );
}

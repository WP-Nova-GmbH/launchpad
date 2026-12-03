import type { RelayThreadVmPause, RelayThreadVmWorkflowCheckpoint } from "@t3tools/contracts/relay";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import {
  threadOwnerParams,
  withRelayConfirmation,
  type ThreadLifecycleClientFor,
} from "./ThreadLifecycleRequest.ts";
import type { ThreadHistoryOwner } from "./ThreadHistorySync.ts";

export class ThreadPauseError extends Schema.TaggedError<ThreadPauseError>()("ThreadPauseError", {
  threadId: Schema.String,
  detail: Schema.String,
}) {}
interface PauseFreezeReceipt {
  operationId: string;
  nativeCheckpointOperationId: string | null;
  workflowCheckpoint?: RelayThreadVmWorkflowCheckpoint;
  sourceSequence?: number;
  bootId: string;
  sealEpoch: number;
}
export interface ThreadPauseTransport {
  readonly cancel: (
    owner: ThreadHistoryOwner,
    input: { operationId: string; nativePauseFallback?: true },
  ) => Effect.Effect<RelayThreadVmPause, ThreadPauseError>;
  readonly activate: (
    owner: ThreadHistoryOwner,
    input: { operationId: string },
  ) => Effect.Effect<RelayThreadVmPause, ThreadPauseError>;
  readonly get: (
    owner: ThreadHistoryOwner,
  ) => Effect.Effect<RelayThreadVmPause | null, ThreadPauseError>;
  readonly freeze: (
    owner: ThreadHistoryOwner,
    input: PauseFreezeReceipt,
  ) => Effect.Effect<RelayThreadVmPause, ThreadPauseError>;
}
export function makeThreadPauseTransport<E, R>(clientFor: ThreadLifecycleClientFor<E, R>) {
  const confirm = withRelayConfirmation(
    (owner) =>
      new ThreadPauseError({
        threadId: owner.threadId,
        detail: "VM pause is waiting for confirmation that its recovery copy is kept.",
      }),
  );
  const get = Effect.fn("ThreadPauseTransport.get")(function* (owner: ThreadHistoryOwner) {
    const client = yield* clientFor(owner);
    return yield* client.threadEnvironment.getPause({
      params: threadOwnerParams(owner),
      payload: { generation: owner.generation },
    });
  }, confirm);
  const freeze = Effect.fn("ThreadPauseTransport.freeze")(function* (
    owner: ThreadHistoryOwner,
    input: PauseFreezeReceipt,
  ) {
    const client = yield* clientFor(owner);
    return yield* client.threadEnvironment.freezePause({
      params: threadOwnerParams(owner),
      payload: { generation: owner.generation, ...input },
    });
  }, confirm);
  const activate = Effect.fn("ThreadPauseTransport.activate")(function* (
    owner: ThreadHistoryOwner,
    input: { operationId: string },
  ) {
    const client = yield* clientFor(owner);
    return yield* client.threadEnvironment.confirmPauseActivation({
      params: threadOwnerParams(owner),
      payload: { generation: owner.generation, ...input },
    });
  }, confirm);
  const cancel = Effect.fn("ThreadPauseTransport.cancel")(function* (
    owner: ThreadHistoryOwner,
    input: { operationId: string; nativePauseFallback?: true },
  ) {
    const client = yield* clientFor(owner);
    return yield* client.threadEnvironment.cancelPause({
      params: threadOwnerParams(owner),
      payload: { generation: owner.generation, ...input },
    });
  }, confirm);
  return { get, freeze, activate, cancel };
}

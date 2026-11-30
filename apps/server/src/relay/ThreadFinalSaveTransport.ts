import type { RelayThreadVmFinalSave } from "@t3tools/contracts/relay";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import {
  threadOwnerParams,
  withRelayConfirmation,
  type ThreadLifecycleClientFor,
} from "./ThreadLifecycleRequest.ts";
import type { ThreadHistoryOwner } from "./ThreadHistorySync.ts";

export class ThreadFinalSaveError extends Schema.TaggedError<ThreadFinalSaveError>()(
  "ThreadFinalSaveError",
  {
    threadId: Schema.String,
    detail: Schema.String,
  },
) {}
export interface ThreadFinalSaveTransport {
  readonly activate: (
    owner: ThreadHistoryOwner,
    input: { operationId: string },
  ) => Effect.Effect<RelayThreadVmFinalSave, ThreadFinalSaveError>;
  readonly cancel: (
    owner: ThreadHistoryOwner,
    input: { operationId: string },
  ) => Effect.Effect<RelayThreadVmFinalSave, ThreadFinalSaveError>;
  readonly get: (
    owner: ThreadHistoryOwner,
  ) => Effect.Effect<RelayThreadVmFinalSave | null, ThreadFinalSaveError>;
  readonly freeze: (
    owner: ThreadHistoryOwner,
    input: {
      operationId: string;
      nativeCheckpointOperationId: string;
      bootId: string;
      sealEpoch: number;
    },
  ) => Effect.Effect<RelayThreadVmFinalSave, ThreadFinalSaveError>;
}
export function makeThreadFinalSaveTransport<E, R>(clientFor: ThreadLifecycleClientFor<E, R>) {
  const confirm = withRelayConfirmation(
    (owner) =>
      new ThreadFinalSaveError({
        threadId: owner.threadId,
        detail: "Final saving is waiting for relay confirmation. The VM is retained.",
      }),
  );
  const get = Effect.fn("ThreadFinalSaveTransport.get")(function* (owner: ThreadHistoryOwner) {
    const client = yield* clientFor(owner);
    return yield* client.threadEnvironment.getFinalSave({
      params: threadOwnerParams(owner),
      payload: { generation: owner.generation },
    });
  }, confirm);
  const freeze = Effect.fn("ThreadFinalSaveTransport.freeze")(function* (
    owner: ThreadHistoryOwner,
    input: {
      operationId: string;
      nativeCheckpointOperationId: string;
      bootId: string;
      sealEpoch: number;
    },
  ) {
    const client = yield* clientFor(owner);
    return yield* client.threadEnvironment.freezeFinalSave({
      params: threadOwnerParams(owner),
      payload: { generation: owner.generation, ...input },
    });
  }, confirm);
  const cancel = Effect.fn("ThreadFinalSaveTransport.cancel")(function* (
    owner: ThreadHistoryOwner,
    input: { operationId: string },
  ) {
    const client = yield* clientFor(owner);
    return yield* client.threadEnvironment.cancelFinalSave({
      params: threadOwnerParams(owner),
      payload: { generation: owner.generation, ...input },
    });
  }, confirm);
  const activate = Effect.fn("ThreadFinalSaveTransport.activate")(function* (
    owner: ThreadHistoryOwner,
    input: { operationId: string },
  ) {
    const client = yield* clientFor(owner);
    return yield* client.threadEnvironment.confirmFinalSaveActivation({
      params: threadOwnerParams(owner),
      payload: { generation: owner.generation, ...input },
    });
  }, confirm);
  return { get, freeze, cancel, activate };
}

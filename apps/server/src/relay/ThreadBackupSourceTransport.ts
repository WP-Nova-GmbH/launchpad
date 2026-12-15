import type { RelayThreadVmBackupSource } from "@t3tools/contracts/relay";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import {
  threadOwnerParams,
  withRelayConfirmation,
  type ThreadLifecycleClientFor,
} from "./ThreadLifecycleRequest.ts";
import type { ThreadHistoryOwner } from "./ThreadHistorySync.ts";

export class ThreadBackupSourceError extends Schema.TaggedError<ThreadBackupSourceError>()(
  "ThreadBackupSourceError",
  {
    threadId: Schema.String,
    detail: Schema.String,
  },
) {}
export interface ThreadBackupSourceTransport {
  readonly cancel: (
    owner: ThreadHistoryOwner,
    input: { operationId: string },
  ) => Effect.Effect<RelayThreadVmBackupSource, ThreadBackupSourceError>;
  readonly activate: (
    owner: ThreadHistoryOwner,
    input: { operationId: string },
  ) => Effect.Effect<RelayThreadVmBackupSource, ThreadBackupSourceError>;
  readonly get: (
    owner: ThreadHistoryOwner,
  ) => Effect.Effect<RelayThreadVmBackupSource | null, ThreadBackupSourceError>;
  readonly freeze: (
    owner: ThreadHistoryOwner,
    input: {
      operationId: string;
      nativeCheckpointOperationId: string;
      bootId: string;
      sealEpoch: number;
    },
  ) => Effect.Effect<RelayThreadVmBackupSource, ThreadBackupSourceError>;
}
export function makeThreadBackupSourceTransport<E, R>(clientFor: ThreadLifecycleClientFor<E, R>) {
  const confirm = withRelayConfirmation(
    (owner) =>
      new ThreadBackupSourceError({
        threadId: owner.threadId,
        detail: "VM backup is waiting for confirmation that its recovery copy is kept.",
      }),
  );
  const get = Effect.fn("ThreadBackupSourceTransport.get")(function* (owner: ThreadHistoryOwner) {
    const client = yield* clientFor(owner);
    return yield* client.threadEnvironment.getBackupSource({
      params: threadOwnerParams(owner),
      payload: { generation: owner.generation },
    });
  }, confirm);
  const freeze = Effect.fn("ThreadBackupSourceTransport.freeze")(function* (
    owner: ThreadHistoryOwner,
    input: {
      operationId: string;
      nativeCheckpointOperationId: string;
      bootId: string;
      sealEpoch: number;
    },
  ) {
    const client = yield* clientFor(owner);
    return yield* client.threadEnvironment.freezeBackupSource({
      params: threadOwnerParams(owner),
      payload: { generation: owner.generation, ...input },
    });
  }, confirm);
  const activate = Effect.fn("ThreadBackupSourceTransport.activate")(function* (
    owner: ThreadHistoryOwner,
    input: { operationId: string },
  ) {
    const client = yield* clientFor(owner);
    return yield* client.threadEnvironment.confirmBackupSourceActivation({
      params: threadOwnerParams(owner),
      payload: { generation: owner.generation, ...input },
    });
  }, confirm);
  const cancel = Effect.fn("ThreadBackupSourceTransport.cancel")(function* (
    owner: ThreadHistoryOwner,
    input: { operationId: string },
  ) {
    const client = yield* clientFor(owner);
    return yield* client.threadEnvironment.cancelBackupSource({
      params: threadOwnerParams(owner),
      payload: { generation: owner.generation, ...input },
    });
  }, confirm);
  return { get, freeze, activate, cancel };
}

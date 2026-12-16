import { EnvironmentId, type MessageId, ThreadId } from "@t3tools/contracts";
import {
  ClaudeVmGatewayError,
  RelayTenancyConflictError,
  RelayTenancyNotFoundError,
  type RelayThreadMove,
  type RelayThreadArtifactReceipt,
  type ThreadMoveProgressReport,
  type ThreadTransferFormats,
} from "@t3tools/contracts/relay";
import {
  THREAD_TRANSFER_GIT_BACKED_FORMATS,
  THREAD_TRANSFER_THIN_FORMATS,
  THREAD_TRANSFER_SUPPORTED_FORMATS,
} from "@t3tools/shared/threadTransferEncoding";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import type { makeExecutorRelayApiClient } from "./executorRelayClient.ts";
import type { ThreadHistoryOwner } from "./ThreadHistorySync.ts";

export class ThreadMoveError extends Schema.TaggedError<ThreadMoveError>()("ThreadMoveError", {
  threadId: Schema.String,
  detail: Schema.String,
  requiresRetry: Schema.optionalKey(Schema.Literal(true)),
}) {}

const isNotFound = Schema.is(RelayTenancyNotFoundError);
const isConflict = Schema.is(RelayTenancyConflictError);
const isClaudeGatewayRefusal = Schema.is(ClaudeVmGatewayError);
const describeReadyRejection = (error: unknown) =>
  isClaudeGatewayRefusal(error)
    ? "Claude for VMs is not connected. Ask an admin to connect it."
    : isConflict(error) && error.reason === "thread_vm_provider_unsupported"
      ? "Private VMs run only the default Codex or Claude provider. Cancel this move to keep using this thread here."
      : undefined;
const describePublishRejection = (error: unknown) =>
  isConflict(error) &&
  (error.reason === "thread_checkpoint_conflict" || error.reason === "thread_artifact_conflict")
    ? `Launchpad refused this thread’s saved copy. Retry the move, or cancel it to keep using the thread here. Trace ${error.traceId}.`
    : undefined;

export function describeThreadMoveAdmissionRejection(error: unknown): string | undefined {
  if (isNotFound(error)) {
    if (error.reason === "repository_not_found")
      return "Register this repository in Settings → Organization or ask an admin for access. Then cancel this move and try again.";
    if (error.reason === "thread_not_found")
      return "Launchpad could not access this thread. Check the source computer’s Launchpad Connect link and repository access.";
  }
  if (isConflict(error)) {
    if (error.reason === "thread_placement_changed")
      return "The thread location changed before the move could start. Check its current location before trying again.";
    if (error.reason === "thread_vm_move_cleanup_pending")
      return "Launchpad is still cleaning up the previous VM attempt. Cancel this move to keep using this thread here.";
  }
}

export type ThreadMoveOwner = ThreadHistoryOwner & { readonly operationId: string };
type RelayClient = Effect.Success<ReturnType<typeof makeExecutorRelayApiClient>>;
type Parameters = { environmentId: EnvironmentId; threadId: ThreadId; operationId: string };
type Upload = Omit<RelayThreadArtifactReceipt, "threadId" | "state">;

// Four 64 MiB chunks share the connection. Allow the relay's bounded transfer
// window rather than cancelling valid uploads before their receipts arrive.
export const THREAD_MOVE_ARTIFACT_TIMEOUT = "10 minutes";

/** Every request obtains the current environment credential. A lost reply leaves
 * the same operation in the relay and never authorizes a second local owner. */
export function makeThreadMoveTransport<E, R>(
  clientFor: (owner: ThreadHistoryOwner) => Effect.Effect<RelayClient, E, R>,
  upload: (
    owner: ThreadHistoryOwner,
    file: Upload,
    body: Stream.Stream<Uint8Array, unknown>,
  ) => Effect.Effect<
    RelayThreadArtifactReceipt,
    E | import("./ThreadCheckpointPublisher.ts").ThreadCheckpointPublishError,
    R
  >,
) {
  const fail = (threadId: string) =>
    new ThreadMoveError({
      threadId,
      detail: "The move is waiting for confirmation. The source is kept.",
    });
  const reject =
    (threadId: string, describeRejection?: (error: unknown) => string | undefined) =>
    (error: unknown) => {
      const detail = describeRejection?.(error);
      return detail === undefined
        ? fail(threadId)
        : new ThreadMoveError({ threadId, detail, requiresRetry: true });
    };
  const request = <A, E1>(
    owner: ThreadMoveOwner,
    action: (client: RelayClient, params: Parameters) => Effect.Effect<A, E1>,
    describeRejection?: (error: unknown) => string | undefined,
  ) =>
    Effect.gen(function* () {
      const client = yield* clientFor(owner);
      return yield* action(client, {
        environmentId: EnvironmentId.make(owner.environmentId),
        threadId: ThreadId.make(owner.threadId),
        operationId: owner.operationId,
      });
    }).pipe(
      Effect.timeout("15 seconds"),
      Effect.mapError(reject(owner.threadId, describeRejection)),
    );
  const getMove = (owner: ThreadMoveOwner, client: RelayClient, params: Parameters) =>
    client.threadMoves.get({
      params,
      payload: { generation: owner.generation, supportsSourceReopenAck: true },
    });
  return {
    sourceFormats: (owner: ThreadMoveOwner, gitBackedWorkspace?: true) =>
      Effect.gen(function* () {
        const client = yield* clientFor(owner);
        const health = yield* client.health.health();
        if (gitBackedWorkspace === true && health.moveGitBackedWorkspace === true)
          return health.moveThinWorkspace === true
            ? THREAD_TRANSFER_THIN_FORMATS
            : THREAD_TRANSFER_GIT_BACKED_FORMATS;
        return health.threadTransferFormats?.includes("launchpad-thread-chunks-v2")
          ? THREAD_TRANSFER_SUPPORTED_FORMATS
          : (["launchpad-thread-chunks-v1"] as const);
      }).pipe(
        Effect.timeout("5 seconds"),
        Effect.mapError(() => fail(owner.threadId)),
      ),
    pending: (owner: ThreadHistoryOwner, after: string | null) =>
      Effect.gen(function* () {
        const client = yield* clientFor(owner);
        return yield* client.threadMoves.pending({
          params: { environmentId: EnvironmentId.make(owner.environmentId) },
          payload: { after, limit: 50, threadTransferFormats: THREAD_TRANSFER_GIT_BACKED_FORMATS },
        });
      }).pipe(
        Effect.timeout("15 seconds"),
        Effect.mapError(() => fail(owner.threadId)),
      ),
    begin: (
      owner: ThreadMoveOwner,
      input: {
        actorUserId: string;
        destinationEnvironmentId: EnvironmentId;
        destinationProjectId: import("@t3tools/contracts").ProjectId;
        sourceMessageId?: MessageId;
        sourceThreadTransferFormats?: ThreadTransferFormats;
      },
    ) =>
      request(owner, (client, params) =>
        client.threadMoves.begin({
          params,
          payload: { generation: owner.generation, supportsSourceReopenAck: true, ...input },
        }),
      ),
    beginVm: (
      owner: ThreadMoveOwner,
      input: {
        actorUserId: string;
        cancelBeforeStart: boolean;
        sourceMessageId?: MessageId;
        sourceThreadTransferFormats?: ThreadTransferFormats;
      },
    ) =>
      request(
        owner,
        (client, params) =>
          client.threadMoves.beginVm({
            params,
            payload: { generation: owner.generation, supportsSourceReopenAck: true, ...input },
          }),
        describeThreadMoveAdmissionRejection,
      ),
    get: (owner: ThreadMoveOwner) =>
      request(owner, (client, params) => getMove(owner, client, params)),
    getIfStarted: (owner: ThreadMoveOwner) =>
      request(
        owner,
        (client, params) =>
          getMove(owner, client, params).pipe(
            Effect.catchTag("RelayTenancyNotFoundError", (error) =>
              error.reason === "thread_move_not_found" ? Effect.succeed(null) : Effect.fail(error),
            ),
          ),
        describeThreadMoveAdmissionRejection,
      ),
    selectEncoding: (owner: ThreadMoveOwner) =>
      request(owner, (client, params) =>
        client.threadMoves.selectEncoding({ params, payload: { generation: owner.generation } }),
      ),
    progress: (owner: ThreadMoveOwner, report: ThreadMoveProgressReport) =>
      request(owner, (client, params) =>
        client.threadMoves.progress({
          params,
          payload: { generation: owner.generation, ...report },
        }),
      ),
    failed: (owner: ThreadMoveOwner, detail: string, attempt?: number, requiresRetry?: true) =>
      request(owner, (client, params) =>
        client.threadMoves.failed({
          params,
          payload: {
            generation: owner.generation,
            detail,
            ...(attempt === undefined ? {} : { attempt }),
            ...(requiresRetry === undefined ? {} : { requiresRetry }),
          },
        }),
      ),
    freeze: (
      owner: ThreadMoveOwner,
      input: { sourceCursor: number; manifestSha256: string; attempt?: number },
    ) =>
      request(owner, (client, params) =>
        client.threadMoves.freeze({ params, payload: { generation: owner.generation, ...input } }),
      ),
    ready: (
      owner: ThreadMoveOwner,
      input: {
        sourceCursor: number;
        manifestSha256: string;
        attempt?: number;
        destinationVerifiedCommit?: true;
      },
    ) =>
      request(
        owner,
        (client, params) =>
          client.threadMoves.ready({ params, payload: { generation: owner.generation, ...input } }),
        describeReadyRejection,
      ),
    commit: (owner: ThreadMoveOwner) =>
      request(owner, (client, params) =>
        client.threadMoves.commit({ params, payload: { generation: owner.generation } }),
      ),
    activate: (owner: ThreadMoveOwner) =>
      request(owner, (client, params) =>
        client.threadMoves.activate({ params, payload: { generation: owner.generation } }),
      ),
    abort: (owner: ThreadMoveOwner) =>
      request(owner, (client, params) =>
        client.threadMoves.abort({ params, payload: { generation: owner.generation } }),
      ),
    removed: (owner: ThreadMoveOwner) =>
      request(owner, (client, params) =>
        client.threadMoves.removed({ params, payload: { generation: owner.generation } }),
      ),
    sourceReopened: (owner: ThreadMoveOwner) =>
      request(owner, (client, params) =>
        client.threadMoves.sourceReopened({ params, payload: { generation: owner.generation } }),
      ),
    reopenBlocked: (
      owner: ThreadMoveOwner,
      reason: "capture_stop_unconfirmed" | "source_reopen_failed",
    ) =>
      request(owner, (client, params) =>
        client.threadMoves.reopenBlocked({
          params,
          payload: { generation: owner.generation, reason },
        }),
      ),
    publish: (owner: ThreadMoveOwner, manifestArtifactId: string) =>
      Effect.gen(function* () {
        const client = yield* clientFor(owner);
        return yield* client.threadMoves.publish({
          params: {
            environmentId: EnvironmentId.make(owner.environmentId),
            threadId: ThreadId.make(owner.threadId),
            operationId: owner.operationId,
          },
          payload: { generation: owner.generation, manifestArtifactId },
        });
      }).pipe(
        Effect.timeout("55 minutes"),
        Effect.mapError(reject(owner.threadId, describePublishRejection)),
      ),
    artifact: (owner: ThreadMoveOwner, artifactId: string) =>
      request(owner, (client, params) =>
        client.threadMoves.artifact({
          params: { ...params, artifactId },
          query: { generation: owner.generation },
        }),
      ).pipe(Effect.map((body) => body.pipe(Stream.mapError(() => fail(owner.threadId))))),
    upload: (owner: ThreadMoveOwner, file: Upload, body: Stream.Stream<Uint8Array, unknown>) =>
      upload(owner, file, body).pipe(
        Effect.timeout(THREAD_MOVE_ARTIFACT_TIMEOUT),
        Effect.mapError(() => fail(owner.threadId)),
      ),
  };
}
export type ThreadMoveTransport = ReturnType<typeof makeThreadMoveTransport<never, never>>;
export const assertThreadMoveIdentity = (owner: ThreadMoveOwner, move: RelayThreadMove) =>
  move.threadId === owner.threadId &&
  move.operationId === owner.operationId &&
  ((owner.environmentId === move.sourceEnvironmentId &&
    owner.generation === move.expectedGeneration) ||
    (owner.environmentId === move.destinationEnvironmentId &&
      owner.generation === move.expectedGeneration + 1))
    ? Effect.void
    : Effect.fail(
        new ThreadMoveError({
          threadId: owner.threadId,
          detail: "A different move or participant was returned.",
        }),
      );

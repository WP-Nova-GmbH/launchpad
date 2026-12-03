import {
  beginPortableThreadPlacementRead,
  isPortableThreadPlacementReadCurrent,
  isPortableThreadPlacementReadScopeCurrent,
  portableThreadPlacementsAtom,
  rememberPortableThreadPlacement,
} from "./portableThreadPresentation.ts";
import {
  EnvironmentId,
  ThreadId,
  type CommandId,
  OrchestrationDispatchCommandError,
  type ThreadRelayRouting,
} from "@t3tools/contracts";
import { RelayTenancyConflictError, RelayTenancyNotFoundError } from "@t3tools/contracts/relay";
import { ManagedRelayRequestFailedError, type ManagedRelayClientError } from "./managedRelay.ts";
import type {
  RelayPortableThreadPlacement,
  RelayAssignedThreadPlacement,
  RelayRepositoryId,
  RelayPortableThreadSummary,
  RelayThreadCurrentQueue,
  RelayThreadVmAllowance,
  ThreadVmCapabilities,
} from "@t3tools/contracts/relay";
import { normalizeSecureRelayUrl } from "@t3tools/shared/relayUrl";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { EnvironmentRegistry } from "../connection/registry.ts";
import { RelayConnectionRegistration } from "../connection/catalog.ts";
import { RelayConnectionTarget } from "../connection/model.ts";
import { Atom, AtomRegistry } from "effect/unstable/reactivity";
import { createAtomCommandScheduler, createRuntimeCommand } from "../state/runtime.ts";
import { ManagedRelayTenancyClient } from "./managedRelayTenancy.ts";
import { managedRelaySessionAtom, type ManagedRelaySession } from "./managedRelayState.ts";
import {
  applyPortableThreadHistoryPage,
  emptyPortableThreadHistory,
  type PortableThreadHistory,
} from "./portableThreadHistory.ts";

const encodeRouteKey = Schema.encodeSync(
  Schema.fromJsonString(Schema.Tuple([Schema.String, Schema.String])),
);
const isRelayConflict = Schema.is(RelayTenancyConflictError);
const isRelayRequestFailure = Schema.is(ManagedRelayRequestFailedError);

// A download pins its version across refreshes from both the conversation and its VM controls.
const downloadAccessVersion = Atom.family((_threadId: ThreadId) => Atom.make(0));
export function invalidateThreadDownloads(
  registry: AtomRegistry.AtomRegistry,
  session: ManagedRelaySession,
  threadId: ThreadId,
) {
  if (registry.get(managedRelaySessionAtom) === session)
    registry.update(downloadAccessVersion(threadId), (version) => version + 1);
}
// Only thread-level reads use this. An attachment or replacement can be missing independently.
export const invalidateMissingThreadDownloads =
  (registry: AtomRegistry.AtomRegistry, session: ManagedRelaySession, threadId: ThreadId) =>
  <A, E, R>(read: Effect.Effect<A, E, R>) =>
    Effect.tapError(read, (error) =>
      Effect.sync(() => {
        const reason = isRelayRequestFailure(error) ? error.relayError : undefined;
        if (
          (reason?._tag === "RelayTenancyNotFoundError" && reason.reason === "thread_not_found") ||
          (reason?._tag === "RelayTenancyForbiddenError" &&
            reason.reason === "no_repository_access")
        )
          invalidateThreadDownloads(registry, session, threadId);
      }),
    );

type VerifiedThreadRelay = {
  readonly session: ManagedRelaySession;
  readonly relayUrl: string;
  readonly generation: number;
};
const verifiedRelayAtom = Atom.family((_key: string) =>
  Atom.make<VerifiedThreadRelay | null>(null).pipe(Atom.keepAlive),
);
export const rememberVerifiedRelay = (
  registry: AtomRegistry.AtomRegistry,
  environmentId: string,
  threadId: string,
  proof: VerifiedThreadRelay,
) =>
  registry.update(verifiedRelayAtom(encodeRouteKey([environmentId, threadId])), (previous) =>
    previous?.session === proof.session && previous.generation > proof.generation
      ? previous
      : proof,
  );
const clientRouteAtom = Atom.family((key: string) =>
  Atom.make((get): ThreadRelayRouting | null => {
    const proof = get(verifiedRelayAtom(key));
    return proof && proof.session === get(managedRelaySessionAtom)
      ? { relayUrl: proof.relayUrl, generation: proof.generation, phase: "retired" }
      : null;
  }),
);

/** Only authenticated placement reads can select a client-facing relay transport. */
export const portableThreadClientRouteAtom = (environmentId: EnvironmentId, threadId: ThreadId) =>
  clientRouteAtom(encodeRouteKey([environmentId, threadId]));

/** Guest and client transports can differ; a matching placement never changes its phase. */
export function resolvePortableThreadClientRoute(
  route: ThreadRelayRouting | null,
  verified: ThreadRelayRouting | null,
): ThreadRelayRouting | null {
  return route
    ? verified?.generation === route.generation
      ? { ...route, relayUrl: verified.relayUrl }
      : route
    : verified;
}

const authorize = Effect.fnUntraced(function* (
  registry: AtomRegistry.AtomRegistry,
  expected?: { accountId: string; relayUrl: string },
) {
  const session = registry.get(managedRelaySessionAtom),
    relay = yield* ManagedRelayTenancyClient,
    relayUrl = normalizeSecureRelayUrl(relay.relayUrl);
  if (!session || !relayUrl)
    return yield* new OrchestrationDispatchCommandError({
      message: "Sign in to Launchpad Connect to read saved threads.",
    });
  if (
    expected &&
    (session.accountId !== expected.accountId ||
      relayUrl !== normalizeSecureRelayUrl(expected.relayUrl))
  )
    return yield* new OrchestrationDispatchCommandError({
      message:
        "Your account or Launchpad Connect connection changed. Refresh the move before trying again.",
    });
  const request = beginPortableThreadPlacementRead(registry, session, relay.relayUrl);
  const clerkToken = yield* session.readClerkToken();
  if (!clerkToken || registry.get(managedRelaySessionAtom) !== session)
    return yield* new OrchestrationDispatchCommandError({
      message: "Your account changed. Sign in again.",
    });
  return { relay, clerkToken, session, request };
});

/** Verify a current or completed source location's relay transport without connecting or waking compute. */
export const verifyPortableThreadClientRoute = Effect.fnUntraced(function* (
  registry: AtomRegistry.AtomRegistry,
  input: {
    environmentId: EnvironmentId;
    threadId: ThreadId;
    generation: number;
    session: ManagedRelaySession;
  },
) {
  const changed = () =>
    new OrchestrationDispatchCommandError({
      message: "Your account or this thread’s location changed. Refresh before opening it.",
    });
  if (registry.get(managedRelaySessionAtom) !== input.session) return yield* changed();
  const { relay, clerkToken, session, request } = yield* authorize(registry);
  const placement = yield* relay
    .getPortableThreadPlacement({
      clerkToken,
      threadId: input.threadId,
    })
    .pipe(invalidateMissingThreadDownloads(registry, session, input.threadId));
  const matchesLocation =
    (placement.environmentId === input.environmentId &&
      placement.generation === input.generation) ||
    (input.generation < placement.generation &&
      placement.previousLocations?.some(
        (location) =>
          location.environmentId === input.environmentId &&
          location.generation === input.generation,
      ) === true);
  if (
    registry.get(managedRelaySessionAtom) !== session ||
    placement.threadId !== input.threadId ||
    !matchesLocation
  )
    return yield* changed();
  if (
    !rememberPortableThreadPlacement(
      registry,
      session,
      relay.relayUrl,
      placement,
      undefined,
      request,
    )
  )
    return;
  rememberVerifiedRelay(registry, input.environmentId, input.threadId, {
    session,
    relayUrl: relay.relayUrl,
    generation: input.generation,
  });
});

export interface PortableThreadIndexState {
  readonly session: ManagedRelaySession;
  readonly relayUrl: string;
  readonly entries: ReadonlyArray<RelayPortableThreadSummary>;
  readonly next: string | null;
  readonly loadedPages: number;
  readonly allowance?: RelayThreadVmAllowance;
}
type PortableThreadIndexRequest = { after?: string; preserveLoadedPages?: boolean };

export interface PortableThreadDetailState {
  readonly session: ManagedRelaySession;
  readonly history: PortableThreadHistory;
  readonly hasMore: boolean;
}

export interface ActiveThreadMoveRequest {
  readonly accountId: string;
  readonly relayUrl: string;
  readonly threadId: ThreadId;
  readonly operationId: string;
  readonly sourceGeneration: number;
}

export interface RetryActiveThreadMoveRequest extends ActiveThreadMoveRequest {
  readonly failedAttempt: number;
}

/** Refresh retained data independently; none of these reads may resume the VM. */
export async function refreshSavedConversation(input: {
  signal: AbortSignal;
  placement: () => Promise<RelayPortableThreadPlacement | null>;
  status: (placement: RelayPortableThreadPlacement) => Promise<unknown>;
  queue: () => Promise<unknown>;
  history: () => Promise<unknown>;
}) {
  const errors: Array<{ section: string; detail: string }> = [];
  const read = async (section: string, action: () => Promise<unknown>) => {
    if (input.signal.aborted) return;
    try {
      await action();
    } catch (cause) {
      if (!input.signal.aborted)
        errors.push({
          section,
          detail: cause instanceof Error ? cause.message : "Could not refresh. Try again.",
        });
    }
  };
  let placement: RelayPortableThreadPlacement | null = null;
  await read("Location", async () => {
    placement = await input.placement();
    if (!placement) throw new Error("Could not confirm this thread’s location.");
  });
  if (input.signal.aborted) return [];
  const current = placement;
  await Promise.all([
    read("Queue", input.queue),
    read("Conversation", input.history),
    ...(current ? [read("VM status", () => input.status(current))] : []),
  ]);
  return errors;
}

/** A private library independent of cached environment/project discovery and VM power state. */
export function createPortableThreadLibraryAtoms<R, E>(
  runtime: Atom.AtomRuntime<ManagedRelayTenancyClient | R, E>,
) {
  const indexStateAtom = Atom.make<PortableThreadIndexState | null>(null);
  const queueStateAtom = Atom.family((_threadId: ThreadId) =>
    Atom.make<{ session: ManagedRelaySession; current: RelayThreadCurrentQueue } | null>(null),
  );
  const queueAtom = Atom.family((threadId: ThreadId) =>
    Atom.make((get) => {
      const state = get(queueStateAtom(threadId));
      return state?.session === get(managedRelaySessionAtom) ? (state?.current ?? null) : null;
    }),
  );
  const detailStateAtom = Atom.family((_threadId: ThreadId) =>
    Atom.make<PortableThreadDetailState | null>(null),
  );
  const indexAtom = Atom.make((get) => {
    const session = get(managedRelaySessionAtom),
      state = get(indexStateAtom);
    return session && state?.session === session ? state : null;
  });
  const detailAtom = Atom.family((threadId: ThreadId) =>
    Atom.make((get) => {
      const session = get(managedRelaySessionAtom),
        state = get(detailStateAtom(threadId));
      return session && state?.session === session ? state : null;
    }),
  );
  const indexScheduler = createAtomCommandScheduler();
  const readIndex = Effect.fnUntraced(function* (
    input: PortableThreadIndexRequest,
    registry: AtomRegistry.AtomRegistry,
    complete = false,
  ) {
    const { relay, clerkToken, session, request: firstRead } = yield* authorize(registry);
    const snapshot = registry.get(indexAtom);
    const previous = snapshot?.relayUrl === relay.relayUrl ? snapshot : null;
    if (input.after !== undefined && previous?.next !== input.after)
      return yield* new OrchestrationDispatchCommandError({
        message: "Refresh the saved thread list before loading more.",
      });
    let after = input.after;
    const entries = after === undefined ? [] : [...(previous?.entries ?? [])];
    const initialPageCount = after === undefined ? 0 : (previous?.loadedPages ?? 0);
    const retainedRange = after === undefined && input.preserveLoadedPages ? previous : null;
    const previousBoundary =
      retainedRange?.next ?? retainedRange?.entries.at(-1)?.placement.threadId;
    let reachedBoundary = previousBoundary === undefined;
    let pagesRead = 0;
    let state: PortableThreadIndexState;
    let request = firstRead;
    do {
      // A failed read retains the last authenticated view until lifecycle/manual retry.
      const page = yield* relay.listPortableThreads({
        clerkToken,
        limit: 100,
        ...(after === undefined ? {} : { after }),
        ...(previousBoundary === undefined || reachedBoundary
          ? {}
          : { boundary: previousBoundary }),
      });
      if (!isPortableThreadPlacementReadScopeCurrent(registry, session, relay.relayUrl))
        return null;
      for (const { placement, vm } of page.entries) {
        if (
          rememberPortableThreadPlacement(registry, session, relay.relayUrl, placement, vm, request)
        )
          rememberVerifiedRelay(registry, placement.environmentId, placement.threadId, {
            session,
            relayUrl: relay.relayUrl,
            generation: placement.generation,
          });
      }
      entries.push(...page.entries);
      state = {
        session,
        relayUrl: relay.relayUrl,
        entries,
        next: page.next,
        loadedPages: initialPageCount + ++pagesRead,
        ...(page.allowance ? { allowance: page.allowance } : {}),
      };
      // Let the relay compare against a boundary that may have been deleted. Older relays
      // can still be refreshed by matching the boundary if it appears in the returned pages.
      if (!reachedBoundary) {
        reachedBoundary =
          page.reachedBoundary ??
          (page.next === previousBoundary ||
            page.entries.some((entry) => entry.placement.threadId === previousBoundary));
      }
      const readMore =
        complete || !reachedBoundary || pagesRead < (retainedRange?.loadedPages ?? 1);
      after = readMore ? (page.next ?? undefined) : undefined;
      if (after !== undefined)
        request = beginPortableThreadPlacementRead(registry, session, relay.relayUrl);
    } while (after !== undefined);
    // A direct location check may have completed after an earlier index page.
    const proofs = registry.get(portableThreadPlacementsAtom);
    if (proofs?.session === session && proofs.relayUrl === normalizeSecureRelayUrl(relay.relayUrl))
      state = {
        ...state,
        entries: entries.map(({ vm: _vm, ...entry }) => {
          const vm = proofs.summaries.get(entry.placement.threadId);
          return {
            ...entry,
            placement: proofs.placements.get(entry.placement.threadId) ?? entry.placement,
            ...(vm ? { vm } : {}),
          };
        }),
      };
    state = {
      ...state,
      entries: [
        ...new Map(state.entries.map((entry) => [entry.placement.threadId, entry])).values(),
      ],
    };
    registry.set(indexStateAtom, state);
    return state;
  });
  const loadIndex = createRuntimeCommand(runtime, {
    label: "read portable threads",
    scheduler: indexScheduler,
    concurrency: { mode: "serial", key: (_input: PortableThreadIndexRequest) => "index" },
    execute: Effect.fnUntraced(function* (input: PortableThreadIndexRequest, registry) {
      return yield* readIndex(input, registry);
    }),
  });
  const refreshIndexCommand = createRuntimeCommand(runtime, {
    label: "refresh portable thread locations",
    scheduler: indexScheduler,
    concurrency: { mode: "serial", key: (_input: void) => "index" },
    execute: Effect.fnUntraced(function* (_input: void, registry) {
      return yield* readIndex({}, registry, true);
    }),
  });
  const refreshing = new WeakMap<
    AtomRegistry.AtomRegistry,
    {
      dirty: boolean;
      promise: ReturnType<typeof refreshIndexCommand.run>;
    }
  >();
  const refreshIndex: typeof refreshIndexCommand = {
    label: refreshIndexCommand.label,
    run(registry, input) {
      const pending = refreshing.get(registry);
      if (pending) {
        pending.dirty = true;
        return pending.promise;
      }
      const pendingRefresh = {
        dirty: false,
        promise: refreshIndexCommand.run(registry, input),
      };
      const initial = pendingRefresh.promise;
      pendingRefresh.promise = (async () => {
        try {
          let result = await initial;
          while (pendingRefresh.dirty) {
            pendingRefresh.dirty = false;
            result = await refreshIndexCommand.run(registry, input);
          }
          return result;
        } finally {
          refreshing.delete(registry);
        }
      })();
      refreshing.set(registry, pendingRefresh);
      return pendingRefresh.promise;
    },
  };
  const refreshPlacement = createRuntimeCommand(runtime, {
    label: "refresh moving thread location",
    concurrency: { mode: "singleFlight", key: (input: { threadId: ThreadId }) => input.threadId },
    execute: Effect.fnUntraced(function* (input, registry) {
      const { relay, clerkToken, session, request } = yield* authorize(registry);
      const placement = yield* relay
        .getPortableThreadPlacement({
          clerkToken,
          threadId: input.threadId,
        })
        .pipe(invalidateMissingThreadDownloads(registry, session, input.threadId));
      if (
        placement.threadId !== input.threadId ||
        !rememberPortableThreadPlacement(
          registry,
          session,
          relay.relayUrl,
          placement,
          undefined,
          request,
        )
      )
        return null;
      rememberVerifiedRelay(registry, placement.environmentId, placement.threadId, {
        session,
        relayUrl: relay.relayUrl,
        generation: placement.generation,
      });
      return placement;
    }),
  });
  const moveActionKey = (input: ActiveThreadMoveRequest, failedAttempt?: number) =>
    JSON.stringify([
      input.accountId,
      input.relayUrl,
      input.threadId,
      input.operationId,
      input.sourceGeneration,
      failedAttempt,
    ]);
  const moveAction = Effect.fnUntraced(function* (
    input: ActiveThreadMoveRequest,
    registry: AtomRegistry.AtomRegistry,
    action: "cancel" | "check" | { readonly failedAttempt: number },
  ) {
    const { relay, clerkToken, session } = yield* authorize(registry, input);
    const isCurrent = () =>
      isPortableThreadPlacementReadScopeCurrent(registry, session, relay.relayUrl);
    const changed = () =>
      new OrchestrationDispatchCommandError({
        message: "Your account or move changed. Refresh to check the move.",
      });
    if (!isCurrent()) return yield* changed();
    const request = {
      clerkToken,
      threadId: input.threadId,
      operationId: input.operationId,
      sourceGeneration: input.sourceGeneration,
    };
    const refresh = Effect.gen(function* () {
      if (!isCurrent()) return;
      const read = beginPortableThreadPlacementRead(registry, session, relay.relayUrl);
      const placement = yield* relay
        .getPortableThreadPlacement({ clerkToken, threadId: input.threadId })
        .pipe(
          invalidateMissingThreadDownloads(registry, session, input.threadId),
          Effect.orElseSucceed(() => null),
        );
      if (placement?.threadId === input.threadId)
        rememberPortableThreadPlacement(
          registry,
          session,
          relay.relayUrl,
          placement,
          undefined,
          read,
        );
    });
    const isConflict = (error: unknown) =>
      isRelayRequestFailure(error) && isRelayConflict(error.cause);
    const result = yield* (
      action === "cancel"
        ? relay.cancelActiveThreadMove(request)
        : action === "check"
          ? relay.getThreadMoveCancellation(request)
          : relay.retryActiveThreadMove({ ...request, failedAttempt: action.failedAttempt })
    ).pipe(
      Effect.tapError((error) =>
        action !== "cancel" || isConflict(error) ? refresh : Effect.void,
      ),
      Effect.mapError((error) =>
        isConflict(error)
          ? new OrchestrationDispatchCommandError({
              message:
                typeof action === "string"
                  ? "This move changed. Refresh its status before cancelling."
                  : "This move changed. Refresh its status before retrying.",
              cause: error,
            })
          : error,
      ),
    );
    if (
      !isCurrent() ||
      result.operationId !== input.operationId ||
      result.sourceGeneration !== input.sourceGeneration
    )
      return yield* changed();
    if (typeof action !== "string" && result.retryRequestedAttempt === action.failedAttempt) {
      const proofs = registry.get(portableThreadPlacementsAtom);
      const known = proofs?.placements.get(input.threadId);
      // The retry receipt can advance this ticket while a full placement read is unavailable.
      if (
        proofs?.session === session &&
        proofs.relayUrl === normalizeSecureRelayUrl(relay.relayUrl) &&
        known?.operationId === input.operationId &&
        known.generation === input.sourceGeneration &&
        known.activeMove?.operationId === input.operationId &&
        known.activeMove.sourceGeneration === input.sourceGeneration &&
        known.activeMove.retryRequiredAttempt === action.failedAttempt
      )
        rememberPortableThreadPlacement(registry, session, relay.relayUrl, {
          ...known,
          activeMove: result,
        });
    }
    // A failed follow-up read does not turn an acknowledged action into a lost reply.
    yield* refresh;
    if (!isCurrent()) return yield* changed();
    return result;
  });
  const moveCancellationCommand = (action: "cancel" | "check") =>
    createRuntimeCommand(runtime, {
      label: action === "cancel" ? "cancel active thread move" : "check move cancellation",
      concurrency: {
        mode: "singleFlight",
        key: (input: ActiveThreadMoveRequest) => moveActionKey(input),
      },
      execute: (input, registry) => moveAction(input, registry, action),
    });
  const cancelActiveMove = moveCancellationCommand("cancel");
  const checkMoveCancellation = moveCancellationCommand("check");
  const retryActiveMove = createRuntimeCommand(runtime, {
    label: "retry active thread move",
    concurrency: {
      mode: "singleFlight",
      key: (input: RetryActiveThreadMoveRequest) => moveActionKey(input, input.failedAttempt),
    },
    execute: (input, registry) =>
      moveAction(input, registry, { failedAttempt: input.failedAttempt }),
  });
  const loadHistory = createRuntimeCommand(runtime, {
    label: "read retained conversation",
    concurrency: {
      mode: "serial",
      key: (input: { threadId: ThreadId; more?: boolean; refresh?: boolean }) => input.threadId,
    },
    execute: Effect.fnUntraced(function* (input, registry) {
      const { relay, clerkToken, session } = yield* authorize(registry);
      if (
        !registry
          .get(indexAtom)
          ?.entries.some((entry) => entry.placement.threadId === input.threadId)
      )
        return yield* new OrchestrationDispatchCommandError({
          message: "Refresh the saved thread list before opening this conversation.",
        });
      const previous =
        input.more || input.refresh ? registry.get(detailAtom(input.threadId)) : null;
      if (input.more && (!previous || !previous.hasMore)) return previous;
      const history = previous?.history ?? emptyPortableThreadHistory();
      const page = yield* relay
        .getPortableThreadHistory({
          clerkToken,
          threadId: input.threadId,
          after: history.cursor,
          limit: 200,
        })
        .pipe(
          invalidateMissingThreadDownloads(registry, session, input.threadId),
          Effect.onError(() =>
            Effect.sync(() => {
              if (registry.get(managedRelaySessionAtom) === session)
                registry.set(detailStateAtom(input.threadId), null);
            }),
          ),
        );
      if (registry.get(managedRelaySessionAtom) !== session) return null;
      const next = yield* Effect.try({
        try: () => applyPortableThreadHistoryPage(history, input.threadId, page),
        catch: (cause) =>
          new OrchestrationDispatchCommandError({
            message: "Retained conversation could not be verified.",
            cause,
          }),
      });
      if (next.deleted) invalidateThreadDownloads(registry, session, input.threadId);
      const state = { session, history: next, hasMore: page.entries.length === 200 };
      registry.set(detailStateAtom(input.threadId), state);
      return state;
    }),
  });
  const loadQueue = createRuntimeCommand(runtime, {
    label: "read current thread queue",
    concurrency: {
      mode: "serial",
      key: (input: { threadId: ThreadId; commandId?: CommandId }) => input.threadId,
    },
    execute: Effect.fnUntraced(function* (input, registry) {
      const { relay, clerkToken, session } = yield* authorize(registry);
      const current = yield* relay
        .getPortableThreadCurrentQueue({
          clerkToken,
          threadId: input.threadId,
          ...(input.commandId === undefined ? {} : { commandId: input.commandId }),
        })
        .pipe(invalidateMissingThreadDownloads(registry, session, input.threadId));
      if (registry.get(managedRelaySessionAtom) !== session) return null;
      registry.set(queueStateAtom(input.threadId), { session, current });
      return current;
    }),
  });
  const queueReceipt = createRuntimeCommand(runtime, {
    label: "read saved queue receipt",
    concurrency: {
      mode: "serial",
      key: (input: { threadId: ThreadId; commandId: string }) => input.threadId,
    },
    execute: Effect.fnUntraced(function* (input, registry) {
      const { relay, clerkToken, session } = yield* authorize(registry);
      const receipt = yield* relay.getPortableThreadCommandReceipt({ clerkToken, ...input });
      if (registry.get(managedRelaySessionAtom) !== session) return null;
      return receipt;
    }),
  });
  const queueControl = createRuntimeCommand(runtime, {
    label: "change saved thread queue",
    concurrency: {
      mode: "serial",
      key: (input: {
        accountId: string;
        command:
          | import("./threadQueueControlSubmission.ts").ThreadQueueControlSubmission["command"]
          | (import("../operations/commands.ts").CancelThreadMoveInput & {
              type: "thread.move.cancel";
              commandId: CommandId;
              createdAt: string;
            });
      }) => input.command.threadId,
    },
    execute: Effect.fnUntraced(function* (input, registry) {
      const { relay, clerkToken, session } = yield* authorize(registry);
      if (session.accountId !== input.accountId)
        return yield* new OrchestrationDispatchCommandError({
          message: "This queue request belongs to another account.",
        });
      const command = input.command;
      const receipt = yield* relay.stagePortableThreadCommand({
        clerkToken,
        threadId: command.threadId,
        command,
      });
      if (registry.get(managedRelaySessionAtom) !== session)
        return yield* new OrchestrationDispatchCommandError({
          message: "Your account changed. Check this command’s receipt before retrying.",
        });
      if (receipt.commandId !== command.commandId)
        return yield* new OrchestrationDispatchCommandError({
          message: "A different queue request was confirmed.",
        });
      return receipt;
    }),
  });
  const downloadAttachment = createRuntimeCommand(runtime, {
    label: "download saved attachment",
    execute: Effect.fnUntraced(function* (
      input: { threadId: ThreadId; attachmentId: string },
      registry,
    ) {
      const version = downloadAccessVersion(input.threadId);
      yield* AtomRegistry.mount(registry, version);
      const startedAtVersion = registry.get(version);
      const { relay, clerkToken, session } = yield* authorize(registry);
      const bytes = yield* relay.downloadPortableThreadAttachment({ clerkToken, ...input });
      if (registry.get(managedRelaySessionAtom) !== session)
        return yield* new OrchestrationDispatchCommandError({
          message: "Your account changed. The download was discarded.",
        });
      const history = registry.get(detailAtom(input.threadId))?.history;
      if (
        registry.get(version) !== startedAtVersion ||
        history?.deleted ||
        history?.thread === null
      )
        return yield* new OrchestrationDispatchCommandError({
          message: "This saved conversation is no longer available.",
        });
      return bytes;
    }, Effect.scoped),
  });
  return {
    queueControl,
    queueReceipt,
    queueAtom,
    loadQueue,
    downloadAttachment,
    indexAtom,
    detailAtom,
    loadIndex,
    refreshIndex,
    refreshPlacement,
    cancelActiveMove,
    retryActiveMove,
    checkMoveCancellation,
    loadHistory,
    routeAtom: (
      environmentId: EnvironmentId,
      threadId: ThreadId,
    ): Atom.Atom<ThreadRelayRouting | null> =>
      portableThreadClientRouteAtom(environmentId, threadId),
  };
}

type PortableThreadChatInput = {
  threadId: ThreadId;
  title: string;
  expectedPlacement?: { environmentId: EnvironmentId; generation: number };
  workflowResult?: {
    accountId: string;
    organizationId: string;
    repositoryId: string;
  } & (
    | { originalEnvironmentId: EnvironmentId }
    | { jobId: string; repositoryId: RelayRepositoryId }
  );
};
const isRequestFailed = Schema.is(ManagedRelayRequestFailedError);
const isNotFound = Schema.is(RelayTenancyNotFoundError);
/** Explicit connection only: saved reads never call this or resume compute. */
/**
 * The thread lives on a VM that is still being created, set up or backed up. Nothing is
 * wrong: opening succeeds once that finishes, so callers wait and try again.
 */
export class PortableThreadVmNotReadyError extends Schema.TaggedError<PortableThreadVmNotReadyError>()(
  "PortableThreadVmNotReadyError",
  {},
) {
  override get message() {
    return "The VM is still getting this thread ready. Try again in a moment.";
  }
}
export const isPortableThreadVmNotReady = Schema.is(PortableThreadVmNotReadyError);

export const openPortableThreadChat = Effect.fnUntraced(function* (
  input: PortableThreadChatInput,
  registry: AtomRegistry.AtomRegistry,
  connections: Pick<EnvironmentRegistry["Service"], "entries" | "register" | "setEnabled">,
) {
  const { relay, clerkToken, session, request: firstRead } = yield* authorize(registry);
  const currentAccount = () => registry.get(managedRelaySessionAtom) === session;
  const changed = () =>
    new OrchestrationDispatchCommandError({
      message: "Your account or this thread’s location changed. Refresh before opening it.",
    });
  if (input.workflowResult && input.workflowResult.accountId !== session.accountId)
    return yield* changed();
  const auth = { clerkToken, threadId: input.threadId };
  const vm = input.workflowResult && "jobId" in input.workflowResult ? input.workflowResult : null;
  const machine =
    input.workflowResult && "originalEnvironmentId" in input.workflowResult
      ? input.workflowResult
      : null;
  const readPlacement = (): Effect.Effect<RelayAssignedThreadPlacement, ManagedRelayClientError> =>
    vm
      ? relay.getWorkflowJobResult({ clerkToken, repositoryId: vm.repositoryId, jobId: vm.jobId })
      : relay
          .getPortableThreadPlacement(auth)
          .pipe(invalidateMissingThreadDownloads(registry, session, input.threadId));
  const placement = yield* readPlacement().pipe(
    Effect.catchIf(
      (error) =>
        machine !== null &&
        isRequestFailed(error) &&
        isNotFound(error.cause) &&
        error.cause.reason === "thread_not_found",
      () => Effect.succeed(null),
    ),
  );
  if (!currentAccount()) return yield* changed();
  // An enrolled-machine workflow has no portable placement until its first move.
  // Only an explicit missing record permits the immutable original location.
  if (placement === null && machine)
    return { environmentId: machine.originalEnvironmentId, threadId: input.threadId };
  const matchesRepository = (value: RelayAssignedThreadPlacement) =>
    (!input.workflowResult ||
      (value.organizationId === input.workflowResult.organizationId &&
        value.repositoryId === input.workflowResult.repositoryId)) &&
    (vm
      ? value.audience === "repository" && value.workflowJobId === vm.jobId
      : value.audience !== "repository");
  if (!placement || !matchesRepository(placement)) return yield* changed();
  if (
    !currentAccount() ||
    !isPortableThreadPlacementReadCurrent(
      registry,
      session,
      relay.relayUrl,
      input.threadId,
      firstRead,
    ) ||
    placement.threadId !== input.threadId ||
    placement.operationId !== null ||
    (input.expectedPlacement &&
      (placement.environmentId !== input.expectedPlacement.environmentId ||
        placement.generation !== input.expectedPlacement.generation))
  )
    return yield* changed();
  if (!vm) {
    const status = yield* relay
      .getThreadVmStatus(auth)
      .pipe(invalidateMissingThreadDownloads(registry, session, input.threadId));
    if (
      !currentAccount() ||
      status.threadId !== input.threadId ||
      status.generation !== placement.generation
    )
      return yield* changed();
    // A fresh VM backs itself up right after a move and pauses the thread meanwhile.
    if (
      status.allocation?.state === "creating" ||
      (status.allocation?.state === "running" &&
        (status.sourceActivationPending ||
          status.setupPhase === "pending" ||
          status.setupPhase === "running"))
    )
      return yield* new PortableThreadVmNotReadyError();
    if (
      status.allocation &&
      (status.allocation.state !== "running" ||
        status.setupPhase !== "ready" ||
        status.finalSave ||
        status.restore ||
        status.reset ||
        status.pausePhase === "pending" ||
        status.pausePhase === "sealed")
    )
      return yield* new OrchestrationDispatchCommandError({
        message: "Resume or restore this VM and let setup finish before opening the thread.",
      });
    if (!status.allocation && status.savedDisk)
      return yield* new OrchestrationDispatchCommandError({
        message: "Restore or reset the saved workspace before opening the thread.",
      });
  }
  // Reads can overlap a move. Never register the stale source from the library row.
  if (!isPortableThreadPlacementReadScopeCurrent(registry, session, relay.relayUrl))
    return yield* changed();
  const request = beginPortableThreadPlacementRead(registry, session, relay.relayUrl);
  const latest = yield* readPlacement();
  if (
    !currentAccount() ||
    !isPortableThreadPlacementReadCurrent(
      registry,
      session,
      relay.relayUrl,
      input.threadId,
      request,
    ) ||
    !matchesRepository(latest) ||
    latest.threadId !== input.threadId ||
    latest.environmentId !== placement.environmentId ||
    latest.generation !== placement.generation ||
    latest.operationId !== null
  )
    return yield* changed();
  const environmentId = EnvironmentId.make(latest.environmentId);
  const existing = (yield* SubscriptionRef.get(connections.entries)).get(environmentId);
  if (!currentAccount()) return yield* changed();
  if (!existing) {
    yield* connections.register(
      new RelayConnectionRegistration({
        target: new RelayConnectionTarget({ environmentId, label: input.title }),
      }),
    );
  } else if (!existing.enabled) {
    // Preserve a known local, bearer or SSH transport rather than replacing it.
    yield* connections.setEnabled(environmentId, true);
  }
  if (!currentAccount()) return yield* changed();
  if (
    latest.audience !== "repository" &&
    !rememberPortableThreadPlacement(registry, session, relay.relayUrl, latest, undefined, request)
  )
    return yield* changed();
  rememberVerifiedRelay(registry, environmentId, input.threadId, {
    session,
    relayUrl: relay.relayUrl,
    generation: latest.generation,
  });
  return {
    environmentId,
    threadId: input.threadId,
    ...(vm ? { workflowVmGeneration: latest.generation } : {}),
  };
});

export function createPortableThreadChatCommand<R, E>(
  runtime: Atom.AtomRuntime<ManagedRelayTenancyClient | EnvironmentRegistry | R, E>,
) {
  return createRuntimeCommand(runtime, {
    label: "open portable thread chat",
    concurrency: {
      mode: "serial",
      key: (input: PortableThreadChatInput) => input.threadId,
    },
    execute: Effect.fnUntraced(function* (input, registry) {
      return yield* openPortableThreadChat(input, registry, yield* EnvironmentRegistry);
    }),
  });
}

const vmLocation = { kind: "vm", label: "Private VM" } as const;
const overviewStates = {
  on_machine: {
    location: { kind: "machine", label: "On machine" },
    status: null,
    tone: "neutral",
  },
  preparing: { location: vmLocation, status: "Preparing", tone: "neutral" },
  running: { location: vmLocation, status: "Running", tone: "neutral" },
  paused: { location: vmLocation, status: "Paused", tone: "neutral" },
  saving: { location: vmLocation, status: "Saving workspace", tone: "neutral" },
  saved: { location: null, status: "Saved workspace", tone: "neutral" },
  expired: { location: null, status: "Workspace expired", tone: "warning" },
  moving: { location: null, status: "Moving thread", tone: "neutral" },
  unavailable: { location: null, status: "Unavailable", tone: "warning" },
  unknown: { location: null, status: "Unknown", tone: "neutral" },
} as const;

/** Uses the overview summary only; reading or expanding a row never wakes compute. */
export function portableThreadOverviewPresentation(summary: RelayPortableThreadSummary) {
  const vm = summary.vm;
  const display = overviewStates[vm?.state ?? "unknown"];
  const activity =
    vm?.activity === "busy" ? "Working" : vm?.activity === "idle" ? "Idle" : "Unknown";
  if (
    summary.placement.operationId !== null &&
    (vm?.state === "running" || vm?.state === "on_machine")
  ) {
    return { ...display, status: "Updating", tone: "neutral", activity } as const;
  }
  if (vm?.state === "running" && vm.activity !== "unknown") {
    return {
      ...display,
      status: vm.activity === "busy" ? "Working" : "Ready",
      tone: vm.activity === "idle" ? "success" : "neutral",
      activity,
    } as const;
  }
  return { ...display, activity };
}

export function portableThreadOverviewAction(
  summary: RelayPortableThreadSummary,
  capabilities: ThreadVmCapabilities | null,
) {
  if (summary.placement.operationId !== null) return "Manage VM";
  switch (summary.vm?.state) {
    case "running":
    case "on_machine":
      return "Open thread";
    case "paused":
      return capabilities?.configured ? "Resume VM" : "Manage VM";
    case "saved":
      return summary.vm.savedDiskOperationId && capabilities?.restore ? "Restore VM" : "Manage VM";
    default:
      return "Manage VM";
  }
}

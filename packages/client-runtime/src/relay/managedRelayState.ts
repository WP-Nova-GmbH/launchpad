import type {
  RelayClientEnvironmentRecord,
  RelayEnvironmentStatusResponse,
  RelayOrganizationMembership,
  RelayOrganizationProject,
  RelayRepositorySummary,
} from "@t3tools/contracts/relay";
import { EnvironmentId, ORCHESTRATION_WS_METHODS, ProjectId, ThreadId } from "@t3tools/contracts";
import type { ActiveWorkflowRunPageQuery } from "@t3tools/contracts/workflows";
import {
  RelayEnvironmentConnectScope,
  RelayEnvironmentStatusScope,
  RelayTenancyNotFoundError,
} from "@t3tools/contracts/relay";
import { decodeRelayJwt } from "@t3tools/shared/relayJwt";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { AsyncResult, Atom, AtomRegistry } from "effect/unstable/reactivity";

import { findErrorTraceId } from "../errors/errorTrace.ts";
import { EnvironmentRegistry } from "../connection/registry.ts";
import { request } from "../rpc/client.ts";
import * as ManagedRelay from "./managedRelay.ts";
import * as ManagedRelayTenancy from "./managedRelayTenancy.ts";
import { relayProtectedErrorMessage } from "./errorPresentation.ts";

const DEFAULT_STALE_TIME_MS = 15_000;
const DEFAULT_IDLE_TTL_MS = 5 * 60_000;
const CLERK_TOKEN_EXPIRY_SKEW_MS = 5_000;
const isManagedRelayRequestFailedError = Schema.is(ManagedRelay.ManagedRelayRequestFailedError);

export interface ManagedRelaySession {
  readonly accountId: string;
  readonly readClerkToken: () => Effect.Effect<string | null, ManagedRelaySessionError>;
}

export interface ManagedRelaySessionInput {
  readonly accountId: string;
  readonly readClerkToken: () => Promise<string | null>;
}

interface ManagedRelaySessionControl {
  readonly updateReadClerkToken: (
    readClerkToken: ManagedRelaySessionInput["readClerkToken"],
  ) => void;
}

export interface ManagedRelaySnapshotState<A> {
  readonly data: A | null;
  readonly error: string | null;
  readonly errorTraceId: string | null;
  readonly isPending: boolean;
}

export interface ManagedRelayQueryEvent {
  readonly operation: "environments" | "devices" | "environment-status";
  readonly stage: "clerk-token" | "relay-request" | "validation";
  readonly phase: "start" | "success" | "failure";
  readonly accountId: string;
  readonly environmentId?: string;
  readonly message?: string;
  readonly traceId?: string | null;
}

export class ManagedRelaySessionError extends Data.TaggedError("ManagedRelaySessionError")<{
  readonly message: string;
  readonly cause?: unknown;
}> {}

export class ManagedRelaySnapshotError extends Data.TaggedError("ManagedRelaySnapshotError")<{
  readonly message: string;
}> {}

export const managedRelaySessionAtom = Atom.make<ManagedRelaySession | null>(null).pipe(
  Atom.keepAlive,
  Atom.withLabel("managed-relay:session"),
);

const managedRelaySessionControls = new WeakMap<ManagedRelaySession, ManagedRelaySessionControl>();

export function createManagedRelaySession(input: ManagedRelaySessionInput): ManagedRelaySession {
  let cachedToken: { readonly token: string; readonly expiresAtMillis: number } | null = null;
  let pendingToken: Promise<string | null> | null = null;
  let readClerkToken = input.readClerkToken;
  let tokenProviderGeneration = 0;

  const readCachedClerkToken = async (nowMillis: number): Promise<string | null> => {
    if (cachedToken && cachedToken.expiresAtMillis > nowMillis + CLERK_TOKEN_EXPIRY_SKEW_MS) {
      return cachedToken.token;
    }
    if (pendingToken) {
      return await pendingToken;
    }

    const operationGeneration = tokenProviderGeneration;
    const operation = readClerkToken().then((token) => {
      if (operationGeneration !== tokenProviderGeneration) {
        return token;
      }
      if (!token) {
        cachedToken = null;
        return null;
      }
      try {
        const expiresAtSeconds = decodeRelayJwt(token).exp;
        cachedToken =
          typeof expiresAtSeconds === "number"
            ? { token, expiresAtMillis: expiresAtSeconds * 1_000 }
            : null;
      } catch {
        cachedToken = null;
      }
      return token;
    });
    pendingToken = operation;
    try {
      return await operation;
    } finally {
      if (pendingToken === operation) {
        pendingToken = null;
      }
    }
  };

  const session: ManagedRelaySession = {
    accountId: input.accountId,
    readClerkToken: Effect.fn("clientRuntime.managedRelaySession.readClerkToken")(function* () {
      const nowMillis = yield* Clock.currentTimeMillis;
      return yield* Effect.tryPromise({
        try: () => readCachedClerkToken(nowMillis),
        catch: (cause) =>
          new ManagedRelaySessionError({
            message: "Could not obtain the Launchpad Connect session token.",
            cause,
          }),
      });
    }),
  };
  managedRelaySessionControls.set(session, {
    updateReadClerkToken: (nextReadClerkToken) => {
      readClerkToken = nextReadClerkToken;
      tokenProviderGeneration += 1;
      pendingToken = null;
    },
  });
  return session;
}

export function setManagedRelaySession(
  registry: AtomRegistry.AtomRegistry,
  input: ManagedRelaySessionInput | null,
): void {
  const current = registry.get(managedRelaySessionAtom);
  if (input === null) {
    if (current !== null) {
      registry.set(managedRelaySessionAtom, null);
    }
    return;
  }
  if (current?.accountId === input.accountId) {
    const control = managedRelaySessionControls.get(current);
    if (control) {
      // Clerk can replace its token reader during routine same-account refreshes.
      // Keep the session stable so those refreshes do not invalidate queries or reconnect leases.
      control.updateReadClerkToken(input.readClerkToken);
      return;
    }
  }
  registry.set(managedRelaySessionAtom, createManagedRelaySession(input));
}

export function managedRelayAccountChanges(
  registry: AtomRegistry.AtomRegistry,
): Stream.Stream<string | null> {
  return AtomRegistry.toStream(registry, managedRelaySessionAtom).pipe(
    Stream.map((session) => session?.accountId ?? null),
    Stream.changes,
    Stream.drop(1),
  );
}

function readSessionClerkToken(
  session: ManagedRelaySession,
): Effect.Effect<string, ManagedRelaySessionError> {
  return session.readClerkToken().pipe(
    Effect.filterOrFail(
      (token): token is string => Boolean(token),
      () =>
        new ManagedRelaySessionError({
          message: "The Launchpad Connect session token is unavailable.",
        }),
    ),
  );
}

export const readActiveWorkflowRunsPage = Effect.fn("clientRuntime.readActiveWorkflowRunsPage")(
  function* (session: ManagedRelaySession, query: ActiveWorkflowRunPageQuery) {
    const clerkToken = yield* readSessionClerkToken(session);
    const relay = yield* ManagedRelayTenancy.ManagedRelayTenancyClient;
    return yield* relay.pageActiveWorkflowRuns({ clerkToken, query });
  },
);

export const readBoardAttention = Effect.fn("clientRuntime.readBoardAttention")(function* (
  session: ManagedRelaySession,
) {
  const clerkToken = yield* readSessionClerkToken(session);
  const relay = yield* ManagedRelayTenancy.ManagedRelayTenancyClient;
  return yield* relay.listBoardAttention({ clerkToken });
});

/** Removes an environment from the signed-in account without contacting that environment. */
export const deregisterManagedRelayEnvironment = Effect.fn(
  "clientRuntime.managedRelaySession.deregisterEnvironment",
)(function* (
  registry: AtomRegistry.AtomRegistry,
  input: { readonly accountId: string; readonly environmentId: EnvironmentId },
) {
  const session = registry.get(managedRelaySessionAtom);
  if (!session || session.accountId !== input.accountId) {
    return yield* new ManagedRelaySessionError({
      message: "Sign in to Launchpad Connect before deregistering an environment.",
    });
  }
  const clerkToken = yield* readSessionClerkToken(session);
  const relay = yield* ManagedRelay.ManagedRelayClient;
  yield* relay.unlinkEnvironment({ clerkToken, environmentId: input.environmentId });
});

export function requireClerkToken(
  get: Atom.AtomContext,
  accountId: string,
): Effect.Effect<string, ManagedRelaySessionError> {
  const session = get(managedRelaySessionAtom);
  if (!session || session.accountId !== accountId) {
    return Effect.fail(
      new ManagedRelaySessionError({
        message: "Sign in to Launchpad Connect before loading relay data.",
      }),
    );
  }
  return readSessionClerkToken(session);
}

/** Check the exact source checkout or its existing private relay placement. */
export function createThreadVmRepositoryEligibility<R, E>(
  runtime: Atom.AtomRuntime<
    ManagedRelayTenancy.ManagedRelayTenancyClient | EnvironmentRegistry | R,
    E
  >,
) {
  const inputSchema = Schema.Struct({
    accountId: Schema.String,
    environmentId: EnvironmentId,
    threadId: ThreadId,
    projectId: ProjectId,
    // Recheck when the thread switches checkout while Run on is open.
    checkoutPath: Schema.String,
    binding: Schema.NullOr(Schema.Struct({ generation: Schema.Number, relayUrl: Schema.String })),
  });
  const keySchema = Schema.fromJsonString(inputSchema);
  const encodeKey = Schema.encodeSync(keySchema);
  const decodeKey = Schema.decodeSync(keySchema);
  const inactive = Atom.make(AsyncResult.initial<boolean>());
  const notFound = Schema.is(RelayTenancyNotFoundError);
  const lookup = Atom.family((key: string) =>
    runtime
      .atom((get) =>
        Effect.gen(function* () {
          const input = decodeKey(key);
          const clerkToken = yield* requireClerkToken(get, input.accountId);
          const relay = yield* ManagedRelayTenancy.ManagedRelayTenancyClient;
          const { threadId, environmentId, projectId, binding } = input;
          if (binding) {
            // The source and client can reach the same relay through different URLs.
            const placement = yield* relay
              .getPortableThreadPlacement({ clerkToken, threadId })
              .pipe(
                Effect.catchIf(
                  (error) => isManagedRelayRequestFailedError(error) && notFound(error.cause),
                  () => Effect.succeed(null),
                ),
              );
            return (
              placement?.threadId === threadId &&
              placement.environmentId === environmentId &&
              placement.projectId === projectId &&
              placement.generation === binding.generation
            );
          }
          const environment = yield* EnvironmentRegistry;
          const canonicalKey = yield* environment.run(
            environmentId,
            request(ORCHESTRATION_WS_METHODS.getThreadRepositoryKey, { threadId }),
          );
          if (!canonicalKey) return false;
          return (yield* relay.lookupRepository({ clerkToken, canonicalKey })).match !== null;
        }),
      )
      .pipe(Atom.swr({ staleTime: 0, revalidateOnMount: true })),
  );
  return (input: typeof inputSchema.Type | null) => (input ? lookup(encodeKey(input)) : inactive);
}

export function threadVmRepositoryBlocker(result: AsyncResult.AsyncResult<boolean, unknown>) {
  if (result.waiting || AsyncResult.isInitial(result)) return "Checking repository registration…";
  if (AsyncResult.isFailure(result))
    return "Could not check repository registration. Reopen Run on to retry.";
  return result.value
    ? null
    : "Register this repository in Organization settings or ask an admin for access.";
}

function statusKey(input: {
  readonly accountId: string;
  readonly environment: RelayClientEnvironmentRecord;
}): string {
  return JSON.stringify(input);
}

function parseStatusKey(key: string): {
  readonly accountId: string;
  readonly environment: RelayClientEnvironmentRecord;
} {
  return JSON.parse(key) as {
    readonly accountId: string;
    readonly environment: RelayClientEnvironmentRecord;
  };
}

function endpointMatches(
  left: RelayClientEnvironmentRecord["endpoint"],
  right: RelayClientEnvironmentRecord["endpoint"],
): boolean {
  return (
    left.httpBaseUrl === right.httpBaseUrl &&
    left.wsBaseUrl === right.wsBaseUrl &&
    left.providerKind === right.providerKind
  );
}

function validateEnvironmentStatus(
  environment: RelayClientEnvironmentRecord,
  status: RelayEnvironmentStatusResponse,
): Effect.Effect<RelayEnvironmentStatusResponse, ManagedRelaySnapshotError> {
  if (status.environmentId !== environment.environmentId) {
    return Effect.fail(
      new ManagedRelaySnapshotError({
        message: "Relay returned status for a different environment.",
      }),
    );
  }
  if (!endpointMatches(status.endpoint, environment.endpoint)) {
    return Effect.fail(
      new ManagedRelaySnapshotError({
        message: "Relay returned status for a different endpoint.",
      }),
    );
  }
  if (status.descriptor && status.descriptor.environmentId !== environment.environmentId) {
    return Effect.fail(
      new ManagedRelaySnapshotError({
        message: "Relay returned status descriptor for a different environment.",
      }),
    );
  }
  return Effect.succeed(status);
}

export function readManagedRelaySnapshotState<A>(
  result: AsyncResult.AsyncResult<A, unknown>,
): ManagedRelaySnapshotState<A> {
  let error: string | null = null;
  let errorTraceId: string | null = null;
  if (result._tag === "Failure") {
    const cause = Cause.squash(result.cause);
    error =
      isManagedRelayRequestFailedError(cause) && cause.relayError
        ? relayProtectedErrorMessage(cause.relayError)
        : cause instanceof Error
          ? cause.message
          : "Could not load Launchpad Connect data.";
    errorTraceId = findErrorTraceId(cause);
  }
  return {
    data: Option.getOrNull(AsyncResult.value(result)),
    error,
    errorTraceId,
    isPending: result.waiting,
  };
}

export function createManagedRelayQueryManager(
  runtime: Atom.AtomRuntime<ManagedRelay.ManagedRelayClient>,
  options?: {
    readonly staleTimeMs?: number;
    readonly idleTtlMs?: number;
    readonly onQueryEvent?: (event: ManagedRelayQueryEvent) => void;
  },
) {
  const staleTime = options?.staleTimeMs ?? DEFAULT_STALE_TIME_MS;
  const idleTtl = options?.idleTtlMs ?? DEFAULT_IDLE_TTL_MS;
  const observe = <A, E, R>(
    input: Omit<ManagedRelayQueryEvent, "phase" | "message" | "traceId">,
    effect: Effect.Effect<A, E, R>,
  ): Effect.Effect<A, E, R> =>
    Effect.gen(function* () {
      options?.onQueryEvent?.({ ...input, phase: "start" });
      return yield* effect.pipe(
        Effect.onExit((exit) =>
          Effect.sync(() => {
            if (exit._tag === "Success") {
              options?.onQueryEvent?.({ ...input, phase: "success" });
              return;
            }
            const error = Cause.squash(exit.cause);
            options?.onQueryEvent?.({
              ...input,
              phase: "failure",
              message: error instanceof Error ? error.message : String(error),
              traceId: findErrorTraceId(error),
            });
          }),
        ),
      );
    });

  const environmentsAtom = Atom.family((accountId: string) =>
    runtime
      .atom((get) =>
        Effect.gen(function* () {
          const base = { operation: "environments" as const, accountId };
          const clerkToken = yield* observe(
            { ...base, stage: "clerk-token" },
            requireClerkToken(get, accountId),
          );
          const relay = yield* ManagedRelay.ManagedRelayClient;
          return yield* observe(
            { ...base, stage: "relay-request" },
            relay.listEnvironments({ clerkToken }),
          );
        }),
      )
      .pipe(
        Atom.swr({ staleTime, revalidateOnMount: true }),
        Atom.setIdleTTL(idleTtl),
        Atom.withLabel(`managed-relay:environments:${accountId}`),
      ),
  );

  const devicesAtom = Atom.family((accountId: string) =>
    runtime
      .atom((get) =>
        Effect.gen(function* () {
          const base = { operation: "devices" as const, accountId };
          const clerkToken = yield* observe(
            { ...base, stage: "clerk-token" },
            requireClerkToken(get, accountId),
          );
          const relay = yield* ManagedRelay.ManagedRelayClient;
          return yield* observe(
            { ...base, stage: "relay-request" },
            relay.listDevices({ clerkToken }),
          );
        }),
      )
      .pipe(
        Atom.swr({ staleTime, revalidateOnMount: true }),
        Atom.setIdleTTL(idleTtl),
        Atom.withLabel(`managed-relay:devices:${accountId}`),
      ),
  );

  const environmentStatusAtom = Atom.family((key: string) => {
    const { accountId, environment } = parseStatusKey(key);
    return runtime
      .atom((get) =>
        Effect.gen(function* () {
          const base = {
            operation: "environment-status" as const,
            accountId,
            environmentId: environment.environmentId,
          };
          const clerkToken = yield* observe(
            { ...base, stage: "clerk-token" },
            requireClerkToken(get, accountId),
          );
          const relay = yield* ManagedRelay.ManagedRelayClient;
          const status = yield* observe(
            { ...base, stage: "relay-request" },
            relay.getEnvironmentStatus({
              clerkToken,
              scopes: [RelayEnvironmentStatusScope, RelayEnvironmentConnectScope],
              environmentId: environment.environmentId,
            }),
          );
          return yield* observe(
            { ...base, stage: "validation" },
            validateEnvironmentStatus(environment, status),
          );
        }),
      )
      .pipe(
        Atom.swr({ staleTime, revalidateOnMount: true }),
        Atom.setIdleTTL(idleTtl),
        Atom.withLabel(`managed-relay:environment-status:${key}`),
      );
  });

  return {
    environmentsAtom,
    devicesAtom,
    environmentStatusAtom: (input: {
      readonly accountId: string;
      readonly environment: RelayClientEnvironmentRecord;
    }) => environmentStatusAtom(statusKey(input)),
    refreshEnvironments(registry: AtomRegistry.AtomRegistry, accountId: string): void {
      registry.refresh(environmentsAtom(accountId));
    },
    refreshDevices(registry: AtomRegistry.AtomRegistry, accountId: string): void {
      registry.refresh(devicesAtom(accountId));
    },
    refreshEnvironmentStatus(
      registry: AtomRegistry.AtomRegistry,
      input: {
        readonly accountId: string;
        readonly environment: RelayClientEnvironmentRecord;
      },
    ): void {
      registry.refresh(environmentStatusAtom(statusKey(input)));
    },
  };
}

export interface ManagedRelayOrganizationCatalogSnapshot {
  readonly membership: RelayOrganizationMembership;
  readonly repositories: ReadonlyArray<RelayRepositorySummary>;
  readonly projects: ReadonlyArray<RelayOrganizationProject>;
  readonly projectsUnavailable?: true;
}

/**
 * One shared SWR query for Start, Add Project, and future organization
 * navigation. Keeping these relay-owned records together prevents each
 * surface from issuing its own membership/repository/project waterfall.
 */
export function createManagedRelayOrganizationCatalogQueryManager(
  runtime: Atom.AtomRuntime<ManagedRelayTenancy.ManagedRelayTenancyClient>,
  options?: {
    readonly staleTimeMs?: number;
    readonly idleTtlMs?: number;
    readonly allowMissingProjects?: boolean;
  },
) {
  const staleTime = options?.staleTimeMs ?? DEFAULT_STALE_TIME_MS;
  const idleTtl = options?.idleTtlMs ?? DEFAULT_IDLE_TTL_MS;
  const catalogAtom = Atom.family((accountId: string) =>
    runtime
      .atom((get) =>
        Effect.gen(function* () {
          const clerkToken = yield* requireClerkToken(get, accountId);
          const relay = yield* ManagedRelayTenancy.ManagedRelayTenancyClient;
          const readProjects = relay
            .listOrganizationProjects({ clerkToken })
            .pipe(
              Effect.map(
                (
                  projects,
                ): Pick<
                  ManagedRelayOrganizationCatalogSnapshot,
                  "projects" | "projectsUnavailable"
                > => ({ projects }),
              ),
            );
          const { membership, repositories, projectCatalog } = yield* Effect.all(
            {
              membership: relay.getOrganization({ clerkToken }),
              repositories: relay.listRepositories({ clerkToken }),
              projectCatalog: options?.allowMissingProjects
                ? readProjects.pipe(
                    Effect.orElseSucceed(() => ({
                      projects: [],
                      projectsUnavailable: true as const,
                    })),
                  )
                : readProjects,
            },
            { concurrency: "unbounded" },
          );
          return { membership, repositories, ...projectCatalog };
        }),
      )
      .pipe(
        Atom.swr({ staleTime, revalidateOnMount: true }),
        Atom.setIdleTTL(idleTtl),
        Atom.withLabel(
          `managed-relay:organization-catalog:${accountId}${options?.allowMissingProjects ? ":workflows" : ""}`,
        ),
      ),
  );

  return {
    catalogAtom,
    refresh(registry: AtomRegistry.AtomRegistry, accountId: string): void {
      registry.refresh(catalogAtom(accountId));
    },
  };
}

/** The picker subscribes only while open. Changing account or organization starts a new read. */
export function createOrganizationSkillSuggestions(
  runtime: Atom.AtomRuntime<ManagedRelayTenancy.ManagedRelayTenancyClient>,
) {
  const keySchema = Schema.fromJsonString(
    Schema.Tuple([Schema.String, Schema.NullOr(Schema.String)]),
  );
  const encode = Schema.encodeSync(keySchema);
  const decode = Schema.decodeSync(keySchema);
  const inactive = Atom.make(AsyncResult.initial<{ name: string; description: string }[]>());
  const suggestions = Atom.family((key: string) =>
    runtime.atom((get) =>
      Effect.gen(function* () {
        const [accountId, organizationId] = decode(key);
        const clerkToken = yield* requireClerkToken(get, accountId);
        const relay = yield* ManagedRelayTenancy.ManagedRelayTenancyClient;
        if (organizationId) {
          const membership = yield* relay.getOrganization({ clerkToken });
          if (membership.organization.organizationId !== organizationId) {
            return yield* new ManagedRelaySessionError({
              message: "The active organization changed. Reopen the workflow to choose skills.",
            });
          }
        }
        const skills = yield* relay.listSkills({ clerkToken });
        return skills.map(({ name, description }) => ({ name, description }));
      }),
    ),
  );
  return (accountId: string | null, organizationId?: string) =>
    accountId ? suggestions(encode([accountId, organizationId ?? null])) : inactive;
}

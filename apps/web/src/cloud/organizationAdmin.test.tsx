import { act, useLayoutEffect } from "react";
import { create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, expect, vi } from "vite-plus/test";
import { it } from "@effect/vitest";
import * as Cause from "effect/Cause";
import * as Queue from "effect/Queue";
import * as Effect from "effect/Effect";
import {
  ManagedRelay,
  ManagedRelayTenancy,
  setManagedRelaySession,
} from "@t3tools/client-runtime/relay";
import {
  RelayOrganizationId,
  RelayRepositoryId,
  type RelayGithubConnection,
  type RelayGithubInstallationCandidate,
  type RelayOrganizationMembership,
  type RelayRepositorySummary,
} from "@t3tools/contracts/relay";

const fixture = vi.hoisted(() => ({
  getToken: vi.fn(async () => "token"),
  userId: "account",
  sessionId: "session-a",
  runPromise: undefined as unknown as <A, E>(
    program: Effect.Effect<A, E, ManagedRelayTenancy.ManagedRelayTenancyClient>,
  ) => Promise<A>,
  client: undefined as unknown as ManagedRelayTenancy.ManagedRelayTenancyClient["Service"],
}));
vi.mock("@clerk/react", () => ({
  useAuth: () => ({
    isSignedIn: true,
    userId: fixture.userId,
    sessionId: fixture.sessionId,
    getToken: fixture.getToken,
  }),
}));
vi.mock("./publicConfig", () => ({ resolveRelayClerkTokenOptions: () => ({}) }));
vi.mock("./linkEnvironment", () => ({ decodedRelayClientError: () => (error: unknown) => error }));
vi.mock("../lib/runtime", async () => {
  const Context = await import("effect/Context");
  const Effect = await import("effect/Effect");
  const Layer = await import("effect/Layer");
  const { ManagedRelayTenancy } = await import("@t3tools/client-runtime/relay");
  const context = () => Context.make(ManagedRelayTenancy.ManagedRelayTenancyClient, fixture.client);
  return {
    runtimeContextLayer: Layer.empty,
    runtime: {
      contextEffect: Effect.sync(context),
      runPromise: <A, E>(
        program: Effect.Effect<A, E, ManagedRelayTenancy.ManagedRelayTenancyClient>,
      ) => fixture.runPromise(program),
    },
  };
});

import { appAtomRegistry, AppAtomRegistryProvider } from "../rpc/atomRegistry";
import { useManagedRelayOrganizationCatalog } from "./managedRelayState";
import { useOrganizationAdmin } from "./organizationAdmin";

const membership: RelayOrganizationMembership = {
  organization: {
    organizationId: RelayOrganizationId.make("organization"),
    name: "Organization",
    createdAt: "2026-10-20",
  },
  userId: "account",
  role: "admin",
  joinedAt: "2026-10-20",
};
const repository: RelayRepositorySummary = {
  repository: {
    repositoryId: RelayRepositoryId.make("repository"),
    organizationId: membership.organization.organizationId,
    name: "Registered repository",
    canonicalKeys: ["github.com/acme/repository"],
    createdAt: "2026-10-20",
  },
  role: "maintainer",
};
let remoteRepositories: ReadonlyArray<RelayRepositorySummary>;
let admin: ReturnType<typeof useOrganizationAdmin>;
let catalog: ReturnType<typeof useManagedRelayOrganizationCatalog>;
let renderer: ReactTestRenderer | undefined;
function Probe() {
  const currentAdmin = useOrganizationAdmin();
  const currentCatalog = useManagedRelayOrganizationCatalog();
  useLayoutEffect(() => {
    admin = currentAdmin;
    catalog = currentCatalog;
  });
  return null;
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  appAtomRegistry.reset();
  fixture.userId = "account";
  fixture.sessionId = "session-a";
  fixture.getToken.mockReset().mockResolvedValue("token");
  remoteRepositories = [];
  fixture.client = {
    getOrganization: () => Effect.succeed(membership),
    getAccessRemoval: () =>
      Effect.succeed({ revision: 0, status: "completed", pendingEnvironmentIds: [] }),
    listMembers: () => Effect.succeed([]),
    listRepositories: () => Effect.succeed(remoteRepositories),
    listOrganizationProjects: () => Effect.succeed([]),
    listInvitations: () => Effect.succeed([]),
    listProviderAccounts: () => Effect.succeed([]),
    listAccess: () => Effect.succeed([]),
    listMachines: () => Effect.succeed([]),
    listSkills: () => Effect.succeed([]),
    getGithubConnection: () => Effect.succeed({ connection: null, configured: false }),
    registerRepository: () =>
      Effect.sync(() => {
        remoteRepositories = [repository];
        return repository;
      }),
    deleteRepository: () =>
      Effect.sync(() => {
        remoteRepositories = [];
        return { ok: true };
      }),
  } as unknown as ManagedRelayTenancy.ManagedRelayTenancyClient["Service"];
  setManagedRelaySession(appAtomRegistry, {
    accountId: "account",
    readClerkToken: async () => "token",
  });
});
afterEach(async () => {
  await act(async () => renderer?.unmount());
  renderer = undefined;
  appAtomRegistry.reset();
  vi.unstubAllGlobals();
});

const runRelayRequests = Effect.gen(function* () {
  const calls = yield* Queue.unbounded<Effect.Effect<void>>();
  fixture.runPromise = <A, E>(
    program: Effect.Effect<A, E, ManagedRelayTenancy.ManagedRelayTenancyClient>,
  ) =>
    new Promise<A>((resolve, reject) => {
      Queue.offerUnsafe(
        calls,
        program.pipe(
          Effect.provideService(ManagedRelayTenancy.ManagedRelayTenancyClient, fixture.client),
          Effect.matchCause({
            onFailure: (cause) => reject(Cause.squash(cause)),
            onSuccess: resolve,
          }),
        ),
      );
    });
  yield* Effect.forever(
    Queue.take(calls).pipe(Effect.flatMap((call) => Effect.forkScoped(call))),
  ).pipe(Effect.forkScoped);
});

it.effect(
  "updates an already-mounted repository catalog after registration and removal in Settings",
  () =>
    Effect.gen(function* () {
      yield* runRelayRequests;
      yield* Effect.promise(async () => {
        await act(async () => {
          renderer = create(
            <AppAtomRegistryProvider>
              <Probe />
            </AppAtomRegistryProvider>,
          );
        });
        await act(async () => admin.refresh());
        expect(admin.snapshot?.repositories).toEqual([]);
        expect(catalog.data?.repositories).toEqual([]);

        await act(async () => {
          expect(
            await admin.registerRepository({
              name: repository.repository.name,
              canonicalKey: repository.repository.canonicalKeys[0]!,
            }),
          ).toBe(true);
        });
        expect(admin.snapshot?.repositories).toEqual([repository]);
        expect(catalog.data?.repositories).toEqual([repository]);

        await act(async () => {
          expect(await admin.deleteRepository(repository.repository.repositoryId)).toBe(true);
        });
        expect(admin.snapshot?.repositories).toEqual([]);
        expect(catalog.data?.repositories).toEqual([]);
      });
    }),
);

async function mountAdmin() {
  await act(async () => {
    renderer = create(
      <AppAtomRegistryProvider>
        <Probe key={fixture.sessionId} />
      </AppAtomRegistryProvider>,
    );
  });
  await act(async () => admin.refresh());
}

function deferred<A>() {
  let resolve!: (value: A) => void;
  const promise = new Promise<A>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

it.effect("confirms the join before reloading the new organization", () =>
  Effect.gen(function* () {
    yield* runRelayRequests;
    yield* Effect.promise(async () => {
      const joinedMembership: RelayOrganizationMembership = {
        ...membership,
        organization: {
          ...membership.organization,
          organizationId: RelayOrganizationId.make("inviting-organization"),
          name: "Inviting organization",
        },
        role: "member",
      };
      const reloadStarted = deferred<void>();
      const releaseReload = deferred<void>();
      const reloadError = new ManagedRelay.ManagedRelayRequestFailedError({
        action: "list relay organization members",
        cause: "Members request failed",
      });
      let currentMembership = membership;
      let failReload = true;
      fixture.client = {
        ...fixture.client,
        acceptInvitation: () => Effect.sync(() => (currentMembership = joinedMembership)),
        getOrganization: () => Effect.sync(() => currentMembership),
        listMembers: () =>
          currentMembership === membership || !failReload
            ? Effect.succeed([])
            : Effect.promise(() => {
                reloadStarted.resolve();
                return releaseReload.promise;
              }).pipe(Effect.andThen(Effect.fail(reloadError))),
      };
      await mountAdmin();
      expect(admin.snapshot?.membership).toEqual(membership);

      const onJoined = vi.fn();
      let accepting!: Promise<boolean>;
      await act(async () => {
        accepting = admin.acceptInvitation("test-token", onJoined);
        await reloadStarted.promise;
      });

      expect(onJoined).toHaveBeenCalledTimes(1);
      expect(admin.joinedOrganizationName).toBe("Inviting organization");
      expect(admin.snapshot).toBeNull();
      await act(async () => {
        releaseReload.resolve();
        expect(await accepting).toBe(true);
      });
      expect(admin.error).toBe(reloadError.message);
      expect(admin.joinedOrganizationName).toBe("Inviting organization");
      failReload = false;
      await act(async () => admin.refresh());
      expect(admin.error).toBeNull();
      expect(admin.snapshot?.membership).toEqual(joinedMembership);
      expect(admin.joinedOrganizationName).toBe("Inviting organization");

      currentMembership = {
        ...joinedMembership,
        organization: {
          ...joinedMembership.organization,
          organizationId: RelayOrganizationId.make("different-organization"),
        },
      };
      failReload = true;
      await act(async () => admin.refresh());
      expect(admin.error).toBe(reloadError.message);
      expect(admin.joinedOrganizationName).toBeNull();
      expect(admin.snapshot).toBeNull();

      failReload = false;
      await act(async () => admin.refresh());
      expect(admin.snapshot?.membership).toEqual(currentMembership);
      expect(admin.joinedOrganizationName).toBeNull();
    });
  }),
);

for (const outcome of ["success", "failure"] as const) {
  it.effect(`ignores a late invitation ${outcome} after switching accounts`, () =>
    Effect.gen(function* () {
      yield* runRelayRequests;
      yield* Effect.promise(async () => {
        fixture.getToken.mockImplementation(async () => fixture.userId);
        const requestSent = deferred<void>();
        const releaseResponse = deferred<void>();
        const getOrganization = vi.fn<
          ManagedRelayTenancy.ManagedRelayTenancyClient["Service"]["getOrganization"]
        >(({ clerkToken }) => Effect.succeed({ ...membership, userId: clerkToken }));
        const oldError = new ManagedRelay.ManagedRelayRequestFailedError({
          action: "accept relay invitation",
          cause: "Invite failed for the previous account",
        });
        fixture.client = {
          ...fixture.client,
          getOrganization,
          acceptInvitation: () =>
            Effect.promise(() => {
              requestSent.resolve();
              return releaseResponse.promise;
            }).pipe(
              Effect.andThen(
                outcome === "success" ? Effect.succeed(membership) : Effect.fail(oldError),
              ),
            ),
        };
        await mountAdmin();
        const onJoined = vi.fn();
        let accepting!: Promise<boolean>;
        await act(async () => {
          accepting = admin.acceptInvitation("test-token", onJoined);
          await requestSent.promise;
        });
        expect(admin.busy).toBe(true);

        fixture.userId = "other-account";
        fixture.sessionId = "session-b";
        await act(async () => {
          renderer!.update(
            <AppAtomRegistryProvider>
              <Probe key={fixture.sessionId} />
            </AppAtomRegistryProvider>,
          );
        });
        await act(async () => admin.refresh());
        expect(admin.snapshot?.membership.userId).toBe("other-account");
        expect(admin.busy).toBe(false);
        getOrganization.mockClear();

        await act(async () => {
          releaseResponse.resolve();
          expect(await accepting).toBe(false);
        });
        expect(getOrganization).not.toHaveBeenCalled();
        expect(onJoined).not.toHaveBeenCalled();
        expect(admin.error).toBeNull();
        expect(admin.joinedOrganizationName).toBeNull();
        expect(admin.snapshot?.membership.userId).toBe("other-account");
      });
    }),
  );
}

it.effect("waits for fresh repository grants when refreshing a cached catalog", () =>
  Effect.gen(function* () {
    yield* runRelayRequests;
    yield* Effect.promise(async () => {
      const started = deferred<void>();
      const grants = deferred<ReadonlyArray<RelayRepositorySummary>>();
      let delayed = false;
      fixture.client = {
        ...fixture.client,
        listRepositories: () =>
          delayed
            ? Effect.promise(() => {
                started.resolve();
                return grants.promise;
              })
            : Effect.succeed([]),
      };
      await mountAdmin();
      expect(catalog.data?.repositories).toEqual([]);
      delayed = true;
      let finished = false;
      let refreshed!: Promise<void>;
      await act(async () => {
        refreshed = catalog.refresh().then(() => {
          finished = true;
        });
        await started.promise;
      });
      expect(finished).toBe(false);
      expect(catalog.data?.repositories).toEqual([]);
      await act(async () => {
        grants.resolve([repository]);
        await refreshed;
      });
      expect(catalog.data?.repositories).toEqual([repository]);
    });
  }),
);

it.effect("retains GitHub data as unverified until its own reads recover", () =>
  Effect.gen(function* () {
    yield* runRelayRequests;
    yield* Effect.promise(async () => {
      const connection: RelayGithubConnection = {
        installationId: "installation",
        accountLogin: "acme",
        accountType: "Organization",
        connectedByUserId: "account",
        connectedAt: "2026-10-20",
      };
      const mutationError = new ManagedRelay.ManagedRelayRequestFailedError({
        action: "register relay repository",
        cause: "Registration failed",
      });
      const connectionError = new ManagedRelay.ManagedRelayRequestFailedError({
        action: "read relay GitHub connection",
        cause: "Connection check failed",
      });
      const repositoriesError = new ManagedRelay.ManagedRelayRequestFailedError({
        action: "list relay GitHub repositories",
        cause: "Installation token rejected",
      });
      let readFailure: "connection" | "repositories" | null = null;
      let installationId = connection.installationId;
      fixture.client = {
        ...fixture.client,
        getGithubConnection: () =>
          readFailure === "connection"
            ? Effect.fail(connectionError)
            : Effect.succeed({
                connection: { ...connection, installationId },
                installUrl: "https://example.test/install",
                appSlug: null,
                setupCallbackUrl: null,
              }),
        listGithubRepositories: () =>
          readFailure === "repositories" ? Effect.fail(repositoriesError) : Effect.succeed([]),
        registerRepository: () => Effect.fail(mutationError),
      };
      await mountAdmin();
      expect(admin.snapshot?.github.connection).toEqual(connection);
      expect(admin.githubReadError).toBeNull();

      await act(async () => {
        await admin.registerRepository({
          name: "Repository",
          canonicalKey: "github.com/acme/repository",
        });
      });
      expect(admin.error).toBe(mutationError.message);
      expect(admin.githubReadError).toBeNull();

      readFailure = "connection";
      await act(async () => admin.refresh());
      expect(admin.githubReadError).toBe(connectionError.message);
      expect(admin.githubConnectionVerified).toBe(false);
      expect(admin.snapshot?.github.connection).toEqual(connection);

      readFailure = "repositories";
      await act(async () => admin.refresh());
      expect(admin.githubReadError).toBe(repositoriesError.message);
      expect(admin.githubConnectionVerified).toBe(true);
      expect(admin.snapshot?.github.connection).toEqual(connection);

      installationId = "replacement";
      await act(async () => admin.refresh());
      expect(admin.githubReadError).toBe(repositoriesError.message);
      expect(admin.githubConnectionVerified).toBe(false);
      expect(admin.snapshot?.github.connection).toEqual(connection);

      readFailure = null;
      await act(async () => admin.refresh());
      expect(admin.githubReadError).toBeNull();
      expect(admin.error).toBeNull();
      expect(admin.githubConnectionVerified).toBe(true);
      expect(admin.snapshot?.github.connection).toEqual({ ...connection, installationId });
    });
  }),
);

it.effect("installation lookup can be retried without setting a global settings error", () =>
  Effect.gen(function* () {
    yield* runRelayRequests;
    yield* Effect.promise(async () => {
      const error = new ManagedRelay.ManagedRelayRequestFailedError({
        action: "list relay GitHub installations",
        cause: "Upstream unavailable",
      });
      const installation: RelayGithubInstallationCandidate = {
        installationId: "installation",
        accountLogin: "acme",
        accountType: "Organization",
        createdAt: "2026-10-20",
        connected: false,
      };
      const list = vi
        .fn<ManagedRelayTenancy.ManagedRelayTenancyClient["Service"]["listGithubInstallations"]>()
        .mockReturnValueOnce(Effect.fail(error))
        .mockReturnValueOnce(Effect.succeed([installation]));
      fixture.client = { ...fixture.client, listGithubInstallations: list };
      await mountAdmin();

      await expect(admin.listGithubInstallations()).rejects.toThrow(error.message);
      expect(admin.error).toBeNull();
      expect(admin.githubReadError).toBeNull();
      await expect(admin.listGithubInstallations()).resolves.toEqual([installation]);
      expect(list).toHaveBeenCalledTimes(2);
      expect(admin.error).toBeNull();
    });
  }),
);

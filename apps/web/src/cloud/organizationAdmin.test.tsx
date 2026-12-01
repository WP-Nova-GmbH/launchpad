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
  RelayTenancyConflictError,
  type RelayGithubConnection,
  type RelayGithubRepository,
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
const githubRepository: RelayGithubRepository = {
  fullName: "acme/repository",
  name: "repository",
  defaultBranch: "main",
  isPrivate: true,
  canonicalKey: "github.com/acme/repository",
  registered: false,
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
        return repository.repository;
      }),
    lookupRepository: ({ canonicalKey }: { canonicalKey: string }) =>
      Effect.succeed({
        match:
          remoteRepositories.find((entry) =>
            entry.repository.canonicalKeys.includes(canonicalKey),
          ) ?? null,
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
  "confirms registration and refreshes the repository catalog before settings finish reloading",
  () =>
    Effect.gen(function* () {
      yield* runRelayRequests;
      yield* Effect.promise(async () => {
        const saveStarted = deferred<void>();
        const releaseSave = deferred<void>();
        const refreshStarted = deferred<void>();
        const releaseRefresh = deferred<void>();
        const connection: RelayGithubConnection = {
          installationId: "installation",
          accountLogin: "acme",
          accountType: "Organization",
          connectedByUserId: "account",
          connectedAt: "2026-10-20",
        };
        const githubResponse = {
          connection,
          installUrl: null,
          appSlug: null,
          setupCallbackUrl: null,
        };
        const refreshError = new ManagedRelay.ManagedRelayRequestFailedError({
          action: "read relay GitHub connection",
          cause: "Connection check failed",
        });
        const renameError = new ManagedRelay.ManagedRelayRequestFailedError({
          action: "rename relay organization",
          cause: "Rename failed",
        });
        const register = fixture.client.registerRepository;
        let holdRefresh = false;
        fixture.client = {
          ...fixture.client,
          renameOrganization: () => Effect.fail(renameError),
          registerRepository: vi.fn((input) =>
            Effect.promise(() => {
              saveStarted.resolve();
              return releaseSave.promise;
            }).pipe(Effect.andThen(register(input))),
          ),
          getGithubConnection: () =>
            holdRefresh
              ? Effect.promise(() => {
                  refreshStarted.resolve();
                  return releaseRefresh.promise;
                }).pipe(Effect.andThen(Effect.fail(refreshError)))
              : Effect.succeed(githubResponse),
          listGithubRepositories: () =>
            Effect.succeed([{ ...githubRepository, registered: remoteRepositories.length > 0 }]),
        };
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

        const input = {
          name: repository.repository.name,
          canonicalKey: githubRepository.canonicalKey,
        };
        let registration!: Promise<boolean>;
        holdRefresh = true;
        await act(async () => {
          registration = admin.registerRepository(input, "github");
          expect(await admin.registerRepository(input, "checkout")).toBe(false);
          await saveStarted.promise;
        });
        expect(fixture.client.registerRepository).toHaveBeenCalledTimes(1);
        expect(fixture.client.registerRepository).toHaveBeenCalledWith({
          clerkToken: "token",
          payload: { ...input, expectedOrganizationId: membership.organization.organizationId },
        });
        expect(admin.repositoryRegistration).toMatchObject({
          ...input,
          source: "github",
          status: "pending",
        });
        expect(admin.snapshot?.githubRepositories).toEqual([githubRepository]);

        await act(async () => {
          releaseSave.resolve();
          await refreshStarted.promise;
          expect(await registration).toBe(true);
        });
        expect(admin.loading).toBe(true);
        expect(admin.githubRecheckRequired).toBe(false);
        expect(admin.busy).toBe(false);
        expect(admin.repositoryRegistration?.status).toBe("registered");
        expect(admin.snapshot?.githubRepositories).toEqual([
          { ...githubRepository, registered: true },
        ]);
        expect(admin.snapshot?.repositories).toEqual([repository]);
        expect(catalog.data?.repositories).toEqual([repository]);

        await act(async () => {
          expect(await admin.renameOrganization("New name")).toBe(false);
        });
        expect(admin.error).toBe(renameError.message);
        await act(async () => {
          releaseRefresh.resolve();
        });
        expect(admin.error).toBe(renameError.message);
        expect(admin.actionError).toBe(renameError.message);
        expect(admin.loadError).toBe(refreshError.message);
        expect(admin.githubReadError).toBe(refreshError.message);
        expect(admin.repositoryRegistration?.status).toBe("registered");
        expect(admin.snapshot?.githubRepositories[0]?.registered).toBe(true);

        holdRefresh = false;
        await act(async () => {
          expect(await admin.deleteRepository(repository.repository.repositoryId)).toBe(true);
        });
        expect(admin.snapshot?.repositories).toEqual([]);
        expect(catalog.data?.repositories).toEqual([]);
        expect(admin.repositoryRegistration).toBeNull();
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

it.effect("blocks stale GitHub writes until a foreground recheck succeeds", () =>
  Effect.gen(function* () {
    yield* runRelayRequests;
    yield* Effect.promise(async () => {
      const readStarted = deferred<void>();
      const releaseRead = deferred<void>();
      const readError = new ManagedRelay.ManagedRelayRequestFailedError({
        action: "list relay organization members",
        cause: "Members request failed",
      });
      const register = vi.fn(fixture.client.registerRepository);
      let holdRead = false;
      fixture.client = {
        ...fixture.client,
        registerRepository: register,
        listMembers: () =>
          holdRead
            ? Effect.promise(() => {
                readStarted.resolve();
                return releaseRead.promise;
              }).pipe(Effect.andThen(Effect.fail(readError)))
            : Effect.succeed([]),
      };
      await mountAdmin();
      const registerFromPreviousRender = admin.registerRepository;
      const input = { name: githubRepository.name, canonicalKey: githubRepository.canonicalKey };
      holdRead = true;
      let recheck!: Promise<void>;
      await act(async () => {
        recheck = admin.refresh();
        await readStarted.promise;
        expect(await registerFromPreviousRender(input, "github")).toBe(false);
      });
      expect(admin.githubRecheckRequired).toBe(true);
      await act(async () => {
        releaseRead.resolve();
        await recheck;
        expect(await admin.registerRepository(input, "github")).toBe(false);
      });
      expect(admin.loading).toBe(false);
      expect(admin.githubRecheckRequired).toBe(true);
      expect(register).not.toHaveBeenCalled();

      holdRead = false;
      await act(async () => admin.refresh());
      expect(admin.githubRecheckRequired).toBe(false);
      await act(async () => {
        expect(await admin.registerRepository(input, "github")).toBe(true);
      });
      expect(register).toHaveBeenCalledTimes(1);
    });
  }),
);

it.effect.each(["before lookup finishes", "after lookup finishes", "before the attempt"] as const)(
  "uses authoritative registration confirmation when settings refreshed %s",
  (ordering) =>
    Effect.gen(function* () {
      yield* runRelayRequests;
      yield* Effect.promise(async () => {
        const lookupStarted = deferred<void>();
        const releaseLookup = deferred<void>();
        const timeout = new ManagedRelay.ManagedRelayRequestTimeoutError({
          activity: "Relay repository registration",
          timeoutMs: 15_000,
          traceId: null,
        });
        if (ordering === "before the attempt") remoteRepositories = [repository];
        const register = vi.fn(() =>
          Effect.sync(() => {
            remoteRepositories = ordering === "before the attempt" ? [] : [repository];
          }).pipe(Effect.andThen(Effect.fail(timeout))),
        );
        fixture.client = {
          ...fixture.client,
          registerRepository: register,
          lookupRepository: vi.fn(() =>
            Effect.promise(() => {
              lookupStarted.resolve();
              return releaseLookup.promise;
            }).pipe(Effect.andThen(Effect.fail(timeout))),
          ),
        };
        await mountAdmin();
        const input = { name: githubRepository.name, canonicalKey: githubRepository.canonicalKey };
        let registration!: Promise<boolean>;
        await act(async () => {
          registration = admin.registerRepository(input, "manual");
          await lookupStarted.promise;
        });
        expect(admin.repositoryRegistration).toMatchObject({
          status: "pending",
          checking: true,
        });
        if (ordering === "before lookup finishes") {
          await act(async () => admin.refresh());
        }
        await act(async () => {
          releaseLookup.resolve();
          expect(await registration).toBe(ordering === "before lookup finishes");
        });
        if (ordering === "after lookup finishes") {
          expect(admin.unconfirmedRepositoryKeys.has(input.canonicalKey)).toBe(true);
          const checkFromPreviousRender = admin.registerRepository;
          await act(async () => admin.refresh());
          await act(async () => {
            expect(await checkFromPreviousRender(input, "manual")).toBe(false);
          });
          expect(fixture.client.lookupRepository).toHaveBeenCalledTimes(1);
        }
        if (ordering === "before the attempt") {
          expect(admin.unconfirmedRepositoryKeys.has(input.canonicalKey)).toBe(true);
          expect(admin.repositoryRegistration?.status).toBe("unconfirmed");
        } else {
          expect(admin.unconfirmedRepositoryKeys.size).toBe(0);
          expect(admin.repositoryRegistration).toMatchObject({
            status: "registered",
            repositoryId: repository.repository.repositoryId,
          });
        }
        if (ordering === "after lookup finishes") {
          remoteRepositories = [
            {
              ...repository,
              repository: { ...repository.repository, canonicalKeys: ["github.com/acme/new-key"] },
            },
          ];
          await act(async () => admin.refresh());
          expect(admin.repositoryRegistration).toBeNull();
          expect(admin.unconfirmedRepositoryKeys.size).toBe(0);
        }
        expect(register).toHaveBeenCalledTimes(1);
      });
    }),
);

it.effect("ignores registration from controls for the previously displayed organization", () =>
  Effect.gen(function* () {
    yield* runRelayRequests;
    yield* Effect.promise(async () => {
      let currentMembership = membership;
      const register = vi.fn(fixture.client.registerRepository);
      fixture.client = {
        ...fixture.client,
        getOrganization: () => Effect.sync(() => currentMembership),
        registerRepository: register,
      };
      await mountAdmin();
      const registerFromPreviousPage = admin.registerRepository;
      currentMembership = {
        ...membership,
        organization: {
          ...membership.organization,
          organizationId: RelayOrganizationId.make("different-organization"),
        },
      };
      await act(async () => admin.refresh());
      await act(async () => {
        expect(
          await registerFromPreviousPage(
            {
              name: githubRepository.name,
              canonicalKey: githubRepository.canonicalKey,
            },
            "github",
          ),
        ).toBe(false);
      });
      expect(register).not.toHaveBeenCalled();
    });
  }),
);

it.effect.each(["timeout", "duplicate", "unreachable lookup"] as const)(
  "confirms a registered repository by its canonical key after %s",
  (scenario) =>
    Effect.gen(function* () {
      yield* runRelayRequests;
      yield* Effect.promise(async () => {
        const timeout = new ManagedRelay.ManagedRelayRequestTimeoutError({
          activity: "Relay repository registration",
          timeoutMs: 15_000,
          traceId: null,
        });
        const existing = { ...repository, role: "developer" } as const;
        const access = [
          {
            userId: "account",
            role: "developer",
            grantedAt: "2026-10-19",
            identity: null,
          },
        ] as const;
        const accessStarted = deferred<void>();
        const releaseAccess = deferred<typeof access>();
        const oldGithubRepository = {
          ...githubRepository,
          fullName: "acme/another-key",
          name: "another-key",
          canonicalKey: "github.com/acme/another-key",
        };
        let holdAccess = false;
        if (scenario === "duplicate") {
          remoteRepositories = [
            {
              ...existing,
              repository: {
                ...existing.repository,
                canonicalKeys: [oldGithubRepository.canonicalKey],
              },
            },
          ];
        }
        const failure =
          scenario === "duplicate"
            ? new ManagedRelay.ManagedRelayRequestFailedError({
                action: "register relay repository",
                cause: "Duplicate key",
                relayError: new RelayTenancyConflictError({
                  code: "tenancy_conflict",
                  reason: "canonical_key_taken",
                  traceId: "test-registration",
                }),
              })
            : timeout;
        const register = vi.fn(() =>
          Effect.sync(() => {
            remoteRepositories = [existing];
          }).pipe(Effect.andThen(Effect.fail(failure))),
        );
        const lookup =
          vi.fn<ManagedRelayTenancy.ManagedRelayTenancyClient["Service"]["lookupRepository"]>();
        if (scenario === "unreachable lookup") {
          lookup.mockReturnValueOnce(Effect.fail(timeout));
        }
        lookup.mockReturnValue(Effect.succeed({ match: existing }));
        fixture.client = {
          ...fixture.client,
          registerRepository: register,
          lookupRepository: lookup,
          getGithubConnection: () =>
            Effect.succeed({
              connection: {
                installationId: "installation",
                accountLogin: "acme",
                accountType: "Organization",
                connectedByUserId: "account",
                connectedAt: "2026-10-20",
              },
              installUrl: null,
              appSlug: null,
              setupCallbackUrl: null,
            }),
          listGithubRepositories: () =>
            Effect.succeed(
              [oldGithubRepository, githubRepository].map((candidate) => ({
                ...candidate,
                registered: remoteRepositories.some(({ repository }) =>
                  repository.canonicalKeys.includes(candidate.canonicalKey),
                ),
              })),
            ),
          listAccess: () =>
            holdAccess
              ? Effect.promise(() => {
                  accessStarted.resolve();
                  return releaseAccess.promise;
                })
              : Effect.succeed(access),
        };
        await mountAdmin();
        if (scenario === "duplicate") {
          expect(admin.snapshot?.githubRepositories[0]?.registered).toBe(true);
        }
        holdAccess = true;
        const input = { name: "Proposed name", canonicalKey: githubRepository.canonicalKey };
        await act(async () => {
          expect(await admin.registerRepository(input, "manual")).toBe(
            scenario !== "unreachable lookup",
          );
        });
        if (scenario === "unreachable lookup") {
          expect(admin.repositoryRegistration?.status).toBe("unconfirmed");
          expect(admin.unconfirmedRepositoryKeys).toEqual(new Set([input.canonicalKey]));
          await act(async () => {
            expect(
              await admin.registerRepository({ ...input, canonicalKey: "acme/typo" }, "manual"),
            ).toBe(false);
          });
          expect(admin.repositoryRegistration).toMatchObject({
            status: "failed",
            canonicalKey: "acme/typo",
            message: expect.stringContaining("host/owner/repo"),
          });
          expect(admin.unconfirmedRepositoryKeys).toEqual(new Set([input.canonicalKey]));
          await act(async () => {
            expect(await admin.registerRepository({ ...input, name: "" }, "manual")).toBe(true);
          });
        }
        expect(register).toHaveBeenCalledTimes(1);
        expect(lookup).toHaveBeenLastCalledWith({
          clerkToken: "token",
          canonicalKey: input.canonicalKey,
        });
        expect(admin.repositoryRegistration).toMatchObject({
          status: "registered",
          name: existing.repository.name,
        });
        expect(admin.unconfirmedRepositoryKeys.size).toBe(0);
        expect(admin.snapshot?.githubRepositories).toEqual([
          oldGithubRepository,
          { ...githubRepository, registered: true },
        ]);
        expect(admin.snapshot?.repositories).toEqual([existing]);
        expect(admin.snapshot?.access.get(existing.repository.repositoryId)).toEqual(
          scenario === "duplicate" ? access : undefined,
        );
        await act(async () => {
          await accessStarted.promise;
          releaseAccess.resolve(access);
          await admin.refresh();
        });
        expect(admin.snapshot?.access.get(existing.repository.repositoryId)).toEqual(access);
      });
    }),
);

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
        expect(
          await admin.registerRepository(
            {
              name: "Repository",
              canonicalKey: "github.com/acme/repository",
            },
            "github",
          ),
        ).toBe(false);
      });
      expect(admin.error).toBeNull();
      expect(admin.repositoryRegistration).toEqual({
        source: "github",
        name: "Repository",
        canonicalKey: "github.com/acme/repository",
        status: "failed",
        message: mutationError.message,
      });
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

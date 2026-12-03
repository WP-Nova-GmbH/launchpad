import { useAuth } from "@clerk/react";
import { RepositoryAccessRemovalStatus } from "@t3tools/contracts";
import {
  RelayRegisterRepositoryRequest,
  RelayRepositoryCanonicalKey,
} from "@t3tools/contracts/relay";
import * as Schema from "effect/Schema";
import { ManagedRelay, ManagedRelayTenancy } from "@t3tools/client-runtime/relay";
import type {
  RelayGithubConnectionResponse,
  RelayGithubInstallResponse,
  RelayGithubInstallationCandidate,
  RelayGithubRepository,
  RelayInvitation,
  RelayRepositoryAccessEntry,
  RelayInvitationId,
  RelayMachine,
  RelayMachineId,
  RelayMachineRole,
  RelayOrgRole,
  RelayOrganizationMember,
  RelayOrganizationMembership,
  RelayOrganizationSkill,
  RelayOrganizationSkillFiles,
  RelayOrganizationSkillName,
  RelayProviderAccount,
  RelayProviderAccountProvider,
  RelayRepository,
  RelayRepositoryId,
  RelaySaveProviderAccountRequest,
  RelayRepositoryRole,
  RelayRepositorySummary,
} from "@t3tools/contracts/relay";
import * as Effect from "effect/Effect";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";

import { runtime } from "../lib/runtime";
import { decodedRelayClientError } from "./linkEnvironment";
import { resolveRelayClerkTokenOptions } from "./publicConfig";
import { refreshManagedRelayOrganizationCatalog } from "./managedRelayState";

const isAccessRemovalStatus = Schema.is(RepositoryAccessRemovalStatus);
const isRepositoryCanonicalKey = Schema.is(RelayRepositoryCanonicalKey);
const isRepositoryName = Schema.is(RelayRegisterRepositoryRequest.fields.name);

type TenancyClient = ManagedRelayTenancy.ManagedRelayTenancyClient["Service"];

export interface OrganizationAdminSnapshot {
  readonly membership: RelayOrganizationMembership;
  readonly members: ReadonlyArray<RelayOrganizationMember>;
  readonly invitations: ReadonlyArray<RelayInvitation>;
  readonly repositories: ReadonlyArray<RelayRepositorySummary>;
  /** Who can work in each repository, keyed by repository id. */
  readonly access: ReadonlyMap<string, ReadonlyArray<RelayRepositoryAccessEntry>>;
  readonly machines: ReadonlyArray<RelayMachine>;
  readonly github: RelayGithubConnectionResponse;
  /** What the GitHub installation can see; empty until one is connected. */
  readonly githubRepositories: ReadonlyArray<RelayGithubRepository>;
  /** The provider sign-ins the organization shares with its executors; admins only. */
  readonly providerAccounts: ReadonlyArray<RelayProviderAccount>;
  /** The skills the organization gives its agents on executors. */
  readonly skills: ReadonlyArray<RelayOrganizationSkill>;
}

/**
 * The token an admin has to deliver by hand. It exists only in the response
 * that created it, so it lives in component state until the page is left —
 * there is no way to ask the relay for it again.
 */
export interface IssuedInvitation {
  readonly invitation: RelayInvitation;
  readonly token: string;
}

/**
 * The enrollment seed for a self-hosted machine, delivered by hand exactly
 * like an invitation token: it exists only in the response that created the
 * machine, so it lives in component state until the page is left.
 */
export interface IssuedMachineEnrollment {
  readonly machineId: RelayMachineId;
  readonly seed: string;
  readonly relayUrl: string;
}

type RepositoryRegistrationSource = "github" | "checkout" | "manual";

export type RepositoryRegistration = {
  readonly source: RepositoryRegistrationSource;
  readonly name: string;
  readonly canonicalKey: string;
} & (
  | { readonly status: "pending"; readonly checking: boolean }
  | { readonly status: "registered"; readonly repositoryId: RelayRepositoryId }
  | { readonly status: "failed" | "unconfirmed"; readonly message: string }
);

type RegistrationLookup =
  | { readonly status: "found"; readonly entry: RelayRepositorySummary }
  | { readonly status: "missing" }
  | { readonly status: "unconfirmed"; readonly message?: string };

function shouldCheckRegistration(error: ManagedRelay.ManagedRelayClientError): boolean {
  if (error._tag === "ManagedRelayRequestTimeoutError") return true;
  if (error._tag !== "ManagedRelayRequestFailedError") return false;
  const detail = error.relayError;
  return (
    !detail ||
    detail._tag === "RelayInternalError" ||
    (detail._tag === "RelayTenancyConflictError" && detail.reason === "canonical_key_taken")
  );
}

export interface OrganizationAdminState {
  readonly isSignedIn: boolean;
  readonly snapshot: OrganizationAdminSnapshot | null;
  readonly loading: boolean;
  readonly error: string | null;
  readonly actionError: string | null;
  readonly loadError: string | null;
  readonly joinedOrganizationName: string | null;
  readonly githubReadError: string | null;
  readonly githubConnectionVerified: boolean;
  readonly githubRecheckRequired: boolean;
  readonly busy: boolean;
  readonly repositoryRevision: number;
  readonly repositoryRegistration: RepositoryRegistration | null;
  readonly unconfirmedRepositoryKeys: ReadonlySet<string>;
  readonly accessRemoval: RepositoryAccessRemovalStatus | null;
  readonly issuedInvitations: ReadonlyArray<IssuedInvitation>;
  readonly issuedMachineEnrollments: ReadonlyArray<IssuedMachineEnrollment>;
  readonly refresh: () => Promise<void>;
  readonly renameOrganization: (name: string) => Promise<boolean>;
  readonly updateMemberRole: (input: {
    readonly userId: string;
    readonly role: RelayOrgRole;
  }) => Promise<boolean>;
  readonly removeMember: (userId: string) => Promise<boolean>;
  readonly inviteMember: (input: {
    readonly email: string;
    readonly role: RelayOrgRole;
  }) => Promise<boolean>;
  readonly revokeInvitation: (invitationId: RelayInvitationId) => Promise<boolean>;
  readonly acceptInvitation: (token: string, onJoined: () => void) => Promise<boolean>;
  readonly registerRepository: (
    input: { readonly name: string; readonly canonicalKey: string },
    source: RepositoryRegistrationSource,
  ) => Promise<boolean>;
  readonly deleteRepository: (repositoryId: RelayRepositoryId) => Promise<boolean>;
  readonly addAlias: (input: {
    readonly repositoryId: RelayRepositoryId;
    readonly canonicalKey: string;
  }) => Promise<boolean>;
  readonly removeAlias: (input: {
    readonly repositoryId: RelayRepositoryId;
    readonly canonicalKey: string;
  }) => Promise<boolean>;
  readonly grantAccess: (input: {
    readonly repositoryId: RelayRepositoryId;
    readonly userId: string;
    readonly role: RelayRepositoryRole;
  }) => Promise<boolean>;
  readonly revokeAccess: (input: {
    readonly repositoryId: RelayRepositoryId;
    readonly userId: string;
  }) => Promise<boolean>;
  readonly connectGithub: (installationId: string) => Promise<boolean>;
  /** GitHub's install page for the App; the relay claims the installation on GitHub's callback. */
  readonly startGithubInstall: () => Promise<RelayGithubInstallResponse | null>;
  /** Installations of the App as GitHub reports them, for picking one that was installed directly. */
  readonly listGithubInstallations: () => Promise<ReadonlyArray<RelayGithubInstallationCandidate>>;
  readonly disconnectGithub: () => Promise<boolean>;
  readonly connectMachine: (input: {
    readonly label: string;
    readonly role: RelayMachineRole;
  }) => Promise<boolean>;
  readonly deprovisionMachine: (machineId: RelayMachineId) => Promise<boolean>;
  /** Store a provider sign-in or key for the organization; replaces the previous one. */
  readonly saveProviderAccount: (input: {
    readonly provider: RelayProviderAccountProvider;
    readonly payload: RelaySaveProviderAccountRequest;
  }) => Promise<boolean>;
  readonly removeProviderAccount: (provider: RelayProviderAccountProvider) => Promise<boolean>;
  /** Store a skill for the organization; a skill of the same name is replaced. */
  readonly saveSkill: (input: {
    readonly name: RelayOrganizationSkillName;
    readonly files: RelayOrganizationSkillFiles;
  }) => Promise<boolean>;
  readonly removeSkill: (name: RelayOrganizationSkillName) => Promise<boolean>;
}

function failureMessage(cause: unknown): string {
  return cause instanceof Error ? cause.message : "The relay request failed.";
}

function sameMembershipScope(
  previous: RelayOrganizationMembership | null,
  current: RelayOrganizationMembership,
): boolean {
  return (
    previous?.organization.organizationId === current.organization.organizationId &&
    previous.userId === current.userId &&
    previous.role === current.role
  );
}

/**
 * Drives the organization settings surface. Every call carries a fresh Clerk
 * token: tenancy lives in the relay, so the token proves who is asking and
 * nothing more.
 *
 * Only callable under a `ClerkProvider`, which `main.tsx` mounts solely when
 * `hasCloudPublicConfig()` holds — so callers must check that first and render
 * something else when it does not.
 */
export function useOrganizationAdmin(): OrganizationAdminState {
  const { getToken, isSignedIn, sessionId, userId } = useAuth();
  const [snapshot, setSnapshot] = useState<OrganizationAdminSnapshot | null>(null);
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [repositoryRevision, setRepositoryRevision] = useState(0);
  const [repositoryRegistration, setRepositoryRegistration] =
    useState<RepositoryRegistration | null>(null);
  const registrationInFlight = useRef(false);
  const [unconfirmedRepositoryKeys, setUnconfirmedRepositoryKeys] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const registrationAttempt = useRef(0);
  const unconfirmedAttempts = useRef(new Map<string, number>());
  const lastRepositoryRead = useRef<{
    membership: RelayOrganizationMembership | null;
    attempt: number;
    byKey: ReadonlyMap<string, RelayRepositorySummary>;
  } | null>(null);
  const [accessRemoval, setAccessRemoval] = useState<RepositoryAccessRemovalStatus | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [joinedOrganization, setJoinedOrganization] = useState<
    RelayOrganizationMembership["organization"] | null
  >(null);
  const [githubReadFailure, setGithubReadFailure] = useState<{
    userId: typeof userId;
    organizationId: string;
    installationId: string | null;
    message: string;
  } | null>(null);
  const latestLoad = useRef(0);
  const [githubRecheckRequired, setGithubRecheckRequired] = useState(false);
  const requireGithubRecheck = useRef(false);
  const activeSession = useRef<{ sessionId: string; userId: string } | null>(null);
  const confirmedMembership = useRef<RelayOrganizationMembership | null>(null);
  const [issuedInvitations, setIssuedInvitations] = useState<ReadonlyArray<IssuedInvitation>>([]);
  const [issuedMachineEnrollments, setIssuedMachineEnrollments] = useState<
    ReadonlyArray<IssuedMachineEnrollment>
  >([]);

  const call = useCallback(
    async <A>(
      description: string,
      run: (
        client: TenancyClient,
        clerkToken: string,
      ) => Effect.Effect<A, ManagedRelay.ManagedRelayClientError>,
    ): Promise<A> => {
      const clerkToken = await getToken(resolveRelayClerkTokenOptions());
      if (!clerkToken) {
        throw new Error("Sign in to Launchpad Connect first.");
      }
      return runtime.runPromise(
        ManagedRelayTenancy.ManagedRelayTenancyClient.pipe(
          Effect.flatMap((client) => run(client, clerkToken)),
          Effect.mapError(decodedRelayClientError(description)),
        ),
      );
    },
    [getToken],
  );

  const listGithubInstallations = useCallback(
    () =>
      call("Could not list GitHub installations", (client, clerkToken) =>
        client.listGithubInstallations({ clerkToken }),
      ),
    [call],
  );

  const confirmMembership = useCallback((membership: RelayOrganizationMembership) => {
    const previous = confirmedMembership.current;
    if (sameMembershipScope(previous, membership)) return;
    confirmedMembership.current = membership;
    if (previous) {
      setSnapshot(null);
      setAccessRemoval(null);
      setGithubReadFailure(null);
      setIssuedInvitations([]);
      setIssuedMachineEnrollments([]);
      setRepositoryRegistration(null);
      setActionError(null);
      unconfirmedAttempts.current.clear();
      lastRepositoryRead.current = null;
      setUnconfirmedRepositoryKeys(new Set());
    }
  }, []);

  const load = useCallback(
    async (background = false) => {
      const request = ++latestLoad.current;
      if (!isSignedIn) {
        setSnapshot(null);
        setAccessRemoval(null);
        setGithubReadFailure(null);
        setLoading(false);
        return;
      }
      if (!background) {
        requireGithubRecheck.current = true;
        setGithubRecheckRequired(true);
      }
      setLoading(true);
      setLoadError(null);
      let githubOrganizationId: string | null = null;
      let checkedInstallationId: string | null = null;
      try {
        const membership = await call("Could not read your organization", (client, clerkToken) =>
          client.getOrganization({ clerkToken }),
        );
        if (request !== latestLoad.current) return;
        confirmMembership(membership);
        setJoinedOrganization((joined) =>
          joined?.organizationId === membership.organization.organizationId
            ? membership.organization
            : null,
        );
        if (membership.role === "admin") {
          const removal = await call("Could not read access removal status", (client, clerkToken) =>
            client.getAccessRemoval({ clerkToken }),
          ).catch(() => null);
          if (removal && request === latestLoad.current)
            setAccessRemoval((current) =>
              current && current.revision > removal.revision ? current : removal,
            );
        }
        let repositoryReadAttempt = 0;
        const [members, repositories] = await Promise.all([
          call("Could not list organization members", (client, clerkToken) =>
            client.listMembers({ clerkToken }),
          ),
          call("Could not list repositories", (client, clerkToken) => {
            // A list requested before a registration cannot confirm that registration.
            repositoryReadAttempt = registrationAttempt.current;
            return client.listRepositories({ clerkToken });
          }),
        ]);
        // Only admins may read invitations; a member asking would get a refusal
        // that reads like a failure rather than the absence of a permission.
        const invitations =
          membership.role === "admin"
            ? await call("Could not list invitations", (client, clerkToken) =>
                client.listInvitations({ clerkToken }),
              )
            : [];
        // Admin-only for the same reason: what the organization shares with its
        // executors is administration, not something every member reads.
        const providerAccounts =
          membership.role === "admin"
            ? await call("Could not list provider accounts", (client, clerkToken) =>
                client.listProviderAccounts({ clerkToken }),
              )
            : [];
        // One request per repository. An organization has a handful, and the
        // alternative — showing a grant form with no idea who already has access
        // — is how the first version of this page shipped.
        const access = new Map<string, ReadonlyArray<RelayRepositoryAccessEntry>>(
          await Promise.all(
            repositories.map(async (entry) => {
              const repositoryId = entry.repository.repositoryId;
              const entries = await call("Could not list repository access", (client, clerkToken) =>
                client.listAccess({ clerkToken, repositoryId }),
              );
              return [repositoryId as string, entries] as const;
            }),
          ),
        );
        const machines = await call("Could not list machines", (client, clerkToken) =>
          client.listMachines({ clerkToken }),
        );
        const skills = await call("Could not list skills", (client, clerkToken) =>
          client.listSkills({ clerkToken }),
        );
        if (request !== latestLoad.current) return;
        githubOrganizationId = membership.organization.organizationId;
        const github = await call("Could not read the GitHub connection", (client, clerkToken) =>
          client.getGithubConnection({ clerkToken }),
        );
        checkedInstallationId = github.connection?.installationId ?? null;
        // Only meaningful once an installation exists; asking otherwise is a
        // guaranteed not-found that would read as a failure.
        const githubRepositories = github.connection
          ? await call("Could not list GitHub repositories", (client, clerkToken) =>
              client.listGithubRepositories({ clerkToken }),
            )
          : [];
        if (request !== latestLoad.current) return;
        setGithubReadFailure(null);
        requireGithubRecheck.current = false;
        setGithubRecheckRequired(false);
        setSnapshot({
          membership,
          members,
          invitations,
          repositories,
          access,
          machines,
          github,
          githubRepositories,
          providerAccounts,
          skills,
        });
        const byKey = new Map<string, RelayRepositorySummary>();
        const confirmed = new Map<string, RelayRepository>();
        for (const entry of repositories) {
          if (entry.repository.organizationId !== membership.organization.organizationId) continue;
          for (const key of entry.repository.canonicalKeys) {
            byKey.set(key, entry);
            const unresolved = unconfirmedAttempts.current.get(key);
            if (unresolved !== undefined && unresolved <= repositoryReadAttempt) {
              confirmed.set(key, entry.repository);
              unconfirmedAttempts.current.delete(key);
            }
          }
        }
        lastRepositoryRead.current = {
          membership: confirmedMembership.current,
          attempt: repositoryReadAttempt,
          byKey,
        };
        if (confirmed.size > 0) {
          setUnconfirmedRepositoryKeys(new Set(unconfirmedAttempts.current.keys()));
          setRepositoryRegistration((current) => {
            const repository =
              current?.status === "unconfirmed" ? confirmed.get(current.canonicalKey) : null;
            return current && repository
              ? {
                  ...current,
                  status: "registered",
                  name: repository.name,
                  repositoryId: repository.repositoryId,
                }
              : current;
          });
          setRepositoryRevision((revision) => revision + 1);
          refreshManagedRelayOrganizationCatalog(membership.userId);
        }
      } catch (cause) {
        if (request !== latestLoad.current) return;
        const message = failureMessage(cause);
        if (githubOrganizationId) {
          setGithubReadFailure({
            userId,
            organizationId: githubOrganizationId,
            installationId: checkedInstallationId,
            message,
          });
        }
        setLoadError(message);
      } finally {
        if (request === latestLoad.current) setLoading(false);
      }
    },
    [call, confirmMembership, isSignedIn, userId],
  );

  const refresh = useCallback(() => {
    setActionError(null);
    return load();
  }, [load]);

  useLayoutEffect(() => {
    activeSession.current = isSignedIn && sessionId && userId ? { sessionId, userId } : null;
    return () => {
      activeSession.current = null;
      latestLoad.current++;
    };
  }, [isSignedIn, sessionId, userId]);

  useEffect(() => {
    const initialRead = ++latestLoad.current;
    queueMicrotask(() => {
      if (initialRead === latestLoad.current) void load();
    });
    return () => {
      latestLoad.current++;
    };
  }, [load]);

  useEffect(() => {
    if (!isSignedIn || !snapshot?.membership || accessRemoval?.status !== "pending") return;
    const membership = confirmedMembership.current;
    if (!sameMembershipScope(membership, snapshot.membership)) return;
    let disposed = false;
    const timer = setInterval(() => {
      if (membership !== confirmedMembership.current) return;
      void call("Could not check access removal", (client, clerkToken) =>
        client.getAccessRemoval({ clerkToken, revision: accessRemoval.revision }),
      )
        .then((status) => {
          if (!disposed && membership === confirmedMembership.current)
            setAccessRemoval((current) =>
              current && current.revision > status.revision ? current : status,
            );
        })
        .catch(() => {
          /* A connection failure never means the removal completed. */
        });
    }, 5_000);
    return () => {
      disposed = true;
      clearInterval(timer);
    };
  }, [accessRemoval?.revision, accessRemoval?.status, call, isSignedIn, snapshot?.membership]);

  const mutate = useCallback(
    async <A>(
      description: string,
      run: () => Promise<A>,
      onSuccess?: (receipt: A) => void,
    ): Promise<boolean> => {
      const session = activeSession.current;
      if (!session || session.sessionId !== sessionId || session.userId !== userId) return false;
      setBusy(true);
      setActionError(null);
      setLoadError(null);
      setJoinedOrganization(null);
      try {
        const result = await run();
        if (activeSession.current !== session) return false;
        onSuccess?.(result);
        refreshManagedRelayOrganizationCatalog(session.userId);
        if (
          typeof result === "object" &&
          result !== null &&
          "accessRemoval" in result &&
          isAccessRemovalStatus(result.accessRemoval)
        ) {
          setAccessRemoval(result.accessRemoval);
        }
        await load();
        return activeSession.current === session;
      } catch (cause) {
        if (activeSession.current === session) setActionError(failureMessage(cause));
        return false;
      } finally {
        if (activeSession.current === session) setBusy(false);
      }
    },
    [load, sessionId, userId],
  );
  const mutateRepository = (description: string, run: () => Promise<unknown>) =>
    mutate(description, async () => {
      const result = await run();
      setRepositoryRevision((revision) => revision + 1);
      return result;
    });

  const registerRepository: OrganizationAdminState["registerRepository"] = async (
    input,
    source,
  ) => {
    const session = activeSession.current;
    const membership = confirmedMembership.current;
    if (
      !session ||
      session.sessionId !== sessionId ||
      session.userId !== userId ||
      membership?.role !== "admin" ||
      !snapshot ||
      !sameMembershipScope(membership, snapshot.membership) ||
      busy ||
      registrationInFlight.current
    )
      return false;
    const organizationId = snapshot.membership.organization.organizationId;
    const attempt = { ...input, source };
    const unresolvedAttempt = unconfirmedAttempts.current.get(input.canonicalKey);
    // A check button from the previous render must never turn into a write.
    if (unresolvedAttempt === undefined && unconfirmedRepositoryKeys.has(input.canonicalKey))
      return false;
    const checkOnly = unresolvedAttempt !== undefined;
    if (source === "github" && !checkOnly && requireGithubRecheck.current) return false;
    const validationError = !isRepositoryCanonicalKey(input.canonicalKey)
      ? "Enter the repository as host/owner/repo, for example github.com/acme/app."
      : !checkOnly && !isRepositoryName(input.name)
        ? "Enter a repository name between 1 and 128 characters."
        : null;
    if (validationError) {
      setRepositoryRegistration({ ...attempt, status: "failed", message: validationError });
      return false;
    }

    const isCurrent = () =>
      activeSession.current === session && confirmedMembership.current === membership;
    const lookup = (client: TenancyClient, clerkToken: string): Effect.Effect<RegistrationLookup> =>
      client.lookupRepository({ clerkToken, canonicalKey: input.canonicalKey }).pipe(
        Effect.match({
          onFailure: () => ({ status: "unconfirmed" }) as const,
          onSuccess: ({ match }): RegistrationLookup =>
            match?.repository.organizationId === organizationId
              ? { status: "found", entry: match }
              : { status: "missing" },
        }),
      );

    registrationInFlight.current = true;
    const attemptNumber = ++registrationAttempt.current;
    const confirmationAttempt = unresolvedAttempt ?? attemptNumber;
    setBusy(true);
    setActionError(null);
    setLoadError(null);
    setJoinedOrganization(null);
    setRepositoryRegistration({ ...attempt, status: "pending", checking: checkOnly });
    try {
      let result = await call<
        RegistrationLookup | { status: "created"; repository: RelayRepository }
      >("Could not register the repository", (client, clerkToken) => {
        if (!isCurrent()) return Effect.interrupt;
        return checkOnly
          ? lookup(client, clerkToken)
          : client
              .registerRepository({
                clerkToken,
                payload: { ...input, expectedOrganizationId: organizationId },
              })
              .pipe(
                Effect.map((repository) => ({ status: "created", repository }) as const),
                Effect.catchIf(shouldCheckRegistration, (error) => {
                  if (!isCurrent()) return Effect.interrupt;
                  setRepositoryRegistration({ ...attempt, status: "pending", checking: true });
                  return lookup(client, clerkToken).pipe(
                    Effect.flatMap((checked) =>
                      checked.status === "missing" ? Effect.fail(error) : Effect.succeed(checked),
                    ),
                  );
                }),
              );
      }).catch((cause) => {
        if (!checkOnly) throw cause;
        return { status: "unconfirmed", message: failureMessage(cause) } as const;
      });
      if (!isCurrent()) return false;
      const read = lastRepositoryRead.current;
      if (
        result.status === "unconfirmed" &&
        read?.membership === membership &&
        read.attempt >= confirmationAttempt
      ) {
        const entry = read.byKey.get(input.canonicalKey);
        if (entry) result = { status: "found", entry };
      }
      if (result.status === "unconfirmed") {
        unconfirmedAttempts.current.set(input.canonicalKey, confirmationAttempt);
        setUnconfirmedRepositoryKeys(new Set(unconfirmedAttempts.current.keys()));
      } else if (unconfirmedAttempts.current.delete(input.canonicalKey)) {
        setUnconfirmedRepositoryKeys(new Set(unconfirmedAttempts.current.keys()));
      }
      if (result.status === "missing" || result.status === "unconfirmed") {
        setRepositoryRegistration({
          ...attempt,
          status: result.status === "missing" ? "failed" : "unconfirmed",
          message:
            result.status === "missing"
              ? "This repository isn’t registered yet. You can try again."
              : (result.message ?? "Couldn’t confirm whether the repository was registered."),
        });
        return false;
      }

      const entry: RelayRepositorySummary =
        result.status === "created"
          ? { repository: result.repository, role: "maintainer" }
          : result.entry;
      const { repository } = entry;
      if (repository.organizationId !== organizationId) {
        setRepositoryRegistration(null);
        void load();
        return false;
      }
      setRepositoryRegistration({
        ...attempt,
        name: repository.name,
        status: "registered",
        repositoryId: repository.repositoryId,
      });
      setSnapshot((current) => {
        if (!current || !sameMembershipScope(current.membership, membership)) return current;
        const access = new Map(current.access);
        // Only a fresh write confirms the initial grant. A lookup can find a pre-existing repo.
        if (result.status === "created" && !access.has(repository.repositoryId)) {
          access.set(repository.repositoryId, [
            {
              userId: membership.userId,
              role: "maintainer",
              grantedAt: repository.createdAt,
              identity:
                current.members.find((member) => member.userId === membership.userId)?.identity ??
                null,
            },
          ]);
        }
        const previous = current.repositories.find(
          (existing) => existing.repository.repositoryId === repository.repositoryId,
        );
        const repositories = previous
          ? current.repositories.map((existing) => (existing === previous ? entry : existing))
          : [entry, ...current.repositories];
        const affectedKeys = new Set([
          ...(previous?.repository.canonicalKeys ?? []),
          ...repository.canonicalKeys,
        ]);
        const registeredKeys = new Set(
          repositories.flatMap((item) => item.repository.canonicalKeys),
        );
        return {
          ...current,
          access,
          repositories,
          githubRepositories: current.githubRepositories.map((githubRepository) => {
            if (!affectedKeys.has(githubRepository.canonicalKey)) return githubRepository;
            const registered = registeredKeys.has(githubRepository.canonicalKey);
            return registered === githubRepository.registered
              ? githubRepository
              : { ...githubRepository, registered };
          }),
        };
      });
      setRepositoryRevision((revision) => revision + 1);
      refreshManagedRelayOrganizationCatalog(session.userId);
      void load(true);
      return true;
    } catch (cause) {
      if (isCurrent()) {
        setRepositoryRegistration({
          ...attempt,
          status: checkOnly ? "unconfirmed" : "failed",
          message: failureMessage(cause),
        });
      }
      return false;
    } finally {
      registrationInFlight.current = false;
      if (activeSession.current === session) setBusy(false);
    }
  };

  const githubFailure = githubReadFailure?.userId === userId ? githubReadFailure : null;
  const installation = snapshot?.github.connection;
  const githubConnectionVerified = Boolean(
    installation &&
    (!githubFailure ||
      (githubFailure.organizationId === snapshot?.membership.organization.organizationId &&
        githubFailure.installationId === installation.installationId)),
  );

  return {
    isSignedIn: isSignedIn ?? false,
    snapshot,
    loading,
    error: actionError ?? loadError,
    actionError,
    loadError,
    joinedOrganizationName: joinedOrganization?.name ?? null,
    githubReadError: githubFailure?.message ?? null,
    githubConnectionVerified,
    githubRecheckRequired,
    busy,
    repositoryRevision,
    unconfirmedRepositoryKeys,
    repositoryRegistration:
      repositoryRegistration?.status === "registered" &&
      !snapshot?.repositories.some(
        ({ repository }) =>
          repository.repositoryId === repositoryRegistration.repositoryId &&
          repository.canonicalKeys.includes(repositoryRegistration.canonicalKey),
      )
        ? null
        : repositoryRegistration,
    accessRemoval,
    issuedInvitations,
    issuedMachineEnrollments,
    refresh,
    saveProviderAccount: (input) =>
      mutate("Could not store the provider account", () =>
        call("Could not store the provider account", (client, clerkToken) =>
          client.saveProviderAccount({
            clerkToken,
            provider: input.provider,
            payload: input.payload,
          }),
        ),
      ),
    removeProviderAccount: (provider) =>
      mutate("Could not remove the provider account", () =>
        call("Could not remove the provider account", (client, clerkToken) =>
          client.deleteProviderAccount({ clerkToken, provider }),
        ),
      ),
    saveSkill: (input) =>
      mutate("Could not store the skill", () =>
        call("Could not store the skill", (client, clerkToken) =>
          client.saveSkill({ clerkToken, name: input.name, payload: { files: input.files } }),
        ),
      ),
    removeSkill: (name) =>
      mutate("Could not remove the skill", () =>
        call("Could not remove the skill", (client, clerkToken) =>
          client.deleteSkill({ clerkToken, name }),
        ),
      ),
    renameOrganization: (name) =>
      mutate("Could not rename the organization", () =>
        call("Could not rename the organization", (client, clerkToken) =>
          client.renameOrganization({ clerkToken, name }),
        ),
      ),
    updateMemberRole: (input) =>
      mutate("Could not change the member's role", () =>
        call("Could not change the member's role", (client, clerkToken) =>
          client.updateMemberRole({ clerkToken, userId: input.userId, role: input.role }),
        ),
      ),
    removeMember: (userId) =>
      mutate("Could not remove the member", () =>
        call("Could not remove the member", (client, clerkToken) =>
          client.removeMember({ clerkToken, userId }),
        ),
      ),
    inviteMember: (input) =>
      mutate("Could not create the invitation", async () => {
        const issued = await call("Could not create the invitation", (client, clerkToken) =>
          client.createInvitation({ clerkToken, payload: input }),
        );
        setIssuedInvitations((current) => [
          { invitation: issued.invitation, token: issued.token },
          ...current.filter(
            (entry) => entry.invitation.invitationId !== issued.invitation.invitationId,
          ),
        ]);
      }),
    revokeInvitation: (invitationId) =>
      mutate("Could not revoke the invitation", async () => {
        await call("Could not revoke the invitation", (client, clerkToken) =>
          client.revokeInvitation({ clerkToken, invitationId }),
        );
        setIssuedInvitations((current) =>
          current.filter((entry) => entry.invitation.invitationId !== invitationId),
        );
      }),
    acceptInvitation: (token, onJoined) =>
      mutate(
        "Could not accept the invitation",
        () =>
          call("Could not accept the invitation", (client, clerkToken) =>
            client.acceptInvitation({ clerkToken, token }),
          ),
        (joined) => {
          if (joined.userId !== userId) return;
          confirmMembership(joined);
          setJoinedOrganization(joined.organization);
          onJoined();
        },
      ),
    registerRepository,
    deleteRepository: (repositoryId) =>
      mutateRepository("Could not remove the repository", () =>
        call("Could not remove the repository", (client, clerkToken) =>
          client.deleteRepository({ clerkToken, repositoryId }),
        ),
      ),
    addAlias: (input) =>
      mutateRepository("Could not add the key", () =>
        call("Could not add the key", (client, clerkToken) =>
          client.addAlias({ clerkToken, ...input }),
        ),
      ),
    removeAlias: (input) =>
      mutateRepository("Could not remove the key", () =>
        call("Could not remove the key", (client, clerkToken) =>
          client.removeAlias({ clerkToken, ...input }),
        ),
      ),
    grantAccess: (input) =>
      mutate("Could not grant access", () =>
        call("Could not grant access", (client, clerkToken) =>
          client.grantAccess({
            clerkToken,
            repositoryId: input.repositoryId,
            payload: { userId: input.userId, role: input.role },
          }),
        ),
      ),
    connectGithub: (installationId) =>
      mutate("Could not connect GitHub", () =>
        call("Could not connect GitHub", (client, clerkToken) =>
          client.connectGithub({ clerkToken, installationId }),
        ),
      ),
    startGithubInstall: async () => {
      setBusy(true);
      setActionError(null);
      setLoadError(null);
      setJoinedOrganization(null);
      try {
        return await call("Could not start connecting GitHub", (client, clerkToken) =>
          client.startGithubInstall({
            clerkToken,
            payload: { returnUrl: `${window.location.origin}/settings/organization` },
          }),
        );
      } catch (cause) {
        setActionError(failureMessage(cause));
        return null;
      } finally {
        setBusy(false);
      }
    },
    listGithubInstallations,
    disconnectGithub: () =>
      mutate("Could not disconnect GitHub", () =>
        call("Could not disconnect GitHub", (client, clerkToken) =>
          client.disconnectGithub({ clerkToken }),
        ),
      ),
    revokeAccess: (input) =>
      mutate("Could not revoke access", () =>
        call("Could not revoke access", (client, clerkToken) =>
          client.revokeAccess({ clerkToken, ...input }),
        ),
      ),
    connectMachine: (input) =>
      mutate("Could not connect the machine", async () => {
        const issued = await call("Could not connect the machine", (client, clerkToken) =>
          client.connectMachine({ clerkToken, payload: input }),
        );
        setIssuedMachineEnrollments((current) => [
          { machineId: issued.machine.machineId, seed: issued.seed, relayUrl: issued.relayUrl },
          ...current.filter((entry) => entry.machineId !== issued.machine.machineId),
        ]);
      }),
    deprovisionMachine: (machineId) =>
      mutate("Could not deprovision the machine", async () => {
        await call("Could not deprovision the machine", (client, clerkToken) =>
          client.deprovisionMachine({ clerkToken, machineId }),
        );
        setIssuedMachineEnrollments((current) =>
          current.filter((entry) => entry.machineId !== machineId),
        );
      }),
  };
}

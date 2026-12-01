import * as RepositoryPolicies from "../tenancy/RepositoryPolicies.ts";
import { createClerkClient } from "@clerk/backend";
import type { PgClient } from "@effect/sql-pg/PgClient";
import * as Cause from "effect/Cause";
import * as Crypto from "effect/Crypto";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import * as HttpApiBuilder from "effect/unstable/httpapi/HttpApiBuilder";
import { normalizeRelayIssuer } from "@t3tools/shared/relayJwt";

import {
  RelayApi,
  RelayClientPrincipal,
  RelayInvitationId,
  RelayOrganizationId,
  RelayRepositoryId,
  type RelayOrgRole,
  type RelayOrganization,
  type RelayOrganizationMembership,
  type RelayRegisterRepositoryRequest,
  type RelayRepository,
  type RelayRepositorySummary,
  type RelayRepositoryRole,
} from "@t3tools/contracts/relay";

import { mapRelayCommonApiErrors, relayInternalErrorResponse } from "./Api.ts";
import {
  describeOrganizationSkillUpload,
  encodeOrganizationSkillFiles,
  toApiOrganizationSkill,
} from "./OrganizationSkillsApi.ts";
import { sealProviderAccountPayload, toApiProviderAccount } from "./ProviderAccountsApi.ts";
import {
  getRepositoryWorkflowConfiguration,
  updateRepositoryWorkflowConfiguration,
} from "./RepositoryWorkflowConfigurationApi.ts";
import { tenancyConflict, tenancyForbidden, tenancyNotFound } from "./tenancyErrors.ts";
import * as RelayConfiguration from "../Config.ts";
import * as RelayDb from "../db.ts";
import * as RelaySecretBox from "../auth/SecretBox.ts";
import * as GithubApp from "../tenancy/GithubApp.ts";
import * as GithubAppRecords from "../tenancy/GithubAppRecords.ts";
import * as GithubAppSetup from "../tenancy/GithubAppSetup.ts";
import * as GithubInstallations from "../tenancy/GithubInstallations.ts";
import * as Invitations from "../tenancy/Invitations.ts";
import * as Organizations from "../tenancy/Organizations.ts";
import * as OrganizationSkills from "../tenancy/OrganizationSkills.ts";
import * as ProviderAccounts from "../tenancy/ProviderAccounts.ts";
import * as Repositories from "../tenancy/Repositories.ts";
import * as UserDirectory from "../tenancy/UserDirectory.ts";

function toApiOrganization(record: Organizations.OrganizationRecord): RelayOrganization {
  return {
    organizationId: RelayOrganizationId.make(record.organizationId),
    name: record.name,
    createdAt: record.createdAt,
  };
}

function toApiMembership(
  record: Organizations.OrganizationMembershipRecord,
): RelayOrganizationMembership {
  return {
    organization: toApiOrganization(record.organization),
    userId: record.userId,
    role: record.role,
    joinedAt: record.joinedAt,
  };
}

function toApiRepository(record: Repositories.RepositoryRecord): RelayRepository {
  return {
    repositoryId: RelayRepositoryId.make(record.repositoryId),
    organizationId: RelayOrganizationId.make(record.organizationId),
    name: record.name,
    canonicalKeys: record.canonicalKeys,
    createdAt: record.createdAt,
  };
}

function toApiRepositorySummary(
  record: Repositories.RepositoryRecord,
  role: RelayRepositoryRole | null,
): RelayRepositorySummary {
  return { repository: toApiRepository(record), role };
}

/**
 * The caller's organization, created on first sight. Clerk never tells the
 * relay that someone signed up, so the first authorized request is where an
 * organization comes into being.
 */
export const resolveMembership = Effect.fn("relay.api.tenancy.resolve_membership")(
  function* (input: { readonly userId: string }) {
    const { userId } = input;
    const organizations = yield* Organizations.Organizations;
    const existing = yield* organizations.getMembershipForUser({ userId });
    if (existing) {
      return existing;
    }
    const crypto = yield* Crypto.Crypto;
    const organizationId = yield* crypto.randomUUIDv4.pipe(
      Effect.catch(() => relayInternalErrorResponse("internal_error")),
    );
    return yield* organizations.ensureForUser({ userId, organizationId });
  },
);

export const requireAdmin = Effect.fn("relay.api.tenancy.require_admin")(function* (input: {
  readonly userId: string;
}) {
  const membership = yield* resolveMembership(input);
  if (membership.role !== "admin") {
    return yield* tenancyForbidden("not_an_admin");
  }
  return membership;
});

export const lookupRegisteredRepository = Effect.fn("relay.api.repositories.lookup")(
  function* (input: { readonly userId: string; readonly canonicalKey: string }) {
    const organizations = yield* Organizations.Organizations;
    const membership = yield* organizations.getMembershipForUser({ userId: input.userId });
    if (!membership) return { match: null };
    const repositories = yield* Repositories.Repositories;
    const match = yield* repositories.findByCanonicalKey({ canonicalKey: input.canonicalKey });
    if (!match || match.organizationId !== membership.organization.organizationId) {
      return { match: null };
    }
    const role = yield* repositories.getAccess({
      repositoryId: match.repositoryId,
      userId: input.userId,
    });
    if (membership.role !== "admin" && role === null) return { match: null };
    return { match: toApiRepositorySummary(match, role) };
  },
);

export const registerOrganizationRepository = Effect.fn("relay.api.repositories.register")(
  function* (input: RelayRegisterRepositoryRequest & { readonly userId: string }) {
    const organizations = yield* Organizations.Organizations;
    const repositories = yield* Repositories.Repositories;
    const transactions = yield* RelayDb.RelayTransactions;
    const crypto = yield* Crypto.Crypto;
    return yield* transactions
      .withTransaction(
        Effect.gen(function* () {
          const membership = yield* organizations.getMembershipForUser({
            userId: input.userId,
            lockForWrite: true,
          });
          if (membership?.organization.organizationId !== input.expectedOrganizationId) {
            return yield* tenancyConflict("organization_changed");
          }
          if (membership.role !== "admin") {
            return yield* tenancyForbidden("not_an_admin");
          }
          const repositoryId = yield* crypto.randomUUIDv4.pipe(
            Effect.catch(() => relayInternalErrorResponse("internal_error")),
          );
          const registered = yield* repositories.register({
            repositoryId,
            organizationId: membership.organization.organizationId,
            name: input.name,
            canonicalKey: input.canonicalKey,
            createdByUserId: membership.userId,
          });
          return toApiRepository(registered);
        }),
      )
      .pipe(
        Effect.catchTag("SqlError", () => relayInternalErrorResponse("persistence_failed")),
        Effect.catchTag("RepositoryCanonicalKeyTaken", () =>
          tenancyConflict("canonical_key_taken"),
        ),
      );
  },
);

/** The caller's own organization and role, from the authenticated principal. */
const requireMembership = Effect.fn("relay.api.tenancy.require_membership")(function* () {
  const { userId } = yield* RelayClientPrincipal;
  return yield* resolveMembership({ userId });
});

const requireCallerIsAdmin = Effect.fn("relay.api.tenancy.require_caller_is_admin")(function* () {
  const { userId } = yield* RelayClientPrincipal;
  return yield* requireAdmin({ userId });
});

/** The member's organization, or a not-found when they are in a different one. */
const requireMemberOfSameOrganization = Effect.fn(
  "relay.api.tenancy.require_member_of_same_organization",
)(function* (input: { readonly organizationId: string; readonly userId: string }) {
  const organizations = yield* Organizations.Organizations;
  const membership = yield* organizations.getMembershipForUser({ userId: input.userId });
  if (!membership || membership.organization.organizationId !== input.organizationId) {
    return yield* tenancyNotFound("member_not_found");
  }
  return membership;
});

/**
 * A repository the caller may configure: their own organization's, and either
 * theirs to maintain or theirs as an administrator.
 */
export const requireMaintainableRepository = Effect.fn(
  "relay.api.tenancy.require_maintainable_repository",
)(function* (input: {
  readonly membership: Organizations.OrganizationMembershipRecord;
  readonly repositoryId: string;
}) {
  const repositories = yield* Repositories.Repositories;
  const repository = yield* repositories.getById({ repositoryId: input.repositoryId });
  if (!repository || repository.organizationId !== input.membership.organization.organizationId) {
    return yield* tenancyNotFound("repository_not_found");
  }
  if (input.membership.role === "admin") {
    return repository;
  }
  const role = yield* repositories.getAccess({
    repositoryId: input.repositoryId,
    userId: input.membership.userId,
  });
  if (role !== "maintainer") {
    return yield* tenancyForbidden(role === null ? "no_repository_access" : "not_a_maintainer");
  }
  return repository;
});

/** Hold current maintainer authority through the caller's repository transaction. */
export const lockMaintainableRepository = Effect.fnUntraced(function* (
  sql: PgClient,
  scope: {
    readonly organizationId: string;
    readonly repositoryId: string;
    readonly userId: string;
  },
  operation: "read" | "write",
) {
  const { organizationId, repositoryId, userId } = scope;
  // Match repository removal's lock order.
  const [current] = yield* sql<{ role: "admin" | "member" }>`
    SELECT role FROM relay_organization_members
    WHERE organization_id=${organizationId} AND user_id=${userId} FOR SHARE
  `;
  if (!current) return yield* tenancyNotFound("repository_not_found");
  if (current.role !== "admin") {
    const [grant] = yield* sql<{ role: "maintainer" | "developer" }>`
      SELECT role FROM relay_repository_access
      WHERE organization_id=${organizationId} AND repository_id=${repositoryId}
        AND user_id=${userId} FOR SHARE
    `;
    if (grant?.role !== "maintainer")
      return yield* tenancyForbidden(grant ? "not_a_maintainer" : "no_repository_access");
  }
  const [repository] = yield* sql`
    SELECT repository_id FROM relay_repositories
    WHERE repository_id=${repositoryId} AND organization_id=${organizationId}
    ${sql.literal(operation === "read" ? "FOR SHARE" : "FOR NO KEY UPDATE")}
  `;
  if (!repository) return yield* tenancyNotFound("repository_not_found");
});

export const requireVisibleRepository = Effect.fn("relay.api.tenancy.require_visible_repository")(
  function* (input: {
    readonly membership: Organizations.OrganizationMembershipRecord;
    readonly repositoryId: string;
  }) {
    const repositories = yield* Repositories.Repositories;
    const repository = yield* repositories.getById({ repositoryId: input.repositoryId });
    if (!repository || repository.organizationId !== input.membership.organization.organizationId) {
      return yield* tenancyNotFound("repository_not_found");
    }
    const role = yield* repositories.getAccess({
      repositoryId: input.repositoryId,
      userId: input.membership.userId,
    });
    if (input.membership.role !== "admin" && role === null) {
      // Indistinguishable from a repository that does not exist: a member with
      // no grant should not learn that one does.
      return yield* tenancyNotFound("repository_not_found");
    }
    return { repository, role };
  },
);

/**
 * A URL-safe invitation token. Only its hash is stored, so this value exists
 * exactly once — in the response to the admin who created the invitation.
 */
function toHex(bytes: Uint8Array): string {
  return [...bytes].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

export const makeInvitationToken = Effect.fn("relay.api.tenancy.make_invitation_token")(
  function* () {
    const crypto = yield* Crypto.Crypto;
    const bytes = yield* crypto
      .randomBytes(32)
      .pipe(Effect.catch(() => relayInternalErrorResponse("internal_error")));
    return toHex(bytes);
  },
);

export const hashInvitationToken = Effect.fn("relay.api.tenancy.hash_invitation_token")(function* (
  token: string,
) {
  const crypto = yield* Crypto.Crypto;
  const digest = yield* crypto
    .digest("SHA-256", new TextEncoder().encode(token))
    .pipe(Effect.catch(() => relayInternalErrorResponse("internal_error")));
  return toHex(digest);
});

/**
 * The address Clerk holds for the accepting subject. Identity, not tenancy —
 * the relay is asking "who is this person" so an invitation addressed to one
 * mailbox cannot be redeemed from another.
 */
const fetchVerifiedEmailAddresses = Effect.fn("relay.api.tenancy.fetch_verified_emails")(function* (
  userId: string,
) {
  const config = yield* RelayConfiguration.RelayConfiguration;
  return yield* Effect.tryPromise(async () => {
    const client = createClerkClient({
      secretKey: Redacted.value(config.clerkSecretKey),
      publishableKey: config.clerkPublishableKey,
    });
    const user = await client.users.getUser(userId);
    return user.emailAddresses
      .filter((address) => address.verification?.status === "verified")
      .map((address) => address.emailAddress.trim().toLowerCase());
  });
});

/**
 * Redeeming an invitation is a move, not an addition: a person belongs to
 * exactly one organization, so joining one means leaving the other.
 */
export const acceptInvitationRecord = Effect.fn("relay.api.tenancy.accept_invitation")(
  function* (input: { readonly userId: string; readonly token: string }) {
    const organizations = yield* Organizations.Organizations;
    const invitations = yield* Invitations.Invitations;
    const repositories = yield* Repositories.Repositories;

    const membership = yield* resolveMembership({ userId: input.userId });
    const tokenHash = yield* hashInvitationToken(input.token);
    const acceptedMembership = Effect.gen(function* () {
      const organizationId = yield* invitations.getAcceptedOrganizationId({
        tokenHash,
        userId: input.userId,
      });
      if (!organizationId) return null;
      const current = yield* organizations.getMembershipForUser({ userId: input.userId });
      return current?.organization.organizationId === organizationId
        ? toApiMembership(current)
        : null;
    });
    return yield* Effect.gen(function* () {
      const invitation = yield* invitations.getPendingByTokenHash({ tokenHash });
      if (!invitation) {
        return yield* tenancyNotFound("invitation_not_found");
      }
      const now = yield* DateTime.now;
      if (Date.parse(invitation.expiresAt) <= now.epochMilliseconds) {
        return yield* tenancyConflict("invitation_not_pending");
      }
      const currentOrganizationId = membership.organization.organizationId;
      if (invitation.organizationId === currentOrganizationId) {
        return yield* tenancyConflict("already_a_member");
      }

      const verifiedEmails = yield* fetchVerifiedEmailAddresses(input.userId).pipe(
        Effect.catch(() => relayInternalErrorResponse("internal_error")),
      );
      if (!verifiedEmails.includes(invitation.email)) {
        return yield* tenancyConflict("invitation_email_mismatch");
      }

      // Joining means leaving. Refuse while the organization being left still holds
      // anyone or anything, rather than orphaning it.
      const remainingMembers = yield* organizations.countMembers({
        organizationId: currentOrganizationId,
      });
      const ownedRepositories = yield* repositories.listForOrganization({
        organizationId: currentOrganizationId,
      });
      if (remainingMembers > 1 || ownedRepositories.length > 0) {
        return yield* tenancyForbidden("organization_not_empty");
      }

      const moved = yield* moveMemberIntoInvitedOrganization({
        userId: input.userId,
        invitation,
        currentOrganizationId,
      });
      return moved ?? (yield* tenancyConflict("invitation_not_pending"));
    }).pipe(
      // Another request may have accepted the same invitation while verification was pending.
      Effect.catch((error) =>
        Effect.gen(function* () {
          const joined = yield* acceptedMembership.pipe(Effect.orElseSucceed(() => null));
          return joined ?? (yield* Effect.fail(error));
        }),
      ),
    );
  },
);

/** The move itself: claim the invitation, leave the old organization, join the new one. */
const moveMemberIntoInvitedOrganization = Effect.fn(
  "relay.api.tenancy.move_member_into_invited_organization",
)(function* (input: {
  readonly userId: string;
  readonly invitation: Invitations.InvitationRecord;
  readonly currentOrganizationId: string;
}) {
  const organizations = yield* Organizations.Organizations;
  const invitations = yield* Invitations.Invitations;
  const transactions = yield* RelayDb.RelayTransactions;
  return yield* transactions
    .withTransaction(
      Effect.gen(function* () {
        // Only the request that claims the invitation changes membership.
        const claimed = yield* invitations.markAccepted({
          invitationId: input.invitation.invitationId,
          acceptedByUserId: input.userId,
        });
        if (!claimed) return null;
        yield* organizations.removeMember({
          organizationId: input.currentOrganizationId,
          userId: input.userId,
        });
        yield* organizations.addMember({
          organizationId: input.invitation.organizationId,
          userId: input.userId,
          role: input.invitation.role satisfies RelayOrgRole,
        });
        yield* organizations.deleteOrganization({ organizationId: input.currentOrganizationId });
        const settled = yield* organizations.getMembershipForUser({ userId: input.userId });
        if (!settled) {
          return yield* relayInternalErrorResponse("persistence_failed");
        }
        return toApiMembership(settled);
      }),
    )
    .pipe(Effect.catchTag("SqlError", () => relayInternalErrorResponse("persistence_failed")));
});

/**
 * An invited person joins the moment they show up. The invitation names an
 * email and Clerk vouches for the caller's addresses, which is the same proof
 * the token flow demands — the token only ever added a paste. Only a caller
 * whose own organization is empty besides them is moved; anyone who has built
 * something keeps it and can still redeem the token deliberately. Clerk is
 * asked for addresses only in that empty case, so established members cost
 * nothing here.
 */
export const joinPendingInvitationAutomatically = Effect.fn(
  "relay.api.tenancy.join_pending_invitation",
)(function* (input: { readonly userId: string; readonly currentOrganizationId: string }) {
  const organizations = yield* Organizations.Organizations;
  const invitations = yield* Invitations.Invitations;
  const repositories = yield* Repositories.Repositories;

  const members = yield* organizations.countMembers({
    organizationId: input.currentOrganizationId,
  });
  if (members > 1) return null;
  const owned = yield* repositories.listForOrganization({
    organizationId: input.currentOrganizationId,
  });
  if (owned.length > 0) return null;

  const verifiedEmails = yield* fetchVerifiedEmailAddresses(input.userId).pipe(
    Effect.catchCause((cause) =>
      Effect.logWarning("could not read the caller's addresses for automatic joining", {
        cause: Cause.pretty(cause),
      }).pipe(Effect.as([] as ReadonlyArray<string>)),
    ),
  );
  const now = yield* DateTime.now;
  const invitation = (yield* invitations.getPendingByEmails({ emails: verifiedEmails })).find(
    (candidate) =>
      candidate.organizationId !== input.currentOrganizationId &&
      Date.parse(candidate.expiresAt) > now.epochMilliseconds,
  );
  if (!invitation) return null;

  const moved = yield* moveMemberIntoInvitedOrganization({
    userId: input.userId,
    invitation,
    currentOrganizationId: input.currentOrganizationId,
  });
  if (moved) {
    yield* Effect.logInfo("invited member joined automatically", {
      organizationId: invitation.organizationId,
      invitationId: invitation.invitationId,
    });
  }
  return moved;
});

export const readOrganizationMembership = Effect.fn("relay.api.organization.get")(
  function* (input: { readonly userId: string }) {
    const membership = yield* resolveMembership(input);
    // Reading one's organization is the first thing every client does after sign-in.
    const joined = yield* joinPendingInvitationAutomatically({
      userId: input.userId,
      currentOrganizationId: membership.organization.organizationId,
    });
    // Another request may have accepted the invitation while we were checking.
    return joined ?? toApiMembership(yield* resolveMembership(input));
  },
);

/** `https://github.com/apps/<slug>/installations/new` → `<slug>`. */
function githubAppSlugFromInstallUrl(installUrl: string): string | null {
  const match = /\/apps\/([^/]+)\/installations\/new/.exec(installUrl);
  return match?.[1] ? decodeURIComponent(match[1]) : null;
}

export const organizationApi = HttpApiBuilder.group(
  RelayApi,
  "organization",
  Effect.fnUntraced(function* (handlers) {
    const organizations = yield* Organizations.Organizations;
    const invitations = yield* Invitations.Invitations;
    const repositories = yield* Repositories.Repositories;
    const directory = yield* UserDirectory.UserDirectory;
    const githubApp = yield* GithubApp.GithubApp;
    const githubAppSetup = yield* GithubAppSetup.GithubAppSetup;
    const githubAppRecords = yield* GithubAppRecords.GithubAppRecords;
    const githubInstallations = yield* GithubInstallations.GithubInstallations;
    const providerAccounts = yield* ProviderAccounts.ProviderAccounts;
    const organizationSkills = yield* OrganizationSkills.OrganizationSkills;
    const secretBox = yield* RelaySecretBox.RelaySecretBox;
    const relayConfig = yield* RelayConfiguration.RelayConfiguration;
    const transactions = yield* RelayDb.RelayTransactions;
    const crypto = yield* Crypto.Crypto;
    const setupCallbackUrl = `${normalizeRelayIssuer(relayConfig.relayIssuer)}${GithubAppSetup.GITHUB_APP_INSTALLED_PATH}`;

    const newId = crypto.randomUUIDv4.pipe(
      Effect.catch(() => relayInternalErrorResponse("internal_error")),
    );

    return handlers
      .handle(
        "getRepositoryAccessRemoval",
        Effect.fn(function* (args) {
          const membership = yield* requireMembership();
          yield* RepositoryPolicies.deliverPending(membership.organization.organizationId).pipe(
            Effect.catch(() => relayInternalErrorResponse("persistence_failed")),
          );
          return yield* RepositoryPolicies.status(
            membership.organization.organizationId,
            args.query.revision,
          ).pipe(Effect.catch(() => relayInternalErrorResponse("persistence_failed")));
        }, mapRelayCommonApiErrors("not_authorized")),
      )
      .handle(
        "getOrganization",
        Effect.fnUntraced(function* () {
          const { userId } = yield* RelayClientPrincipal;
          return yield* readOrganizationMembership({ userId });
        }, mapRelayCommonApiErrors("not_authorized")),
      )
      .handle(
        "renameOrganization",
        Effect.fn("relay.api.organization.rename")(function* (args) {
          const membership = yield* requireCallerIsAdmin();
          const renamed = yield* organizations.rename({
            organizationId: membership.organization.organizationId,
            name: args.payload.name,
          });
          if (!renamed) {
            return yield* relayInternalErrorResponse("persistence_failed");
          }
          return toApiOrganization(renamed);
        }, mapRelayCommonApiErrors("not_authorized")),
      )
      .handle(
        "listOrganizationMembers",
        Effect.fn("relay.api.organization.list_members")(function* () {
          const membership = yield* requireMembership();
          const members = yield* organizations.listMembers({
            organizationId: membership.organization.organizationId,
          });
          const identities = yield* directory.lookup({
            userIds: members.map((member) => member.userId),
          });
          return {
            members: members.map((member) => ({
              ...member,
              identity: identities.get(member.userId) ?? null,
            })),
          };
        }, mapRelayCommonApiErrors("not_authorized")),
      )
      .handle(
        "updateOrganizationMember",
        Effect.fn("relay.api.organization.update_member")(function* (args) {
          const membership = yield* requireCallerIsAdmin();
          if (args.params.userId === membership.userId) {
            // An admin demoting themselves is how an organization ends up with
            // nobody who can administer it. Someone else has to do it.
            return yield* tenancyForbidden("cannot_change_own_role");
          }
          yield* requireMemberOfSameOrganization({
            organizationId: membership.organization.organizationId,
            userId: args.params.userId,
          });
          const updated = yield* organizations.updateMemberRole({
            organizationId: membership.organization.organizationId,
            userId: args.params.userId,
            role: args.payload.role,
          });
          if (!updated) {
            return yield* tenancyNotFound("member_not_found");
          }
          const identities = yield* directory.lookup({ userIds: [updated.userId] });
          yield* RepositoryPolicies.deliverPending(membership.organization.organizationId).pipe(
            Effect.catch(() => relayInternalErrorResponse("persistence_failed")),
          );
          return {
            ...updated,
            identity: identities.get(updated.userId) ?? null,
            accessRemoval: yield* RepositoryPolicies.status(
              membership.organization.organizationId,
            ).pipe(Effect.catch(() => relayInternalErrorResponse("persistence_failed"))),
          };
        }, mapRelayCommonApiErrors("not_authorized")),
      )
      .handle(
        "removeOrganizationMember",
        Effect.fn("relay.api.organization.remove_member")(function* (args) {
          const membership = yield* requireCallerIsAdmin();
          const organizationId = membership.organization.organizationId;
          const target = yield* requireMemberOfSameOrganization({
            organizationId,
            userId: args.params.userId,
          });
          if (
            target.role === "admin" &&
            (yield* organizations.countAdmins({ organizationId })) <= 1
          ) {
            return yield* tenancyForbidden("last_admin");
          }
          yield* transactions
            .withTransaction(
              Effect.gen(function* () {
                yield* organizations.removeMember({
                  organizationId,
                  userId: args.params.userId,
                });
                yield* repositories.revokeAllAccessForUser({
                  organizationId,
                  userId: args.params.userId,
                });
              }),
            )
            .pipe(
              Effect.catchTag("SqlError", () => relayInternalErrorResponse("persistence_failed")),
            );
          yield* RepositoryPolicies.deliverPending(organizationId).pipe(
            Effect.catch(() => relayInternalErrorResponse("persistence_failed")),
          );
          return {
            ok: true,
            accessRemoval: yield* RepositoryPolicies.status(organizationId).pipe(
              Effect.catch(() => relayInternalErrorResponse("persistence_failed")),
            ),
          };
        }, mapRelayCommonApiErrors("not_authorized")),
      )
      .handle(
        "listInvitations",
        Effect.fn("relay.api.organization.list_invitations")(function* () {
          const membership = yield* requireCallerIsAdmin();
          const pending = yield* invitations.listPending({
            organizationId: membership.organization.organizationId,
          });
          return {
            invitations: pending.map((invitation) => ({
              ...invitation,
              invitationId: RelayInvitationId.make(invitation.invitationId),
            })),
          };
        }, mapRelayCommonApiErrors("not_authorized")),
      )
      .handle(
        "createInvitation",
        Effect.fn("relay.api.organization.create_invitation")(function* (args) {
          const membership = yield* requireCallerIsAdmin();
          const email = Invitations.normalizeInvitationEmail(args.payload.email);
          const token = yield* makeInvitationToken();
          const created = yield* invitations.create({
            invitationId: yield* newId,
            organizationId: membership.organization.organizationId,
            email,
            role: args.payload.role,
            invitedByUserId: membership.userId,
            tokenHash: yield* hashInvitationToken(token),
          });
          return {
            invitation: {
              ...created,
              invitationId: RelayInvitationId.make(created.invitationId),
            },
            token,
          };
        }, mapRelayCommonApiErrors("not_authorized")),
      )
      .handle(
        "revokeInvitation",
        Effect.fn("relay.api.organization.revoke_invitation")(function* (args) {
          const membership = yield* requireCallerIsAdmin();
          const revoked = yield* invitations.revoke({
            organizationId: membership.organization.organizationId,
            invitationId: args.params.invitationId,
          });
          if (!revoked) {
            return yield* tenancyNotFound("invitation_not_found");
          }
          return { ok: true };
        }, mapRelayCommonApiErrors("not_authorized")),
      )
      .handle(
        "getGithubConnection",
        Effect.fn("relay.api.organization.get_github_connection")(function* () {
          const membership = yield* requireMembership();
          const installUrl = yield* githubApp.installUrl;
          const connection = yield* githubInstallations.getForOrganization({
            organizationId: membership.organization.organizationId,
          });
          return {
            installUrl,
            appSlug: installUrl === null ? null : githubAppSlugFromInstallUrl(installUrl),
            setupCallbackUrl: installUrl === null ? null : setupCallbackUrl,
            connection: connection
              ? {
                  installationId: connection.installationId,
                  accountLogin: connection.accountLogin,
                  accountType: connection.accountType,
                  connectedByUserId: connection.connectedByUserId,
                  connectedAt: connection.createdAt,
                }
              : null,
          };
        }, mapRelayCommonApiErrors("not_authorized")),
      )
      .handle(
        "connectGithub",
        Effect.fn("relay.api.organization.connect_github")(function* (args) {
          const membership = yield* requireCallerIsAdmin();
          // Verified against GitHub before it is recorded: an id alone proves
          // nothing, and a claim on an installation that does not exist would
          // leave the organization pointing at nothing.
          const installation = yield* githubApp
            .getInstallation({ installationId: args.payload.installationId })
            .pipe(Effect.catch(() => relayInternalErrorResponse("internal_error")));
          if (!installation) {
            return yield* tenancyNotFound("github_installation_not_found");
          }
          const claimed = yield* githubInstallations
            .claim({
              organizationId: membership.organization.organizationId,
              installationId: installation.installationId,
              accountLogin: installation.accountLogin,
              accountType: installation.accountType,
              connectedByUserId: membership.userId,
            })
            .pipe(
              Effect.catchTag("GithubInstallationAlreadyClaimed", () =>
                tenancyConflict("github_installation_claimed"),
              ),
            );
          return {
            installationId: claimed.installationId,
            accountLogin: claimed.accountLogin,
            accountType: claimed.accountType,
            connectedByUserId: claimed.connectedByUserId,
            connectedAt: claimed.createdAt,
          };
        }, mapRelayCommonApiErrors("not_authorized")),
      )
      .handle(
        "startGithubAppSetup",
        Effect.fn("relay.api.organization.start_github_app_setup")(function* (args) {
          const membership = yield* requireCallerIsAdmin();
          // One App serves every organization on this relay; the first admin
          // to need it creates it, everyone after that just connects.
          if ((yield* githubApp.installUrl) !== null) {
            return yield* tenancyConflict("github_app_configured");
          }
          return yield* githubAppSetup
            .begin({
              userId: membership.userId,
              organizationId: membership.organization.organizationId,
              returnUrl: args.payload.returnUrl,
              githubOrganization: args.payload.githubOrganization,
              name: args.payload.name,
            })
            .pipe(Effect.catch(() => relayInternalErrorResponse("internal_error")));
        }, mapRelayCommonApiErrors("not_authorized")),
      )
      .handle(
        "registerGithubApp",
        Effect.fn("relay.api.organization.register_github_app")(function* (args) {
          const membership = yield* requireCallerIsAdmin();
          if ((yield* githubApp.installUrl) !== null) {
            return yield* tenancyConflict("github_app_configured");
          }
          // GitHub is the authority on what the key opens; the pasted id only
          // has to agree with GitHub's answer.
          const described = yield* githubApp
            .describe({ appId: args.payload.appId.trim(), privateKey: args.payload.privateKey })
            .pipe(
              Effect.catchTag("GithubRequestFailed", () =>
                tenancyConflict("github_app_credentials_rejected"),
              ),
            );
          const privateKeySealed = yield* secretBox
            .seal(args.payload.privateKey)
            .pipe(Effect.catch(() => relayInternalErrorResponse("internal_error")));
          const record = yield* githubAppRecords
            .save({
              appId: described.appId,
              appSlug: described.appSlug,
              privateKeySealed,
              createdByUserId: membership.userId,
            })
            .pipe(Effect.catch(() => relayInternalErrorResponse("persistence_failed")));
          yield* Effect.logInfo("github app registered from organization settings", {
            appSlug: record.appSlug,
            organizationId: membership.organization.organizationId,
          });
          return { appId: record.appId, appSlug: record.appSlug, name: described.name };
        }, mapRelayCommonApiErrors("not_authorized")),
      )
      .handle(
        "listGithubInstallations",
        Effect.fn("relay.api.organization.list_github_installations")(function* () {
          const membership = yield* requireCallerIsAdmin();
          const organizationId = membership.organization.organizationId;
          const installations = yield* githubApp.listInstallations.pipe(
            Effect.catchTag("GithubAppNotConfigured", () =>
              tenancyNotFound("github_app_not_configured"),
            ),
            Effect.catchTag("GithubRequestFailed", () =>
              relayInternalErrorResponse("upstream_unavailable"),
            ),
          );
          const connection = yield* githubInstallations.getForOrganization({ organizationId });
          return {
            installations: installations.map((installation) => ({
              ...installation,
              connected: connection?.installationId === installation.installationId,
            })),
          };
        }, mapRelayCommonApiErrors("not_authorized")),
      )
      .handle(
        "startGithubInstall",
        Effect.fn("relay.api.organization.start_github_install")(function* (args) {
          const membership = yield* requireCallerIsAdmin();
          return yield* githubAppSetup
            .beginInstall({
              userId: membership.userId,
              organizationId: membership.organization.organizationId,
              returnUrl: args.payload.returnUrl,
            })
            .pipe(
              Effect.catchTag("GithubAppNotAvailable", () =>
                tenancyNotFound("github_app_not_configured"),
              ),
              Effect.catchTags({
                GithubAppSetupReturnUrlInvalid: () => relayInternalErrorResponse("internal_error"),
                GithubAppSetupStateInvalid: () => relayInternalErrorResponse("internal_error"),
                GithubAppPersistenceError: () => relayInternalErrorResponse("persistence_failed"),
              }),
            );
        }, mapRelayCommonApiErrors("not_authorized")),
      )
      .handle(
        "disconnectGithub",
        Effect.fn("relay.api.organization.disconnect_github")(function* () {
          const membership = yield* requireCallerIsAdmin();
          yield* githubInstallations.release({
            organizationId: membership.organization.organizationId,
          });
          return { ok: true };
        }, mapRelayCommonApiErrors("not_authorized")),
      )
      .handle(
        "listGithubRepositories",
        Effect.fn("relay.api.organization.list_github_repositories")(function* () {
          const membership = yield* requireMembership();
          const organizationId = membership.organization.organizationId;
          const connection = yield* githubInstallations.getForOrganization({ organizationId });
          if (!connection) {
            return yield* tenancyNotFound("github_not_connected");
          }
          const [candidates, registered] = yield* Effect.all([
            githubApp
              .listRepositories({ installationId: connection.installationId })
              .pipe(Effect.catch(() => relayInternalErrorResponse("internal_error"))),
            repositories.listForOrganization({ organizationId }),
          ]);
          const known = new Set(registered.flatMap((entry) => entry.canonicalKeys));
          return {
            repositories: candidates.map((candidate) => ({
              ...candidate,
              registered: known.has(candidate.canonicalKey),
            })),
          };
        }, mapRelayCommonApiErrors("not_authorized")),
      )
      .handle(
        "listProviderAccounts",
        Effect.fn("relay.api.organization.list_provider_accounts")(function* () {
          const membership = yield* requireCallerIsAdmin();
          const records = yield* providerAccounts.listForOrganization({
            organizationId: membership.organization.organizationId,
          });
          return { accounts: records.map(toApiProviderAccount) };
        }, mapRelayCommonApiErrors("not_authorized")),
      )
      .handle(
        "saveProviderAccount",
        Effect.fn("relay.api.organization.save_provider_account")(function* (args) {
          const membership = yield* requireCallerIsAdmin();
          const payloadSealed = yield* sealProviderAccountPayload(args.payload.payload).pipe(
            Effect.catch(() => relayInternalErrorResponse("internal_error")),
          );
          const record = yield* providerAccounts.save({
            organizationId: membership.organization.organizationId,
            provider: args.params.provider,
            kind: args.payload.payload.kind,
            label: args.payload.label,
            payloadSealed,
            userId: membership.userId,
          });
          yield* Effect.logInfo("organization provider account saved", {
            organizationId: membership.organization.organizationId,
            provider: record.provider,
            kind: record.kind,
          });
          return toApiProviderAccount(record);
        }, mapRelayCommonApiErrors("not_authorized")),
      )
      .handle(
        "deleteProviderAccount",
        Effect.fn("relay.api.organization.delete_provider_account")(function* (args) {
          const membership = yield* requireCallerIsAdmin();
          const removed = yield* providerAccounts.delete({
            organizationId: membership.organization.organizationId,
            provider: args.params.provider,
          });
          if (!removed) {
            return yield* tenancyNotFound("provider_account_not_found");
          }
          yield* Effect.logInfo("organization provider account removed", {
            organizationId: membership.organization.organizationId,
            provider: args.params.provider,
          });
          return { ok: true };
        }, mapRelayCommonApiErrors("not_authorized")),
      )
      .handle(
        "listSkills",
        Effect.fn("relay.api.organization.list_skills")(
          function* () {
            const membership = yield* requireMembership();
            const records = yield* organizationSkills.listForOrganization({
              organizationId: membership.organization.organizationId,
            });
            return { skills: yield* Effect.forEach(records, toApiOrganizationSkill) };
          },
          Effect.catchTag("OrganizationSkillFilesUnreadable", () =>
            relayInternalErrorResponse("internal_error"),
          ),
          mapRelayCommonApiErrors("not_authorized"),
        ),
      )
      .handle(
        "saveSkill",
        Effect.fn("relay.api.organization.save_skill")(
          function* (args) {
            const membership = yield* requireCallerIsAdmin();
            const { description } = yield* describeOrganizationSkillUpload({
              name: args.params.name,
              files: args.payload.files,
            });
            const filesJson = yield* encodeOrganizationSkillFiles(args.payload.files).pipe(
              Effect.catch(() => relayInternalErrorResponse("internal_error")),
            );
            const record = yield* organizationSkills.save({
              organizationId: membership.organization.organizationId,
              name: args.params.name,
              description,
              filesJson,
              userId: membership.userId,
            });
            yield* Effect.logInfo("organization skill saved", {
              organizationId: membership.organization.organizationId,
              name: record.name,
              files: args.payload.files.length,
            });
            return yield* toApiOrganizationSkill(record);
          },
          Effect.catchTag("OrganizationSkillFilesUnreadable", () =>
            relayInternalErrorResponse("internal_error"),
          ),
          mapRelayCommonApiErrors("not_authorized"),
        ),
      )
      .handle(
        "deleteSkill",
        Effect.fn("relay.api.organization.delete_skill")(function* (args) {
          const membership = yield* requireCallerIsAdmin();
          const removed = yield* organizationSkills.delete({
            organizationId: membership.organization.organizationId,
            name: args.params.name,
          });
          if (!removed) {
            return yield* tenancyNotFound("skill_not_found");
          }
          yield* Effect.logInfo("organization skill removed", {
            organizationId: membership.organization.organizationId,
            name: args.params.name,
          });
          return { ok: true };
        }, mapRelayCommonApiErrors("not_authorized")),
      )
      .handle(
        "acceptInvitation",
        Effect.fn("relay.api.organization.accept_invitation")(function* (args) {
          const { userId } = yield* RelayClientPrincipal;
          return yield* acceptInvitationRecord({ userId, token: args.payload.token });
        }, mapRelayCommonApiErrors("not_authorized")),
      );
  }),
);

export const repositoriesApi = HttpApiBuilder.group(
  RelayApi,
  "repositories",
  Effect.fnUntraced(function* (handlers) {
    const repositories = yield* Repositories.Repositories;
    const directory = yield* UserDirectory.UserDirectory;
    const githubApp = yield* GithubApp.GithubApp;
    const githubInstallations = yield* GithubInstallations.GithubInstallations;
    const transactions = yield* RelayDb.RelayTransactions;

    /** Keep repository writes and their authority checks in one transaction. */
    const atomically = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
      transactions
        .withTransaction(effect)
        .pipe(Effect.catchTag("SqlError", () => relayInternalErrorResponse("persistence_failed")));

    const mutateRepositoryAlias = Effect.fnUntraced(function* <E, R>(
      repositoryId: string,
      mutate: (repository: Repositories.RepositoryRecord) => Effect.Effect<void, E, R>,
    ) {
      const membership = yield* requireMembership();
      const repository = yield* requireMaintainableRepository({ membership, repositoryId });
      const sql = (yield* RelayDb.RelayDb).$client;
      return yield* atomically(
        Effect.gen(function* () {
          yield* lockMaintainableRepository(
            sql,
            { organizationId: repository.organizationId, repositoryId, userId: membership.userId },
            "write",
          );
          yield* mutate(repository);
          const updated = yield* repositories.getById({ repositoryId });
          return toApiRepository(updated ?? repository);
        }),
      );
    });

    return handlers
      .handle(
        "listRepositories",
        Effect.fn("relay.api.repositories.list")(function* () {
          const membership = yield* requireMembership();
          const organizationId = membership.organization.organizationId;
          const owned = yield* repositories.listForOrganization({ organizationId });
          const grants = yield* repositories.listAccessForUser({
            organizationId,
            userId: membership.userId,
          });
          const visible =
            membership.role === "admin"
              ? owned
              : owned.filter((repository) => grants.has(repository.repositoryId));
          return {
            repositories: visible.map((repository) =>
              toApiRepositorySummary(repository, grants.get(repository.repositoryId) ?? null),
            ),
          };
        }, mapRelayCommonApiErrors("not_authorized")),
      )
      .handle("getRepositoryWorkflowConfiguration", ({ params }) =>
        getRepositoryWorkflowConfiguration(params.repositoryId),
      )
      .handleRaw("updateRepositoryWorkflowConfiguration", ({ params, request }) =>
        updateRepositoryWorkflowConfiguration(params.repositoryId, request),
      )
      .handle(
        "registerRepository",
        Effect.fnUntraced(function* ({ payload }) {
          const { userId } = yield* RelayClientPrincipal;
          return yield* registerOrganizationRepository({ ...payload, userId });
        }, mapRelayCommonApiErrors("not_authorized")),
      )
      .handle(
        "lookupRepository",
        Effect.fnUntraced(function* (args) {
          const { userId } = yield* RelayClientPrincipal;
          return yield* lookupRegisteredRepository({
            userId,
            canonicalKey: args.payload.canonicalKey,
          });
        }, mapRelayCommonApiErrors("not_authorized")),
      )
      .handle(
        "deleteRepository",
        Effect.fn("relay.api.repositories.delete")(function* (args) {
          const membership = yield* requireCallerIsAdmin();
          yield* requireMaintainableRepository({
            membership,
            repositoryId: args.params.repositoryId,
          });
          yield* atomically(
            repositories.deleteRepository({ repositoryId: args.params.repositoryId }),
          );
          yield* RepositoryPolicies.deliverPending(membership.organization.organizationId).pipe(
            Effect.catch(() => relayInternalErrorResponse("persistence_failed")),
          );
          return {
            ok: true,
            accessRemoval: yield* RepositoryPolicies.status(
              membership.organization.organizationId,
            ).pipe(Effect.catch(() => relayInternalErrorResponse("persistence_failed"))),
          };
        }, mapRelayCommonApiErrors("not_authorized")),
      )
      .handle(
        "addRepositoryAlias",
        Effect.fn("relay.api.repositories.add_alias")(
          ({ params, payload }) =>
            mutateRepositoryAlias(params.repositoryId, ({ repositoryId, organizationId }) =>
              repositories
                .addAlias({ repositoryId, organizationId, ...payload })
                .pipe(
                  Effect.catchTag("RepositoryCanonicalKeyTaken", () =>
                    tenancyConflict("canonical_key_taken"),
                  ),
                ),
            ),
          mapRelayCommonApiErrors("not_authorized"),
        ),
      )
      .handle(
        "removeRepositoryAlias",
        Effect.fn("relay.api.repositories.remove_alias")(
          ({ params, payload }) =>
            mutateRepositoryAlias(
              params.repositoryId,
              Effect.fnUntraced(function* ({ repositoryId }) {
                const outcome = yield* repositories.removeAlias({ repositoryId, ...payload });
                if (outcome === "last-alias") return yield* tenancyConflict("last_alias");
                if (outcome === "not-found") return yield* tenancyNotFound("alias_not_found");
              }),
            ),
          mapRelayCommonApiErrors("not_authorized"),
        ),
      )
      .handle(
        "listRepositoryAccess",
        Effect.fn("relay.api.repositories.list_access")(function* (args) {
          const membership = yield* requireMembership();
          const { repository } = yield* requireVisibleRepository({
            membership,
            repositoryId: args.params.repositoryId,
          });
          const access = yield* repositories.listAccess({
            repositoryId: repository.repositoryId,
          });
          const identities = yield* directory.lookup({
            userIds: access.map((entry) => entry.userId),
          });
          return {
            access: access.map((entry) => ({
              ...entry,
              identity: identities.get(entry.userId) ?? null,
            })),
          };
        }, mapRelayCommonApiErrors("not_authorized")),
      )
      .handle(
        "grantRepositoryAccess",
        Effect.fn("relay.api.repositories.grant_access")(function* (args) {
          const membership = yield* requireMembership();
          const repository = yield* requireMaintainableRepository({
            membership,
            repositoryId: args.params.repositoryId,
          });
          yield* requireMemberOfSameOrganization({
            organizationId: repository.organizationId,
            userId: args.payload.userId,
          });
          const granted = yield* repositories.grantAccess({
            repositoryId: repository.repositoryId,
            organizationId: repository.organizationId,
            userId: args.payload.userId,
            role: args.payload.role,
          });
          const identities = yield* directory.lookup({ userIds: [granted.userId] });
          yield* RepositoryPolicies.deliverPending(repository.organizationId).pipe(
            Effect.catch(() => relayInternalErrorResponse("persistence_failed")),
          );
          return { ...granted, identity: identities.get(granted.userId) ?? null };
        }, mapRelayCommonApiErrors("not_authorized")),
      )
      .handle(
        "revokeRepositoryAccess",
        Effect.fn("relay.api.repositories.revoke_access")(function* (args) {
          const membership = yield* requireMembership();
          const repository = yield* requireMaintainableRepository({
            membership,
            repositoryId: args.params.repositoryId,
          });
          const revoked = yield* repositories.revokeAccess({
            repositoryId: repository.repositoryId,
            userId: args.params.userId,
          });
          if (!revoked) {
            return yield* tenancyNotFound("member_not_found");
          }
          yield* RepositoryPolicies.deliverPending(repository.organizationId).pipe(
            Effect.catch(() => relayInternalErrorResponse("persistence_failed")),
          );
          return {
            ok: true,
            accessRemoval: yield* RepositoryPolicies.status(repository.organizationId).pipe(
              Effect.catch(() => relayInternalErrorResponse("persistence_failed")),
            ),
          };
        }, mapRelayCommonApiErrors("not_authorized")),
      );
  }),
);

import { RelayClientPrincipal } from "@t3tools/contracts/relay";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { Organizations } from "../tenancy/Organizations.ts";
import { Repositories } from "../tenancy/Repositories.ts";
import { ThreadVmRuntimeConfiguration } from "../threads/ThreadVmRuntimeConfiguration.ts";
import { databaseUrl, withDatabase } from "../workflowSources/test-fixture.ts";

export { databaseUrl, withDatabase };

const organizationRoles: Record<string, "admin" | "member"> = {
  admin: "admin",
  maintainer: "member",
  developer: "member",
  newcomer: "member",
  stranger: "member",
};
type RepositoryRole = "maintainer" | "developer";
const organizationRepositories = ["repo", "repo-2", "repo-3"];
const everyRepository = (role: RepositoryRole) =>
  Object.fromEntries(organizationRepositories.map((repositoryId) => [repositoryId, role]));
const repositoryRoles: Record<string, Record<string, RepositoryRole>> = {
  maintainer: everyRepository("maintainer"),
  developer: everyRepository("developer"),
  newcomer: { "repo-2": "maintainer" },
};
const repository = (repositoryId: string) => ({
  repositoryId,
  organizationId: organizationRepositories.includes(repositoryId) ? "org" : "other-org",
  name: `Name of ${repositoryId}`,
  canonicalKeys: [],
  createdAt: "2026",
});

export const boardMembers = Layer.mergeAll(
  Layer.mock(Organizations)({
    getMembershipForUser: ({ userId }) =>
      Effect.succeed({
        organization: { organizationId: "org", name: "Organization", createdAt: "2026" },
        userId,
        role: organizationRoles[userId] ?? "member",
        joinedAt: "2026",
      }),
  }),
  Layer.mock(Repositories)({
    getById: ({ repositoryId }) => Effect.succeed(repository(repositoryId)),
    getAccess: ({ userId, repositoryId }) =>
      Effect.succeed(repositoryRoles[userId]?.[repositoryId] ?? null),
    listForOrganization: ({ organizationId }) =>
      Effect.succeed(organizationId === "org" ? organizationRepositories.map(repository) : []),
    listAccessForUser: ({ userId }) =>
      Effect.succeed(new Map(Object.entries(repositoryRoles[userId] ?? {}))),
  }),
);

export const boardTenancy = Layer.mergeAll(
  Layer.succeed(ThreadVmRuntimeConfiguration, { settings: undefined }),
  boardMembers,
);

export const asMember =
  (userId: string) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    effect.pipe(
      Effect.provide(boardMembers),
      Effect.provideService(RelayClientPrincipal, { userId, token: "token" }),
    );

export const asUser =
  (userId: string) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    effect.pipe(
      Effect.provide(boardTenancy),
      Effect.provideService(RelayClientPrincipal, { userId, token: "token" }),
    );

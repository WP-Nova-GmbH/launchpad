import { describe, expect, it } from "@effect/vitest";
import * as PgDrizzle from "drizzle-orm/effect-postgres";
import * as Effect from "effect/Effect";

import {
  databaseUrl,
  organizationId,
  userId,
  withDatabase,
} from "../tenancy/CodexVmConnections.test-fixture.ts";
import { GithubApp, GithubAppNotConfigured, GithubRequestFailed } from "../tenancy/GithubApp.ts";
import { mintThreadVmRepositoryToken } from "./ThreadEnvironmentApi.ts";
import {
  owner,
  provideVmGuest,
  readyVmGuest,
  repositoryId,
  seedVmGuest,
} from "./ThreadVmGuest.test-fixture.ts";

const canonicalKey = "github.com/test/repo";

const mintFailure = (failure: GithubAppNotConfigured | GithubRequestFailed) =>
  withDatabase((request) =>
    request(() =>
      Effect.gen(function* () {
        const db = yield* PgDrizzle.makeWithDefaults();
        const sql = db.$client;
        yield* seedVmGuest(sql);
        yield* readyVmGuest(sql);
        yield* sql`INSERT INTO relay_repository_aliases(canonical_key,repository_id,organization_id,created_at)
          VALUES(${canonicalKey},${repositoryId},${organizationId},'now')`;
        yield* sql`INSERT INTO relay_github_installations(organization_id,installation_id,account_login,account_type,connected_by_user_id,created_at,updated_at)
          VALUES(${organizationId},'42','test','Organization',${userId},'now','now')`;
        return yield* provideVmGuest(db)(
          mintThreadVmRepositoryToken({ ...owner, canonicalKey }),
        ).pipe(
          Effect.provideService(
            GithubApp,
            GithubApp.of({
              installUrl: Effect.succeed(null),
              gitMetadata: Effect.succeed({ status: "unconfigured" }),
              getInstallation: () => Effect.die("unexpected installation read"),
              listRepositories: () => Effect.die("unexpected repository list"),
              listInstallations: Effect.die("unexpected installation list"),
              describe: () => Effect.die("unexpected app read"),
              mintInstallationToken: () => Effect.die("unexpected installation token"),
              resolveRepositoryBranch: () => Effect.die("unexpected branch read"),
              observeWorkflowPublication: () => Effect.die("unexpected publication read"),
              mintRepositoryToken: () => Effect.fail(failure),
            }),
          ),
          Effect.flip,
        );
      }),
    ),
  );

const failed = (status: number, details: Partial<GithubRequestFailed> = {}) =>
  new GithubRequestFailed({ operation: "mint-token", status, cause: "fixture", ...details });

describe.skipIf(!databaseUrl)("VM repository token failures (PostgreSQL)", () => {
  it.effect("answers each GitHub token failure with the relay error that names its cause", () =>
    Effect.gen(function* () {
      for (const [failure, expected] of [
        [
          new GithubAppNotConfigured(),
          { _tag: "RelayTenancyNotFoundError", reason: "github_app_not_configured" },
        ],
        [
          failed(422, { permissionDenied: true }),
          { _tag: "RelayTenancyForbiddenError", reason: "no_repository_access" },
        ],
        [
          failed(404),
          { _tag: "RelayTenancyNotFoundError", reason: "github_installation_not_found" },
        ],
        [
          failed(401),
          { _tag: "RelayTenancyConflictError", reason: "github_app_credentials_rejected" },
        ],
        [
          failed(403, { rateLimited: true }),
          { _tag: "RelayInternalError", reason: "upstream_unavailable" },
        ],
        [failed(502), { _tag: "RelayInternalError", reason: "upstream_unavailable" }],
      ] as const)
        expect(yield* mintFailure(failure)).toMatchObject(expected);
    }),
  );
});

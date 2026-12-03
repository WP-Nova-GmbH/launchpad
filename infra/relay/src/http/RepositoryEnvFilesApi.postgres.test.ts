import { describe, expect, layer } from "@effect/vitest";
import * as NodeUtil from "node:util";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as PgClient from "@effect/sql-pg/PgClient";
import {
  RELAY_ENV_FILE_TOTAL_MAX_BYTES,
  RelayApi,
  RelayClientAuth,
  RelayClientPrincipal,
  type RelayUpdateRepositoryEnvFiles,
} from "@t3tools/contracts/relay";
import * as PgDrizzle from "drizzle-orm/effect-postgres";
import { migrate } from "drizzle-orm/effect-postgres/migrator";
import * as Crypto from "effect/Crypto";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as Tracer from "effect/Tracer";
import {
  HttpClient,
  HttpRouter,
  HttpServer,
  HttpServerRequest,
  HttpServerResponse,
} from "effect/unstable/http";
import { HttpApi, HttpApiBuilder } from "effect/unstable/httpapi";
import * as Statement from "effect/unstable/sql/Statement";
import { RelayConfiguration } from "../Config.ts";
import * as SecretBox from "../auth/SecretBox.ts";
import { RelayDb, RelayTransactions } from "../db.ts";
import { readEnvFilesForFreeze } from "../jobs/RepositoryEnvFiles.ts";
import { GithubApp } from "../tenancy/GithubApp.ts";
import { GithubInstallations } from "../tenancy/GithubInstallations.ts";
import * as Organizations from "../tenancy/Organizations.ts";
import * as Repositories from "../tenancy/Repositories.ts";
import { UserDirectory } from "../tenancy/UserDirectory.ts";
import { configLayer } from "../workflowSources/test-fixture.ts";
import { relayCors, relayNotFoundRoute, traceRelayHttpRequestWith } from "./Api.ts";
import { getRepositoryEnvFiles, updateRepositoryEnvFiles } from "./RepositoryEnvFilesApi.ts";
import { repositoriesApi } from "./TenancyApi.ts";

const databaseUrl = process.env.LAUNCHPAD_VM_TEST_DATABASE_URL;
const migrated = Layer.effectDiscard(
  Effect.gen(function* () {
    if (!databaseUrl || !/^\/launchpad_vm_test_[a-z0-9_]+$/u.test(new URL(databaseUrl).pathname))
      return yield* Effect.die("Tests require a dedicated launchpad_vm_test_* database");
    yield* migrate(yield* PgDrizzle.makeWithDefaults(), {
      migrationsFolder: new URL("../../migrations/postgres/", import.meta.url).pathname,
      migrationsTable: "relay_migrations",
    });
  }),
).pipe(
  Layer.provideMerge(PgClient.layer({ url: Redacted.make(databaseUrl ?? ""), maxConnections: 5 })),
);
const services = Layer.mergeAll(
  Organizations.layer,
  Repositories.layer,
  RelayTransactions.layer,
).pipe(
  Layer.provideMerge(
    Layer.effect(RelayDb, PgDrizzle.makeWithDefaults()).pipe(Layer.provide(migrated)),
  ),
  Layer.provideMerge(
    Layer.mergeAll(
      NodeCrypto.layer,
      SecretBox.layer.pipe(Layer.provide(configLayer)),
      configLayer,
      Layer.succeed(
        HttpClient.HttpClient,
        HttpClient.make(() => Effect.die("Unexpected upstream call")),
      ),
      Layer.mock(UserDirectory, {}),
      Layer.mock(GithubApp, {}),
      Layer.mock(GithubInstallations, {}),
    ),
  ),
  Layer.provide(NodeServices.layer),
);

const fixture = Effect.fnUntraced(function* () {
  const crypto = yield* Crypto.Crypto;
  const organizationId = yield* crypto.randomUUIDv4;
  const repositoryId = yield* crypto.randomUUIDv4;
  const admin = yield* crypto.randomUUIDv4;
  const maintainer = yield* crypto.randomUUIDv4;
  const developer = yield* crypto.randomUUIDv4;
  const outsider = yield* crypto.randomUUIDv4;
  const organizations = yield* Organizations.Organizations;
  const repositories = yield* Repositories.Repositories;
  yield* organizations.ensureForUser({ organizationId, userId: admin });
  yield* organizations.addMember({ organizationId, userId: maintainer, role: "member" });
  yield* organizations.addMember({ organizationId, userId: developer, role: "member" });
  yield* organizations.ensureForUser({
    organizationId: yield* crypto.randomUUIDv4,
    userId: outsider,
  });
  yield* repositories.register({
    organizationId,
    repositoryId,
    name: "Workflow repository",
    canonicalKey: "github.com/launchpad/" + repositoryId,
    createdByUserId: maintainer,
  });
  yield* repositories.grantAccess({
    organizationId,
    repositoryId,
    userId: developer,
    role: "developer",
  });
  return { organizationId, repositoryId, admin, maintainer, developer, outsider };
});

type Mutation = RelayUpdateRepositoryEnvFiles["mutation"];
type SaveEntries = Extract<Mutation, { kind: "saveFile" }>["entries"];
type ImportFiles = Extract<Mutation, { kind: "importFiles" }>["files"];
const variable = (name: string, value: string) => ({ kind: "variable", name, value }) as const;
const secret = (name: string, value: string) => ({ kind: "secret", name, value }) as const;
const keep = (name: string) => ({ kind: "keepSecret", name }) as const;
const saveFile = (path: string, entries: SaveEntries): Mutation => ({
  kind: "saveFile",
  path,
  entries,
});

const Json = Schema.fromJsonString(Schema.Unknown);
const encode = Schema.encodeSync(Json);
const decode = Schema.decodeUnknownSync(Json);
const request = (repositoryId: string, userId: string, body?: string) =>
  HttpServerRequest.fromWeb(
    new Request("https://relay.test/v1/repositories/" + repositoryId + "/env-files", {
      headers: { authorization: "Bearer " + userId, "content-type": "application/json" },
      ...(body === undefined ? {} : { method: "PATCH", body }),
    }),
  );
const buildHttp = Effect.fnUntraced(function* () {
  const deps = Layer.succeedContext(
    yield* Effect.context<
      | RelayDb
      | RelayTransactions
      | SecretBox.RelaySecretBox
      | Organizations.Organizations
      | Repositories.Repositories
      | UserDirectory
      | GithubApp
      | GithubInstallations
      | Crypto.Crypto
      | RelayConfiguration
      | HttpClient.HttpClient
    >(),
  );
  const api = HttpApi.make("RelayApi").add(RelayApi.groups.repositories);
  const routes = HttpApiBuilder.layer(api).pipe(
    Layer.provide(
      repositoriesApi.pipe(
        HttpRouter.provideRequest(deps),
        Layer.provide(deps),
        Layer.provideMerge(
          Layer.succeed(RelayClientAuth, {
            clientBearer: (effect, { credential }) =>
              Effect.provideService(effect, RelayClientPrincipal, {
                userId: Redacted.value(credential).trimStart(),
                token: "test",
              }),
          }),
        ),
      ),
    ),
    Layer.provide(HttpServer.layerServices),
  );
  return yield* HttpRouter.toHttpEffect(Layer.mergeAll(routes, relayCors, relayNotFoundRoute));
});

const call = Effect.fnUntraced(function* (
  http: Effect.Success<ReturnType<typeof buildHttp>>,
  repositoryId: string,
  userId: string,
  update?: RelayUpdateRepositoryEnvFiles,
) {
  const response = yield* http.pipe(
    Effect.provideService(
      HttpServerRequest.HttpServerRequest,
      request(repositoryId, userId, update && encode(update)),
    ),
  );
  return {
    status: response.status,
    body: decode(yield* Effect.promise(() => HttpServerResponse.toWeb(response).text())),
  };
});

const callAlias = Effect.fnUntraced(function* (
  http: Effect.Success<ReturnType<typeof buildHttp>>,
  repositoryId: string,
  userId: string,
  canonicalKey: string,
  operation: "add" | "remove",
) {
  const path = `/v1/repositories/${repositoryId}/aliases${operation === "remove" ? "/remove" : ""}`;
  const response = yield* http.pipe(
    Effect.provideService(
      HttpServerRequest.HttpServerRequest,
      HttpServerRequest.fromWeb(
        new Request(`https://relay.test${path}`, {
          method: "POST",
          headers: { authorization: "Bearer " + userId, "content-type": "application/json" },
          body: encode({ canonicalKey }),
        }),
      ),
    ),
  );
  return {
    status: response.status,
    body: decode(yield* Effect.promise(() => HttpServerResponse.toWeb(response).text())),
  };
});

const invalid = { status: 422, body: { reason: "env_files_invalid" } };
const limited = { status: 422, body: { reason: "env_files_limit" } };

describe.skipIf(!databaseUrl)("repository env files HTTP (Postgres)", () => {
  layer(services)((it) => {
    it.effect("returns variables and secret names, and scopes both methods to maintainers", () =>
      Effect.gen(function* () {
        const scope = yield* fixture();
        const http = yield* buildHttp();
        const preflight = yield* http.pipe(
          Effect.provideService(
            HttpServerRequest.HttpServerRequest,
            HttpServerRequest.fromWeb(
              new Request(
                "https://relay.test/v1/repositories/" + scope.repositoryId + "/env-files",
                {
                  method: "OPTIONS",
                  headers: {
                    origin: "https://launchpad.test",
                    "access-control-request-method": "PATCH",
                    "access-control-request-headers": "authorization,content-type",
                  },
                },
              ),
            ),
          ),
        );
        expect(preflight.status).toBe(204);
        expect(preflight.headers["access-control-allow-methods"]?.split(",")).toContain("PATCH");
        const {
          repositoryId: repo,
          organizationId,
          admin,
          maintainer,
          developer,
          outsider,
        } = scope;
        const sql = (yield* RelayDb).$client;
        const box = yield* SecretBox.RelaySecretBox;
        const token = "first-secret-value\n\t";
        expect(yield* call(http, repo, admin)).toEqual({
          status: 200,
          body: { organizationId, repositoryId: repo, revision: 0, files: [] },
        });
        expect((yield* call(http, repo, developer)).status).toBe(403);
        expect((yield* call(http, repo, outsider)).status).toBe(404);
        const web = saveFile("apps/web/.env", [variable("APP_MODE", " value\n\t ")]);
        expect(
          (yield* call(http, repo, developer, { expectedRevision: 0, mutation: web })).status,
        ).toBe(403);
        expect(
          (yield* call(http, repo, outsider, { expectedRevision: 0, mutation: web })).status,
        ).toBe(404);
        expect(
          (yield* call(http, repo, maintainer, { expectedRevision: 0, mutation: web })).status,
        ).toBe(200);
        const api = saveFile("apps/api/.env.local", [
          secret("API_TOKEN", token),
          variable("API_URL", "https://api.test"),
        ]);
        expect(yield* call(http, repo, maintainer, { expectedRevision: 1, mutation: api })).toEqual(
          {
            status: 200,
            body: {
              organizationId,
              repositoryId: repo,
              revision: 2,
              files: [
                {
                  path: "apps/api/.env.local",
                  entries: [
                    { kind: "secret", name: "API_TOKEN" },
                    variable("API_URL", "https://api.test"),
                  ],
                },
                { path: "apps/web/.env", entries: [variable("APP_MODE", " value\n\t ")] },
              ],
            },
          },
        );
        expect((yield* call(http, repo, admin)).body).toMatchObject({
          revision: 2,
          files: [{ entries: [{ kind: "secret", name: "API_TOKEN" }, { name: "API_URL" }] }, {}],
        });
        const [stored] = yield* sql<{ files: string }>`
          SELECT files::text FROM relay_repository_env_files WHERE repository_id=${repo}
        `;
        expect(stored!.files).not.toContain("first-secret-value");
        expect(yield* readEnvFilesForFreeze(sql, box, scope)).toEqual({
          revision: 2,
          files: [
            {
              path: "apps/api/.env.local",
              entries: [secret("API_TOKEN", token), variable("API_URL", "https://api.test")],
            },
            { path: "apps/web/.env", entries: [variable("APP_MODE", " value\n\t ")] },
          ],
          hasSecrets: true,
        });

        const reordered = saveFile("apps/api/.env.local", [
          variable("API_URL", "https://next.test"),
          keep("API_TOKEN"),
        ]);
        expect(
          (yield* call(http, repo, admin, { expectedRevision: 2, mutation: reordered })).body,
        ).toMatchObject({
          revision: 3,
          files: [{ entries: [{ name: "API_URL" }, { kind: "secret", name: "API_TOKEN" }] }, {}],
        });
        expect((yield* readEnvFilesForFreeze(sql, box, scope)).files[0]).toEqual({
          path: "apps/api/.env.local",
          entries: [variable("API_URL", "https://next.test"), secret("API_TOKEN", token)],
        });
        const rotated = saveFile("apps/api/.env.local", [secret("API_TOKEN", "new-secret-value")]);
        expect(
          (yield* call(http, repo, maintainer, { expectedRevision: 3, mutation: rotated })).status,
        ).toBe(200);
        expect((yield* readEnvFilesForFreeze(sql, box, scope)).files[0]).toEqual({
          path: "apps/api/.env.local",
          entries: [secret("API_TOKEN", "new-secret-value")],
        });

        for (const [revision, path] of [
          [4, "apps/api/.env.local"],
          [5, "apps/web/.env"],
        ] as const)
          expect(
            (yield* call(http, repo, maintainer, {
              expectedRevision: revision,
              mutation: { kind: "deleteFile", path },
            })).status,
          ).toBe(200);
        expect((yield* call(http, repo, admin)).body).toMatchObject({ revision: 6, files: [] });
        expect(
          yield* call(http, repo, maintainer, {
            expectedRevision: 6,
            mutation: { kind: "deleteFile", path: "apps/web/.env" },
          }),
        ).toMatchObject(invalid);
        expect(
          yield* call(http, repo, admin, { expectedRevision: 0, mutation: web }),
        ).toMatchObject({ status: 409, body: { reason: "env_files_changed" } });
        yield* sql`DELETE FROM relay_repositories WHERE repository_id=${repo}`;
        expect(
          yield* sql`SELECT repository_id FROM relay_repository_env_files WHERE repository_id=${repo}`,
        ).toHaveLength(0);
      }).pipe(Effect.scoped),
    );

    it.effect("keeps a saved secret only for the same name in the same file", () =>
      Effect.gen(function* () {
        const scope = yield* fixture();
        const http = yield* buildHttp();
        const sql = (yield* RelayDb).$client;
        const box = yield* SecretBox.RelaySecretBox;
        const write = (expectedRevision: number, mutation: Mutation) =>
          call(http, scope.repositoryId, scope.maintainer, { expectedRevision, mutation });
        const files: ImportFiles = [
          {
            path: "apps/api/.env",
            replace: false,
            entries: [secret("TOKEN", "api-secret-value"), variable("MODE", "api")],
          },
          { path: "apps/web/.env", replace: false, entries: [variable("TOKEN", "public")] },
        ];
        expect((yield* write(0, { kind: "importFiles", files })).status).toBe(200);
        for (const mutation of [
          saveFile("apps/api/.env", [keep("MISSING")]),
          saveFile("apps/api/.env", [keep("MODE")]),
          saveFile("apps/web/.env", [keep("TOKEN")]),
          saveFile("apps/worker/.env", [keep("TOKEN")]),
          saveFile("apps/api/.env", [keep("TOKEN"), keep("TOKEN")]),
          saveFile("apps/api/.env", [keep("TOKEN"), variable("TOKEN", "duplicate")]),
        ])
          expect(yield* write(1, mutation)).toMatchObject(invalid);

        expect(
          (yield* write(1, saveFile("apps/api/.env", [variable("MODE", "next")]))).body,
        ).toMatchObject({
          revision: 2,
          files: [
            { path: "apps/api/.env", entries: [variable("MODE", "next")] },
            { path: "apps/web/.env" },
          ],
        });
        // Saving a file without its secret drops the value for good.
        expect(yield* write(2, saveFile("apps/api/.env", [keep("TOKEN")]))).toMatchObject(invalid);
        expect((yield* readEnvFilesForFreeze(sql, box, scope)).hasSecrets).toBe(false);
      }).pipe(Effect.scoped),
    );

    it.effect("serializes first saves and rejects invalid paths, keys and values", () =>
      Effect.gen(function* () {
        const { repositoryId: repo, maintainer } = yield* fixture();
        const http = yield* buildHttp();
        const replies = yield* Effect.forEach(
          ["a", "b"],
          (value) =>
            call(http, repo, maintainer, {
              expectedRevision: 0,
              mutation: saveFile("apps/web/.env", [variable("APP_MODE", value)]),
            }),
          { concurrency: 2 },
        );
        expect(replies.map((reply) => reply.status).sort()).toEqual([200, 409]);
        const plain = [variable("APP_MODE", "a")];
        for (const mutation of [
          saveFile("/apps/.env", plain),
          saveFile("apps/../.env", plain),
          saveFile("apps//.env", plain),
          saveFile("apps\\.env", plain),
          saveFile(".git/config", plain),
          saveFile("apps/.GIT/hooks", plain),
          saveFile("apps/web", plain),
          saveFile("apps/web/.env/nested", plain),
          saveFile("apps/api/.env", []),
          saveFile("apps/api/.env", [variable("1BAD", "a")]),
          saveFile("apps/api/.env", [variable("A", "a"), variable("A", "b")]),
          saveFile("apps/api/.env", [variable("A", "a\0b")]),
          saveFile("apps/api/.env", [variable("A", "a\rb")]),
          saveFile("apps/api/.env", [variable("A", "\uD800")]),
          saveFile("apps/api/.env", [variable("A", "'\"`\\")]),
          saveFile("apps/api/.env", [secret("TOKEN", "")]),
          { kind: "importFiles", files: [] },
        ] satisfies ReadonlyArray<Mutation>)
          expect(
            yield* call(http, repo, maintainer, { expectedRevision: 1, mutation }),
          ).toMatchObject(invalid);
        expect(
          yield* call(http, repo, maintainer, {
            expectedRevision: 1,
            mutation: saveFile("apps/api/.env", [
              variable("A", "a".repeat(RELAY_ENV_FILE_TOTAL_MAX_BYTES)),
            ]),
          }),
        ).toMatchObject(limited);
        expect((yield* call(http, repo, maintainer)).body).toMatchObject({ revision: 1 });
      }).pipe(Effect.scoped),
    );

    it.effect("counts every path, key and value against one repository size budget", () =>
      Effect.gen(function* () {
        const http = yield* buildHttp();
        // File and key counts do not matter on their own: 60 files with 600 keys save.
        const crowded = yield* fixture();
        const write = (repo: typeof crowded, expectedRevision: number, mutation: Mutation) =>
          call(http, repo.repositoryId, repo.maintainer, { expectedRevision, mutation });
        const imported = Array.from({ length: 60 }, (_, index) => ({
          path: `apps/app-${index}/.env`,
          replace: false,
          entries: Array.from({ length: 10 }, (_, key) => variable(`KEY_${key}`, "v")),
        }));
        expect((yield* write(crowded, 0, { kind: "importFiles", files: imported })).status).toBe(
          200,
        );

        // ".env" (4 bytes) plus "BIG" (3) plus the value fills the budget exactly, and a long
        // secret needs no per-value allowance.
        const full = yield* fixture();
        const exact = saveFile(".env", [
          secret("BIG", "s".repeat(RELAY_ENV_FILE_TOTAL_MAX_BYTES - 7)),
        ]);
        expect((yield* write(full, 0, exact)).status).toBe(200);
        expect(yield* write(full, 1, saveFile("apps/.env", [variable("A", "")]))).toMatchObject(
          limited,
        );
        // Short secrets save; only output masking ignores them.
        expect((yield* write(full, 1, saveFile(".env", [secret("BIG", "x")]))).status).toBe(200);
      }).pipe(Effect.scoped),
    );

    it.effect("imports files atomically and requires explicit replacements", () =>
      Effect.gen(function* () {
        const scope = yield* fixture();
        const { repositoryId: repo, maintainer, developer } = scope;
        const http = yield* buildHttp();
        const sql = (yield* RelayDb).$client;
        const box = yield* SecretBox.RelaySecretBox;
        const importFiles = (expectedRevision: number, files: ImportFiles, userId = maintainer) =>
          call(http, repo, userId, {
            expectedRevision,
            mutation: { kind: "importFiles", files },
          });
        const web = {
          path: "apps/web/.env",
          replace: false,
          entries: [variable("APP_MODE", "production")],
        };
        const api = {
          path: "apps/api/.env",
          replace: false,
          entries: [secret("DEPLOY_TOKEN", "imported-secret"), variable("APP_MODE", "api")],
        };

        expect((yield* importFiles(0, [web, api], developer)).status).toBe(403);
        expect(yield* importFiles(0, [web, { ...api, path: ".git/env" }])).toMatchObject(invalid);
        expect(yield* importFiles(0, [web, web])).toMatchObject(invalid);
        expect(yield* importFiles(0, [web, { ...api, replace: true }])).toMatchObject(invalid);
        expect((yield* call(http, repo, maintainer)).body).toMatchObject({
          revision: 0,
          files: [],
        });

        const saved = yield* importFiles(0, [web, api]);
        expect(saved).toMatchObject({
          status: 200,
          body: {
            revision: 1,
            files: [
              {
                path: "apps/api/.env",
                entries: [{ kind: "secret", name: "DEPLOY_TOKEN" }, variable("APP_MODE", "api")],
              },
              { path: "apps/web/.env", entries: [variable("APP_MODE", "production")] },
            ],
          },
        });
        expect(encode(saved.body)).not.toContain("imported-secret");

        const worker = {
          path: "apps/worker/.env",
          replace: false,
          entries: [variable("QUEUE", "jobs")],
        };
        expect((yield* importFiles(0, [worker])).status).toBe(409);
        expect(yield* importFiles(1, [worker, web])).toMatchObject(invalid);
        expect((yield* call(http, repo, maintainer)).body).toEqual(saved.body);

        const rotated = {
          ...api,
          replace: true,
          entries: [secret("DEPLOY_TOKEN", "rotated-secret")],
        };
        expect((yield* importFiles(1, [worker, rotated])).status).toBe(200);
        expect(yield* readEnvFilesForFreeze(sql, box, scope)).toEqual({
          revision: 2,
          files: [
            { path: "apps/api/.env", entries: [secret("DEPLOY_TOKEN", "rotated-secret")] },
            { path: "apps/web/.env", entries: [variable("APP_MODE", "production")] },
            { path: "apps/worker/.env", entries: [variable("QUEUE", "jobs")] },
          ],
          hasSecrets: true,
        });

        // A merging import keeps a saved secret by name and adds keys from the checkout.
        const merged = {
          path: "apps/api/.env",
          replace: true,
          entries: [
            { kind: "keepSecret" as const, name: "DEPLOY_TOKEN" },
            variable("APP_MODE", "api"),
          ],
        };
        expect(
          yield* importFiles(2, [
            { ...merged, entries: [{ kind: "keepSecret" as const, name: "NEVER_SAVED" }] },
          ]),
        ).toMatchObject(invalid);
        expect((yield* importFiles(2, [merged])).status).toBe(200);
        expect(yield* readEnvFilesForFreeze(sql, box, scope)).toMatchObject({
          revision: 3,
          files: [
            {
              path: "apps/api/.env",
              entries: [secret("DEPLOY_TOKEN", "rotated-secret"), variable("APP_MODE", "api")],
            },
            {},
            {},
          ],
        });
      }).pipe(Effect.scoped),
    );

    it.effect("refuses stored env files that break the rules or a secret's binding", () =>
      Effect.gen(function* () {
        const scope = yield* fixture();
        const { repositoryId: repo, maintainer } = scope;
        const http = yield* buildHttp();
        const sql = (yield* RelayDb).$client;
        const box = yield* SecretBox.RelaySecretBox;
        const files: ImportFiles = [
          { path: "apps/api/.env", replace: false, entries: [secret("TOKEN", "api-secret-value")] },
          { path: "apps/web/.env", replace: false, entries: [secret("TOKEN", "web-secret-value")] },
        ];
        expect(
          (yield* call(http, repo, maintainer, {
            expectedRevision: 0,
            mutation: { kind: "importFiles", files },
          })).status,
        ).toBe(200);
        // A sealed value moved to another file no longer matches the path it was saved for.
        yield* sql`UPDATE relay_repository_env_files
          SET files=jsonb_set(files,'{1,entries,0,sealed}',files#>'{0,entries,0,sealed}')
          WHERE repository_id=${repo}`;
        expect(yield* Effect.flip(readEnvFilesForFreeze(sql, box, scope))).toMatchObject({
          reason: "storage",
        });
        expect((yield* call(http, repo, maintainer)).status).toBe(200);
        yield* sql`UPDATE relay_repository_env_files
          SET files=files || '[{"path":"apps","entries":[{"kind":"variable","name":"A","value":"a"}]}]'::jsonb
          WHERE repository_id=${repo}`;
        expect((yield* call(http, repo, maintainer)).status).toBe(500);
      }).pipe(Effect.scoped),
    );

    it.effect("rechecks write authority after the initial membership read", () =>
      Effect.gen(function* () {
        const { organizationId, repositoryId, admin, maintainer } = yield* fixture();
        const organizations = yield* Organizations.Organizations;
        const loaded = yield* Deferred.make<void>();
        const proceed = yield* Deferred.make<void>();
        const payload = {
          expectedRevision: 0,
          mutation: saveFile(".env", [secret("TOKEN", "unused-secret")]),
        };
        const saving = yield* updateRepositoryEnvFiles(
          repositoryId,
          request(repositoryId, admin, encode(payload)),
        ).pipe(
          Effect.provideService(RelayClientPrincipal, { userId: admin, token: "test" }),
          Effect.provideService(Organizations.Organizations, {
            ...organizations,
            getMembershipForUser: (input) =>
              organizations.getMembershipForUser(input).pipe(
                Effect.tap(() => Deferred.succeed(loaded, undefined)),
                Effect.tap(() => Deferred.await(proceed)),
              ),
          }),
          Effect.result,
          Effect.forkChild,
        );
        yield* Deferred.await(loaded);
        const sql = (yield* RelayDb).$client;
        yield* sql`UPDATE relay_organization_members SET role='member' WHERE organization_id=${organizationId} AND user_id=${admin}`;
        yield* Deferred.succeed(proceed, undefined);
        expect(yield* Fiber.join(saving)).toMatchObject({
          _tag: "Failure",
          failure: { _tag: "RelayTenancyForbiddenError", reason: "no_repository_access" },
        });
        const http = yield* buildHttp();
        expect((yield* call(http, repositoryId, maintainer)).body).toMatchObject({ revision: 0 });
      }).pipe(Effect.scoped),
    );

    it.effect("denies a read when authority changes before loading the env files", () =>
      Effect.gen(function* () {
        const { organizationId, repositoryId, admin, maintainer } = yield* fixture();
        const organizations = yield* Organizations.Organizations;
        const loaded = yield* Deferred.make<void>();
        const proceed = yield* Deferred.make<void>();
        const reading = yield* getRepositoryEnvFiles(repositoryId).pipe(
          Effect.provideService(RelayClientPrincipal, { userId: admin, token: "test" }),
          Effect.provideService(Organizations.Organizations, {
            ...organizations,
            getMembershipForUser: (input) =>
              organizations.getMembershipForUser(input).pipe(
                Effect.tap(() => Deferred.succeed(loaded, undefined)),
                Effect.tap(() => Deferred.await(proceed)),
              ),
          }),
          Effect.result,
          Effect.forkChild,
        );
        yield* Deferred.await(loaded);
        const sql = (yield* RelayDb).$client;
        yield* sql`UPDATE relay_organization_members SET role='member' WHERE organization_id=${organizationId} AND user_id=${admin}`;
        const http = yield* buildHttp();
        expect(
          (yield* call(http, repositoryId, maintainer, {
            expectedRevision: 0,
            mutation: saveFile(".env", [variable("APP_MODE", "saved after demotion")]),
          })).status,
        ).toBe(200);
        yield* Deferred.succeed(proceed, undefined);
        expect(yield* Fiber.join(reading)).toMatchObject({
          _tag: "Failure",
          failure: { _tag: "RelayTenancyForbiddenError", reason: "no_repository_access" },
        });
      }).pipe(Effect.scoped),
    );

    it.effect("holds current read authority until the env files are loaded", () =>
      Effect.gen(function* () {
        const { organizationId, repositoryId, maintainer } = yield* fixture();
        const readyToRead = yield* Deferred.make<void>();
        const proceed = yield* Deferred.make<void>();
        const reading = yield* getRepositoryEnvFiles(repositoryId).pipe(
          Effect.provideService(RelayClientPrincipal, { userId: maintainer, token: "test" }),
          Effect.provideService(Statement.CurrentTransformer, (statement) =>
            statement.compile()[0].includes("FROM relay_repository_env_files")
              ? Deferred.succeed(readyToRead, undefined).pipe(
                  Effect.andThen(Deferred.await(proceed)),
                  Effect.as(statement),
                )
              : Effect.succeed(statement),
          ),
          Effect.forkChild,
        );
        yield* Deferred.await(readyToRead);
        const sql = (yield* RelayDb).$client;
        for (const probe of [
          sql`SELECT 1 FROM relay_organization_members
            WHERE organization_id=${organizationId} AND user_id=${maintainer} FOR UPDATE NOWAIT`,
          sql`SELECT 1 FROM relay_repository_access
            WHERE organization_id=${organizationId} AND repository_id=${repositoryId}
              AND user_id=${maintainer} FOR UPDATE NOWAIT`,
          sql`SELECT 1 FROM relay_repositories
            WHERE organization_id=${organizationId} AND repository_id=${repositoryId} FOR NO KEY UPDATE NOWAIT`,
        ]) {
          expect(yield* Effect.flip(probe)).toMatchObject({
            _tag: "SqlError",
            reason: { _tag: "LockTimeoutError" },
          });
        }
        yield* Deferred.succeed(proceed, undefined);
        expect(yield* Fiber.join(reading)).toMatchObject({
          repositoryId,
          revision: 0,
          files: [],
        });
        const repositories = yield* Repositories.Repositories;
        expect(yield* repositories.revokeAccess({ repositoryId, userId: maintainer })).toBe(true);
        const http = yield* buildHttp();
        expect((yield* call(http, repositoryId, maintainer)).status).toBe(403);
      }).pipe(Effect.scoped),
    );

    for (const operation of ["add", "remove"] as const) {
      it.effect(
        `rejects an alias ${operation} when the grant is revoked after preliminary authorization`,
        () =>
          Effect.gen(function* () {
            const { organizationId, repositoryId, maintainer } = yield* fixture();
            const repositories = yield* Repositories.Repositories;
            const canonicalKey = `github.com/fork/${repositoryId}`;
            if (operation === "remove")
              yield* repositories.addAlias({ organizationId, repositoryId, canonicalKey });
            const before = yield* repositories.getById({ repositoryId });
            const authorized = yield* Deferred.make<void>();
            const proceed = yield* Deferred.make<void>();
            const http = yield* buildHttp().pipe(
              Effect.provideService(Repositories.Repositories, {
                ...repositories,
                getAccess: (input) =>
                  repositories.getAccess(input).pipe(
                    Effect.tap(() => Deferred.succeed(authorized, undefined)),
                    Effect.tap(() => Deferred.await(proceed)),
                  ),
              }),
            );
            const editing = yield* callAlias(
              http,
              repositoryId,
              maintainer,
              canonicalKey,
              operation,
            ).pipe(Effect.forkChild);
            yield* Deferred.await(authorized);
            try {
              expect(yield* repositories.revokeAccess({ repositoryId, userId: maintainer })).toBe(
                true,
              );
            } finally {
              yield* Deferred.succeed(proceed, undefined);
            }
            expect(yield* Fiber.join(editing)).toMatchObject({
              status: 403,
              body: { reason: "no_repository_access" },
            });
            expect((yield* repositories.getById({ repositoryId }))?.canonicalKeys).toEqual(
              before?.canonicalKeys,
            );
          }).pipe(Effect.scoped),
      );

      it.effect(`holds the maintainer grant through an alias ${operation} write`, () =>
        Effect.gen(function* () {
          const { organizationId, repositoryId, maintainer } = yield* fixture();
          const repositories = yield* Repositories.Repositories;
          const canonicalKey = `github.com/fork/${repositoryId}`;
          if (operation === "remove")
            yield* repositories.addAlias({ organizationId, repositoryId, canonicalKey });
          const http = yield* buildHttp();
          const atWrite = yield* Deferred.make<void>();
          const proceed = yield* Deferred.make<void>();
          const editing = yield* callAlias(
            http,
            repositoryId,
            maintainer,
            canonicalKey,
            operation,
          ).pipe(
            Effect.provideService(Statement.CurrentTransformer, (statement) => {
              const query = statement.compile()[0].trimStart().toLowerCase().replaceAll('"', "");
              const prefix = operation === "add" ? "insert into" : "delete from";
              return query.startsWith(`${prefix} relay_repository_aliases`)
                ? Deferred.succeed(atWrite, undefined).pipe(
                    Effect.andThen(Deferred.await(proceed)),
                    Effect.as(statement),
                  )
                : Effect.succeed(statement);
            }),
            Effect.forkChild,
          );
          yield* Deferred.await(atWrite);
          try {
            const sql = (yield* RelayDb).$client;
            const grant = sql`SELECT 1 FROM relay_repository_access
              WHERE organization_id=${organizationId} AND repository_id=${repositoryId}
                AND user_id=${maintainer} FOR UPDATE NOWAIT`;
            expect(yield* Effect.flip(grant)).toMatchObject({
              _tag: "SqlError",
              reason: { cause: { code: "55P03" } },
            });
          } finally {
            yield* Deferred.succeed(proceed, undefined);
          }
          const canonicalKeys = [`github.com/launchpad/${repositoryId}`];
          if (operation === "add") canonicalKeys.push(canonicalKey);
          expect(yield* Fiber.join(editing)).toMatchObject({
            status: 200,
            body: { canonicalKeys: expect.arrayContaining(canonicalKeys) },
          });
        }).pipe(Effect.scoped),
      );
    }

    it.effect(
      "redacts malformed, oversized and failed secret writes from responses and diagnostics",
      () =>
        Effect.gen(function* () {
          const { repositoryId: repo, maintainer } = yield* fixture();
          const canary = "p02-private-diagnostics-canary";
          const sql = (yield* RelayDb).$client;
          yield* Effect.acquireRelease(
            sql`ALTER TABLE relay_repository_env_files
              ADD CONSTRAINT p02_test_force_storage_failure
              CHECK (NOT files @> '[{"entries":[{"name":"FORCE_STORAGE_FAILURE"}]}]'::jsonb) NOT VALID`,
            () =>
              sql`ALTER TABLE relay_repository_env_files
              DROP CONSTRAINT p02_test_force_storage_failure`.pipe(Effect.orDie),
          );
          const box = yield* SecretBox.RelaySecretBox;
          const failingBox = {
            ...box,
            seal: (plaintext: string) =>
              plaintext.includes("FORCE_STORAGE_FAILURE")
                ? box.seal(plaintext)
                : Effect.fail(
                    new SecretBox.SecretBoxError({ operation: "seal", cause: new Error(canary) }),
                  ),
          };
          const http = yield* buildHttp().pipe(
            Effect.provideService(SecretBox.RelaySecretBox, failingBox),
          );
          const spans: Array<Tracer.NativeSpan> = [];
          const tracer = Tracer.make({
            span: (options) => {
              const span = new Tracer.NativeSpan(options);
              spans.push(span);
              return span;
            },
          });
          const messages: Array<string> = [];
          const logger = Logger.map(Logger.formatJson, (message) => messages.push(message));
          const saveSecret = (name: string, value: unknown, path = ".env") =>
            encode({
              expectedRevision: 0,
              mutation: { kind: "saveFile", path, entries: [{ kind: "secret", name, value }] },
            });
          for (const [body, status] of [
            ['{"value":"' + canary, 422],
            [saveSecret("TOKEN", canary) + " ".repeat(2 * 1024 * 1024), 422],
            [saveSecret("TOKEN", { invalid: canary }), 422],
            [saveSecret("TOKEN", "valid-secret", `${canary}/../.env`), 422],
            // Larger than the repository's whole size budget.
            [saveSecret("TOKEN", canary.repeat(10_000)), 422],
            [saveSecret("TOKEN", canary), 500],
            [saveSecret("FORCE_STORAGE_FAILURE", canary), 500],
          ] as const) {
            const response = yield* traceRelayHttpRequestWith(
              http,
              Layer.succeed(Tracer.Tracer, tracer),
            ).pipe(
              Effect.provideService(
                HttpServerRequest.HttpServerRequest,
                request(repo, maintainer, body),
              ),
              Effect.provide(Logger.layer([logger], { mergeWithExisting: false })),
            );
            expect(response.status).toBe(status);
            expect(
              yield* Effect.promise(() => HttpServerResponse.toWeb(response).text()),
            ).not.toContain(canary);
          }
          expect(spans.map((span) => span.name)).toContain("relay.api.repository_env_files.update");
          expect(
            NodeUtil.inspect(
              spans.map((span) => ({
                name: span.name,
                attributes: Object.fromEntries(span.attributes),
                events: span.events,
              })),
              { depth: null, maxArrayLength: null, maxStringLength: null, customInspect: false },
            ),
          ).not.toContain(canary);
          expect(messages.join("\n")).not.toContain(canary);
          expect((yield* call(http, repo, maintainer)).body).toMatchObject({ revision: 0 });
        }).pipe(Effect.scoped),
    );
  });
});

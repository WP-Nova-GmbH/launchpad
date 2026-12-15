import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as PgClient from "@effect/sql-pg/PgClient";
import * as PgDrizzle from "drizzle-orm/effect-postgres";
import { migrate } from "drizzle-orm/effect-postgres/migrator";
import * as Crypto from "effect/Crypto";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Redacted from "effect/Redacted";
import { RelaySecretBox, SecretBoxError } from "../auth/SecretBox.ts";
import { makeClaudeVmGateways, type ClaudeVmGateways } from "./ClaudeVmGateways.ts";

export const databaseUrl = process.env.WORKFLOW_SOURCES_TEST_DATABASE_URL;
export const organizationId = "claude-vm-test";
export const admin = { organizationId, userId: "claude-admin" };
export const member = { organizationId, userId: "claude-member" };
const past = "2026-01-01T00:00:00.000Z";

export const testSecrets = RelaySecretBox.of({
  seal: (plaintext) => Effect.succeed(`test-sealed:${plaintext}`),
  open: (sealed) =>
    sealed.startsWith("test-sealed:")
      ? Effect.succeed(sealed.slice("test-sealed:".length))
      : Effect.fail(new SecretBoxError({ operation: "open", cause: "Invalid test payload" })),
});

export const sealedToken = (token: string) => ({
  sealed: `test-sealed:${token}`,
  hint: token.slice(-4),
});

const makeRequest =
  (url: string) =>
  <A, E, R>(use: (store: ClaudeVmGateways, sql: PgClient.PgClient) => Effect.Effect<A, E, R>) =>
    Effect.gen(function* () {
      const sql = yield* PgClient.PgClient;
      return yield* use(makeClaudeVmGateways(sql, testSecrets), sql);
    }).pipe(
      Effect.provide([
        PgClient.layer({ url: Redacted.make(url), maxConnections: 1 }),
        NodeCrypto.layer,
      ]),
      Effect.scoped,
    );

export type GatewayRequest = ReturnType<typeof makeRequest>;

export const withDatabase = <A, E, R>(use: (request: GatewayRequest) => Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    const server = yield* PgClient.PgClient;
    const name =
      "claude_vm_gateway_" + (yield* (yield* Crypto.Crypto).randomUUIDv4).replaceAll("-", "");
    const target = new URL(databaseUrl!);
    target.pathname = "/" + name;
    return yield* Effect.acquireUseRelease(
      server.unsafe(`CREATE DATABASE "${name}"`),
      () =>
        Effect.gen(function* () {
          const request = makeRequest(target.toString());
          yield* request((_store, sql) =>
            Effect.gen(function* () {
              yield* migrate(yield* PgDrizzle.makeWithDefaults(), {
                migrationsFolder: new URL("../../migrations/postgres/", import.meta.url).pathname,
                migrationsTable: "relay_migrations",
              });
              yield* sql`INSERT INTO relay_organizations(organization_id,name,created_at,updated_at)
                VALUES(${organizationId},'Test',${past},${past})`;
              yield* sql`INSERT INTO relay_organization_members(organization_id,user_id,role,created_at,updated_at)
                VALUES(${organizationId},${admin.userId},'admin',${past},${past}),
                  (${organizationId},${member.userId},'member',${past},${past})`;
            }),
          );
          return yield* use(request).pipe(Effect.forkChild, Effect.flatMap(Fiber.join));
        }),
      () => server.unsafe(`DROP DATABASE "${name}"`).pipe(Effect.orDie),
    );
  }).pipe(
    Effect.provide([
      PgClient.layer({ url: Redacted.make(databaseUrl ?? ""), maxConnections: 1 }),
      NodeCrypto.layer,
      NodeServices.layer,
    ]),
    Effect.scoped,
  );

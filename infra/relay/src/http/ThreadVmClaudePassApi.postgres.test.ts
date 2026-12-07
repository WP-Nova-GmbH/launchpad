import * as NodeCrypto from "node:crypto";

import type { PgClient } from "@effect/sql-pg/PgClient";
import { describe, expect, it } from "@effect/vitest";
import { EnvironmentId } from "@t3tools/contracts";
import * as PgDrizzle from "drizzle-orm/effect-postgres";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";

import * as RelayConfiguration from "../Config.ts";
import { verifyClaudeVmPass } from "../auth/ClaudeVmPass.ts";
import { RelayDb } from "../db.ts";
import {
  databaseUrl,
  organizationId,
  userId,
  withDatabase,
} from "../tenancy/CodexVmConnections.test-fixture.ts";
import { makeThreadVmClaudePassBindings } from "../threads/ThreadVmClaudePassBinding.ts";
import { mintThreadVmClaudePass } from "./ThreadVmClaudePassApi.ts";
import {
  allocationId,
  credentialId,
  environmentId,
  owner,
  principal,
  provideVmGuest,
  readyVmGuest,
  repositoryId,
  seedVmGuest,
  threadId,
} from "./ThreadVmGuest.test-fixture.ts";

const relayKeys = NodeCrypto.generateKeyPairSync("ed25519", {
  privateKeyEncoding: { format: "pem", type: "pkcs8" },
  publicKeyEncoding: { format: "pem", type: "spki" },
});
const configuration = RelayConfiguration.layer(
  RelayConfiguration.RelayConfiguration.of({
    relayIssuer: "https://relay.example.test/",
    apns: null,
    apnsDeliveryJobSigningSecret: Redacted.make("job-secret"),
    clerkSecretKey: Redacted.make("clerk-secret"),
    clerkPublishableKey: "pk_test_test",
    clerkJwtAudience: "t3-code-relay",
    cloudMintPrivateKey: Redacted.make(relayKeys.privateKey),
    cloudMintPublicKey: relayKeys.publicKey,
    github: undefined,
    managedEndpointBaseDomain: undefined,
    managedEndpointNamespace: undefined,
  }),
);

const guest = (db: RelayDb["Service"]) => {
  const run = (input = owner, environment = principal) =>
    provideVmGuest(db)(mintThreadVmClaudePass(input), userId, environment).pipe(
      Effect.provide(configuration),
    );
  return {
    sql: db.$client,
    mint: (input?: typeof owner) => run(input).pipe(Effect.map(({ pass }) => pass)),
    refused: (input?: typeof owner, environment?: typeof principal) =>
      run(input, environment).pipe(
        Effect.flip,
        Effect.map((error) => expect(error).toMatchObject({ reason: "thread_not_found" })),
      ),
  };
};

const withReadyGuest = <A, E, R>(use: (vm: ReturnType<typeof guest>) => Effect.Effect<A, E, R>) =>
  withDatabase((request) =>
    request(() =>
      Effect.gen(function* () {
        const db = yield* PgDrizzle.makeWithDefaults();
        yield* seedVmGuest(db.$client);
        yield* readyVmGuest(db.$client);
        return yield* use(guest(db));
      }),
    ),
  );

const isCurrent = (sql: PgClient, pass: string) =>
  Effect.gen(function* () {
    const claims = yield* verifyClaudeVmPass(pass);
    return yield* makeThreadVmClaudePassBindings(sql).isCurrent(claims);
  }).pipe(Effect.provide(configuration));

describe.skipIf(!databaseUrl)("Claude VM pass (PostgreSQL)", () => {
  it.effect("mints a current pass for a ready private thread with no gateway connected", () =>
    withReadyGuest(({ sql, mint }) =>
      Effect.gen(function* () {
        expect(yield* sql`SELECT 1 FROM relay_claude_vm_gateways`).toEqual([]);
        const pass = yield* mint();
        expect(yield* verifyClaudeVmPass(pass).pipe(Effect.provide(configuration))).toEqual({
          organizationId,
          environmentId,
          credentialId,
          scope: { allocationId, threadId, repositoryId, generation: 2 },
        });
        expect(yield* isCurrent(sql, pass)).toBe(true);
      }),
    ),
  );

  it.effect("refuses a pass once the owner loses access to the private thread", () =>
    withReadyGuest(({ sql, mint, refused }) =>
      Effect.gen(function* () {
        yield* sql`UPDATE relay_organization_members SET role='member' WHERE user_id=${userId}`;
        yield* refused();
        yield* sql`INSERT INTO relay_repository_access(repository_id,organization_id,user_id,role,created_at,updated_at)
          VALUES(${repositoryId},${organizationId},${userId},'developer','now','now')`;
        yield* mint();
        yield* sql`DELETE FROM relay_organization_members WHERE user_id=${userId}`;
        yield* refused();
      }),
    ),
  );

  it.effect("refuses a pass for a repository-audience workflow thread", () =>
    withReadyGuest(({ sql, refused }) =>
      Effect.gen(function* () {
        yield* sql`ALTER TABLE relay_thread_placements DROP CONSTRAINT relay_thread_placements_workflow_job_tenant_fk`;
        yield* sql`UPDATE relay_thread_placements SET audience='repository',owner_user_id=NULL,workflow_job_id='job' WHERE thread_id=${threadId}`;
        yield* refused();
      }),
    ),
  );

  it.effect("refuses a pass for a VM that is not the thread's current running guest", () =>
    withReadyGuest(({ sql, refused }) =>
      Effect.gen(function* () {
        yield* refused({ ...owner, generation: 3 });
        yield* refused(owner, {
          ...principal,
          environmentId: EnvironmentId.make("another-environment"),
        });
        yield* sql`UPDATE relay_thread_placements SET generation=3 WHERE thread_id=${threadId}`;
        yield* refused();
        yield* sql`UPDATE relay_thread_placements SET generation=2 WHERE thread_id=${threadId}`;
        yield* sql`UPDATE relay_thread_vm_bindings SET revoked_at=clock_timestamp() WHERE allocation_id=${allocationId}`;
        yield* refused();
        yield* sql`UPDATE relay_thread_vm_bindings SET revoked_at=NULL WHERE allocation_id=${allocationId}`;
        yield* sql`UPDATE relay_environment_credentials SET revoked_at=clock_timestamp() WHERE credential_id=${credentialId}`;
        yield* refused();
        yield* sql`UPDATE relay_environment_credentials SET revoked_at=NULL WHERE credential_id=${credentialId}`;
        yield* sql`UPDATE relay_thread_vm_allocations SET state='paused' WHERE allocation_id=${allocationId}`;
        yield* refused();
      }),
    ),
  );

  it.effect("stops treating a minted pass as current once its VM binding ends", () =>
    withReadyGuest(({ sql, mint }) =>
      Effect.gen(function* () {
        const pass = yield* mint();
        yield* sql`UPDATE relay_thread_vm_bindings SET revoked_at=clock_timestamp() WHERE allocation_id=${allocationId}`;
        expect(yield* isCurrent(sql, pass)).toBe(false);
        yield* sql`UPDATE relay_thread_vm_bindings SET revoked_at=NULL WHERE allocation_id=${allocationId}`;
        expect(yield* isCurrent(sql, pass)).toBe(true);
        yield* sql`UPDATE relay_environment_credentials SET revoked_at=clock_timestamp() WHERE credential_id=${credentialId}`;
        expect(yield* isCurrent(sql, pass)).toBe(false);
        yield* sql`UPDATE relay_environment_credentials SET revoked_at=NULL WHERE credential_id=${credentialId}`;
        expect(yield* isCurrent(sql, pass)).toBe(true);
        yield* sql`UPDATE relay_thread_vm_allocations SET state='deleted',deleted_at='2026-12-07T12:00:00.000Z' WHERE allocation_id=${allocationId}`;
        expect(yield* isCurrent(sql, pass)).toBe(false);
      }),
    ),
  );
});

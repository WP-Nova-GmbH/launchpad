import * as NodeCrypto from "node:crypto";

import type { PgClient } from "@effect/sql-pg/PgClient";
import { describe, expect, it } from "@effect/vitest";
import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import * as PgDrizzle from "drizzle-orm/effect-postgres";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import { HttpRouter } from "effect/unstable/http";

import * as RelayConfiguration from "../Config.ts";
import { verifyClaudeVmPass } from "../auth/ClaudeVmPass.ts";
import { RelaySecretBox } from "../auth/SecretBox.ts";
import { RelayDb } from "../db.ts";
import {
  databaseUrl,
  organizationId,
  userId,
  withDatabase,
} from "../tenancy/CodexVmConnections.test-fixture.ts";
import { ClaudeGatewayHttp } from "../tenancy/ClaudeGatewayHttp.ts";
import { makeThreadVmClaudePassBindings } from "../threads/ThreadVmClaudePassBinding.ts";
import { CLAUDE_VM_INFERENCE_PREFIX } from "./ClaudeVmGatewayAnswers.ts";
import { claudeVmGatewayProxyRoute } from "./ClaudeVmGatewayProxy.ts";
import { mintThreadVmClaudePass } from "./ThreadVmClaudePassApi.ts";
import {
  allocationId,
  credentialId,
  environmentId,
  operationId,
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
    db,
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

const gatewayAnswer = (db: RelayDb["Service"], pass: string) =>
  Effect.gen(function* () {
    const { handler, dispose } = HttpRouter.toWebHandler(
      claudeVmGatewayProxyRoute.pipe(
        HttpRouter.provideRequest(
          Layer.mergeAll(
            Layer.succeed(RelayDb, db),
            Layer.succeed(RelaySecretBox, { seal: Effect.succeed, open: Effect.succeed }),
            Layer.mock(ClaudeGatewayHttp)({}),
            configuration,
          ),
        ),
      ),
      { disableLogger: true },
    );
    yield* Effect.addFinalizer(() => Effect.promise(dispose));
    const response = yield* Effect.promise(() =>
      handler(
        new Request(`https://relay.example.test${CLAUDE_VM_INFERENCE_PREFIX}/v1/messages`, {
          method: "POST",
          headers: { "x-api-key": pass, "content-type": "application/json" },
          body: "{}",
        }),
      ),
    );
    const answer = yield* Effect.promise(
      () => response.json() as Promise<{ error: { message: string } }>,
    );
    return answer.error.message;
  }).pipe(Effect.scoped);

const workflowJobId = "claude-job";
const workflowThreadId = ThreadId.make("workflow:claude-job");
const workflowAllocationId = "workflow-allocation";
const workflowGuest = { threadId: workflowThreadId, environmentId, generation: 2 };
const workflowPrincipal = {
  ...principal,
  threadVm: {
    ...principal.threadVm,
    allocationId: workflowAllocationId,
    threadId: workflowThreadId,
  },
};

const seedWorkflowGuest = Effect.fnUntraced(function* (sql: PgClient, claude: boolean) {
  const record = {
    jobId: workflowJobId,
    repositoryId,
    workflowId: "workflow",
    status: "running",
    instruction: "Implement",
    workflow: null,
    origin: { kind: "manual", userId },
    requiredProtocol: 10,
    runtime: { kind: "vm", threadId: workflowThreadId },
    detail: null,
    progress: null,
    vmAdmission: { codexConnectionId: "codex", ...(claude ? { claude: true } : {}) },
    createdAt: "2026",
    updatedAt: "2026",
  };
  yield* sql`INSERT INTO relay_repositories(repository_id,organization_id,name,created_at,updated_at)
    VALUES(${repositoryId},${organizationId},'Test','now','now')`;
  yield* sql`INSERT INTO relay_workflow_jobs
      (job_id,repository_id,organization_id,submitter_user_id,status,record,revision,created_at,checked_at)
    VALUES (${workflowJobId},${repositoryId},${organizationId},${userId},'running',${sql.json(record)},0,'2026','2026')`;
  yield* sql`INSERT INTO relay_thread_placements(thread_id,organization_id,repository_id,audience,owner_user_id,
      workflow_job_id,environment_id,project_id,generation,operation_id)
    VALUES(${workflowThreadId},${organizationId},${repositoryId},'repository',NULL,${workflowJobId},
      ${environmentId},${`vm:${workflowThreadId}`},2,NULL)`;
  yield* sql`INSERT INTO relay_thread_vm_allocations(allocation_id,thread_id,organization_id,resource_kind,
      template_id,state,compute_ref,runtime_protocol)
    VALUES(${workflowAllocationId},${workflowThreadId},${organizationId},'organization_workflow',
      'template:build','running','sandbox','native-v1')`;
  yield* sql`INSERT INTO relay_thread_vm_provisions(allocation_id,operation_id,generation,phase,workflow_snapshot)
    VALUES(${workflowAllocationId},${operationId},2,'created',${sql.json({ templateBuildId: "build" })})`;
  yield* sql`INSERT INTO relay_environment_credentials(credential_id,environment_id,environment_public_key,credential_hash,created_at,updated_at)
    VALUES(${credentialId},${environmentId},'vm-public-key',${credentialId},'now','now')`;
  yield* sql`INSERT INTO relay_thread_vm_bindings(environment_id,allocation_id,thread_id,repository_id,generation,environment_public_key,credential_id)
    VALUES(${environmentId},${workflowAllocationId},${workflowThreadId},${repositoryId},2,'vm-public-key',${credentialId})`;
  yield* sql`INSERT INTO relay_thread_vm_enrollments(allocation_id,operation_id,seed_hash,expires_at,environment_id,environment_public_key,sealed_response,credential_id,installed_at)
    VALUES(${workflowAllocationId},${operationId},'seed',clock_timestamp(),${environmentId},'vm-public-key','sealed',${credentialId},clock_timestamp())`;
});

const mintWorkflowPass = (db: RelayDb["Service"]) =>
  provideVmGuest(db)(mintThreadVmClaudePass(workflowGuest), userId, workflowPrincipal).pipe(
    Effect.provide(configuration),
    Effect.map(({ pass }) => pass),
  );

const withWorkflowGuest = <A, E, R>(
  claude: boolean,
  use: (sql: PgClient, mint: ReturnType<typeof mintWorkflowPass>) => Effect.Effect<A, E, R>,
) =>
  withDatabase((request) =>
    request(() =>
      Effect.gen(function* () {
        const db = yield* PgDrizzle.makeWithDefaults();
        yield* seedWorkflowGuest(db.$client, claude);
        return yield* use(db.$client, mintWorkflowPass(db));
      }),
    ),
  );

describe.skipIf(!databaseUrl)("Claude VM pass (PostgreSQL)", () => {
  it.effect("mints a job-scoped pass for a Claude workflow VM until the job is cancelled", () =>
    withWorkflowGuest(true, (sql, mintJob) =>
      Effect.gen(function* () {
        const pass = yield* mintJob;
        expect(yield* verifyClaudeVmPass(pass).pipe(Effect.provide(configuration))).toEqual({
          organizationId,
          environmentId,
          credentialId,
          scope: workflowPrincipal.threadVm,
          jobId: workflowJobId,
        });
        expect(yield* isCurrent(sql, pass)).toBe(true);
        yield* sql`UPDATE relay_workflow_jobs SET status='cancelled',
          record=jsonb_set(record,'{status}','"cancelled"') WHERE job_id=${workflowJobId}`;
        expect(yield* isCurrent(sql, pass)).toBe(false);
        expect(yield* Effect.flip(mintJob)).toMatchObject({ reason: "thread_not_found" });
      }),
    ),
  );

  it.effect("refuses a Claude pass for a workflow VM whose job runs Codex", () =>
    withWorkflowGuest(false, (_sql, mintJob) =>
      Effect.gen(function* () {
        expect(yield* Effect.flip(mintJob)).toMatchObject({ reason: "thread_not_found" });
      }),
    ),
  );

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

  it.live("stops forwarding a private thread's pass once its owner loses access", () =>
    withReadyGuest(({ db, sql, mint }) =>
      Effect.gen(function* () {
        const pass = yield* mint();
        const forwarded = "Claude for VMs is disconnected";
        const refused = "This VM can no longer use Claude for VMs.";
        expect(yield* gatewayAnswer(db, pass)).toContain(forwarded);
        yield* sql`UPDATE relay_organization_members SET role='member' WHERE user_id=${userId}`;
        expect(yield* gatewayAnswer(db, pass)).toBe(refused);
        yield* sql`INSERT INTO relay_repository_access(repository_id,organization_id,user_id,role,created_at,updated_at)
          VALUES(${repositoryId},${organizationId},${userId},'developer','now','now')`;
        expect(yield* gatewayAnswer(db, pass)).toContain(forwarded);
        yield* sql`DELETE FROM relay_organization_members WHERE user_id=${userId}`;
        expect(yield* gatewayAnswer(db, pass)).toBe(refused);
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

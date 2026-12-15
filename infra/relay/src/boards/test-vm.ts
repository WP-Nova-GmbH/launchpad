import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import * as PgClient from "@effect/sql-pg/PgClient";
import * as PgDrizzle from "drizzle-orm/effect-postgres";
import * as Crypto from "effect/Crypto";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as SecretBox from "../auth/SecretBox.ts";
import { RelayDb, RelayTransactions } from "../db.ts";
import { EnvironmentConnector } from "../environments/EnvironmentConnector.ts";
import { workflowVmPreparationLayer } from "../jobs/WorkflowVmPreparation.ts";
import { layer as workflows } from "../jobs/Workflows.ts";
import { Machines } from "../machines/Machines.ts";
import { OrganizationProjectCatalog } from "../projects/OrganizationProjectCatalog.ts";
import { layer as organizations } from "../tenancy/Organizations.ts";
import { layer as repositories } from "../tenancy/Repositories.ts";
import { makeThreadPlacementStore } from "../threads/ThreadPlacementStore.ts";
import { makeThreadVmCapacityStore } from "../threads/ThreadVmCapacityStore.ts";
import { ThreadVmRuntimeConfiguration } from "../threads/ThreadVmRuntimeConfiguration.ts";
import {
  configLayer,
  databaseUrl,
  createConnection,
  directory,
} from "../workflowSources/test-fixture.ts";
import type { ThreadVmRuntimeSettings } from "../threads/ThreadVmRuntime.ts";
import { layer as automaticStarts } from "../workflowEvents/AutomaticVmStart.ts";
import { issue } from "./test-board.ts";
import { linearApi } from "./test-intake.ts";
import { githubApp, vmPrerequisites, vmSettings } from "./test-stage.ts";

export type DispatchJob = EnvironmentConnector["Service"]["dispatchJob"];

const migrationRoot = new URL("../../migrations/postgres/", import.meta.url).pathname;

const migrate = Effect.gen(function* () {
  const sql = (yield* RelayDb).$client;
  const fs = yield* FileSystem.FileSystem;
  for (const name of (yield* fs.readDirectory(migrationRoot)).toSorted()) {
    const source = yield* fs.readFileString(`${migrationRoot}${name}/migration.sql`);
    for (const statement of source.split("--> statement-breakpoint"))
      if (statement.trim()) yield* sql.unsafe(statement);
  }
  yield* sql`INSERT INTO relay_organizations(organization_id,name,created_at,updated_at)
    VALUES ('org','Organization','2026','2026')`;
  yield* sql`INSERT INTO relay_repositories(repository_id,organization_id,name,created_at,updated_at)
    VALUES ('repo','org','Repository','2026','2026')`;
  yield* vmPrerequisites;
  yield* createConnection();
  yield* sql`INSERT INTO relay_workflow_repository_grants
    (grant_id,connection_id,organization_id,repository_id,generation,created_at)
    VALUES ('grant','connection','org','repo',1,'2026')`;
  yield* sql`ALTER TABLE relay_boards ALTER COLUMN intake SET DEFAULT
    '{"enabled":true,"grantId":"grant","workspaceId":"workspace","teamId":"team","stateId":"todo",
      "labelIds":[],"inProgressStateId":null,"effectiveAfter":"2026","backfill":null}'::jsonb`;
});

export const issueReply = (id: string, description = "Current requirements") =>
  Response.json({
    data: {
      organization: { id: "workspace" },
      issue: {
        ...issue(id),
        id,
        description,
        updatedAt: "2026-01-01T00:00:00.000Z",
        team: { id: "team", name: "Team" },
        state: { id: "todo", name: "Todo" },
        labels: { nodes: [], pageInfo: { hasNextPage: false } },
      },
    },
  });

const services = (
  url: string,
  dispatchJob: DispatchJob,
  settings: ThreadVmRuntimeSettings,
  github: typeof githubApp,
) => {
  const database = Layer.effect(RelayDb, PgDrizzle.makeWithDefaults()).pipe(
    Layer.provideMerge(PgClient.layer({ url: Redacted.make(url) })),
  );
  const base = Layer.mergeAll(
    database,
    NodeCrypto.layer,
    NodeFileSystem.layer,
    configLayer,
    directory,
    linearApi(({ variables }) => issueReply(String(variables.id))).layer,
    SecretBox.layer.pipe(Layer.provide(configLayer)),
  );
  return Layer.merge(workflowVmPreparationLayer, automaticStarts).pipe(
    Layer.provideMerge(
      Layer.mergeAll(
        workflows,
        github,
        Layer.succeed(ThreadVmRuntimeConfiguration, { settings }),
        Layer.mock(EnvironmentConnector)({ dispatchJob }),
        Layer.mock(Machines)({}),
        Layer.mock(OrganizationProjectCatalog)({}),
        organizations,
        repositories,
      ),
    ),
    Layer.provideMerge(base),
  );
};

export const withVmChain = <A, E, R>(
  program: Effect.Effect<A, E, R>,
  dispatchJob: DispatchJob,
  settings: ThreadVmRuntimeSettings = vmSettings,
  github = githubApp,
) =>
  Effect.gen(function* () {
    const admin = yield* PgClient.PgClient;
    const id = yield* Crypto.Crypto.pipe(Effect.flatMap((crypto) => crypto.randomUUIDv4));
    const name = "board_vm_" + id.replaceAll("-", "");
    const url = new URL(databaseUrl!);
    url.pathname = "/" + name;
    return yield* Effect.acquireUseRelease(
      admin.unsafe(`CREATE DATABASE "${name}"`),
      () =>
        migrate.pipe(
          Effect.andThen(program),
          Effect.provide(
            RelayTransactions.layer.pipe(
              Layer.provideMerge(services(url.toString(), dispatchJob, settings, github)),
            ),
          ),
          Effect.scoped,
        ),
      () => admin.unsafe(`DROP DATABASE "${name}"`).pipe(Effect.orDie),
    );
  }).pipe(
    Effect.provide([PgClient.layer({ url: Redacted.make(databaseUrl ?? "") }), NodeCrypto.layer]),
    Effect.scoped,
  );

export const vmThread = (jobId: string) => `workflow:${jobId}`;

export const jobThread = Effect.fnUntraced(function* (jobId: string) {
  const sql = (yield* RelayDb).$client;
  const [row] = yield* sql<{ threadId: string | null }>`
    SELECT record#>>'{runtime,threadId}' AS "threadId" FROM relay_workflow_jobs WHERE job_id=${jobId}`;
  return row?.threadId ?? vmThread(jobId);
});

export const enrollCardVm = Effect.fnUntraced(function* ({
  threadId,
  allocationId,
  operationId,
  generation,
}: {
  readonly threadId: string;
  readonly allocationId: string;
  readonly operationId: string;
  readonly generation: number;
}) {
  const sql = (yield* RelayDb).$client;
  const environmentId = `environment-${allocationId}`;
  const credentialId = `credential-${allocationId}`;
  yield* sql`INSERT INTO relay_environment_credentials
      (credential_id,environment_id,environment_public_key,credential_hash,created_at,updated_at)
    VALUES (${credentialId},${environmentId},'workflow-key',${credentialId},'2026','2026')`;
  yield* sql`INSERT INTO relay_thread_vm_bindings
      (environment_id,allocation_id,thread_id,repository_id,generation,environment_public_key,credential_id)
    VALUES (${environmentId},${allocationId},${threadId},'repo',${generation},'workflow-key',${credentialId})`;
  yield* sql`INSERT INTO relay_thread_vm_enrollments
      (allocation_id,operation_id,seed_hash,environment_id,environment_public_key,credential_id,
       sealed_response,expires_at,installed_at)
    VALUES (${allocationId},${operationId},${credentialId},${environmentId},'workflow-key',${credentialId},
      'response',clock_timestamp()+interval '1 hour',clock_timestamp())`;
  return environmentId;
});

export const bringUpVm = Effect.fnUntraced(function* (jobId: string) {
  const sql = (yield* RelayDb).$client;
  const threadId = yield* jobThread(jobId);
  const sandboxId = `sandbox-${jobId}`;
  const capacity = makeThreadVmCapacityStore(sql);
  yield* capacity.beginExecution(jobId);
  yield* capacity.recordCreated(jobId, sandboxId);
  yield* sql`UPDATE relay_thread_vm_allocations SET state='running',compute_ref=${sandboxId}
    WHERE allocation_id=${jobId}`;
  yield* sql`UPDATE relay_thread_vm_provisions SET phase='created' WHERE allocation_id=${jobId}`;
  const environmentId = yield* enrollCardVm({
    threadId,
    allocationId: jobId,
    operationId: jobId,
    generation: 1,
  });
  yield* makeThreadPlacementStore(sql).assignWorkflow({
    threadId,
    workflowJobId: jobId,
    allocationId: jobId,
    operationId: jobId,
    environmentId,
  });
  yield* sql`UPDATE relay_thread_vm_setups
    SET phase='ready',environment_id=${environmentId},receipt_sha256=${"b".repeat(64)}
    WHERE allocation_id=${jobId}`;
  yield* sql`INSERT INTO relay_thread_vm_codex_auth
      (allocation_id,environment_id,generation,thread_id,organization_id,mode,connection_id,
       acknowledged_connection_id)
    VALUES (${jobId},${environmentId},1,${threadId},'org','organization','codex','codex')`;
  yield* sql`UPDATE relay_thread_placements SET operation_id=NULL WHERE thread_id=${threadId}`;
});

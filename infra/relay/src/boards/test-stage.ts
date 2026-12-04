import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import { RelayDb } from "../db.ts";
import { EnvironmentConnector } from "../environments/EnvironmentConnector.ts";
import { layer as workflows } from "../jobs/Workflows.ts";
import { Machines } from "../machines/Machines.ts";
import { OrganizationProjectCatalog } from "../projects/OrganizationProjectCatalog.ts";
import { GithubApp } from "../tenancy/GithubApp.ts";
import { Organizations } from "../tenancy/Organizations.ts";
import { Repositories } from "../tenancy/Repositories.ts";
import type { ThreadVmRuntimeSettings } from "../threads/ThreadVmRuntime.ts";
import { ThreadVmRuntimeConfiguration } from "../threads/ThreadVmRuntimeConfiguration.ts";
import { withDatabase } from "./test-fixture.ts";

export const vmSettings: ThreadVmRuntimeSettings = {
  compute: {
    apiUrl: "https://compute.test",
    sandboxUrl: "https://sandbox.test",
    apiKey: Redacted.make("fixture"),
    templateId: "runner:fixture",
    hostAddresses: ["192.0.2.10"],
    timeoutMs: 600_000,
  },
  templateBuildId: "fixture",
  workflowExecutionEnabled: true,
  workflowModelCatalog: {
    defaultModel: "gpt-6.1-sol",
    models: [{ slug: "gpt-6.1-sol", name: "Sol", isCustom: false, capabilities: null }],
  },
  hostId: "host",
  maxRunningVms: 1,
  publicRelayUrl: "https://relay.test",
  autoPauseEnabled: false,
  autoBackupEnabled: false,
  autoDeleteEnabled: false,
  replacementEnabled: false,
  restoreEnabled: false,
  resetEnabled: false,
};

export const vmPrerequisites = Effect.gen(function* () {
  const sql = (yield* RelayDb).$client;
  yield* sql`INSERT INTO relay_github_installations
    VALUES ('org','42','example','Organization','owner','2026','2026')`;
  yield* sql`INSERT INTO relay_repository_aliases(canonical_key,repository_id,organization_id,created_at)
    VALUES ('github.com/example/repository','repo','org','2026')`;
  yield* sql`INSERT INTO relay_codex_vm_connections
      (organization_id,connection_id,issuer,subject,client_id,status,payload_sealed,expires_at,updated_at)
    VALUES ('org','codex','issuer','subject','client','connected','sealed','2099-01-01','2026')`;
});

const vmTables = Effect.gen(function* () {
  const sql = (yield* RelayDb).$client;
  const fs = yield* FileSystem.FileSystem;
  for (const name of ["20260819121924_amused_blue_blade", "20261028130056_codex_vm_connections"]) {
    const path = new URL(`../../migrations/postgres/${name}/migration.sql`, import.meta.url)
      .pathname;
    for (const statement of (yield* fs.readFileString(path)).split("--> statement-breakpoint"))
      if (statement.trim()) yield* sql.unsafe(statement);
  }
  yield* sql`CREATE TABLE relay_thread_vm_policies (
    organization_id text PRIMARY KEY,
    workflow_policy_revision integer NOT NULL DEFAULT 1,
    max_running_workflow_vms integer NOT NULL DEFAULT 10
  )`;
  yield* vmPrerequisites;
});

export const githubApp = Layer.mock(GithubApp)({
  resolveRepositoryBranch: () => Effect.succeed({ branch: "main", commitSha: "a".repeat(40) }),
  mintRepositoryToken: () => Effect.succeed({ token: "fixture", expiresAt: "2099-01-01" }),
});

const unusedDispatcherServices = Layer.mergeAll(
  Layer.mock(EnvironmentConnector)({}),
  Layer.mock(Machines)({}),
  Layer.mock(OrganizationProjectCatalog)({}),
  Layer.mock(Organizations)({}),
  Layer.mock(Repositories)({}),
);

export const withStages = <A, E, R>(
  program: Effect.Effect<A, E, R>,
  settings: ThreadVmRuntimeSettings | null = vmSettings,
) =>
  withDatabase(
    vmTables.pipe(
      Effect.andThen(program),
      Effect.provide([workflows, githubApp, unusedDispatcherServices]),
      Effect.provideService(ThreadVmRuntimeConfiguration, { settings: settings ?? undefined }),
    ),
  );

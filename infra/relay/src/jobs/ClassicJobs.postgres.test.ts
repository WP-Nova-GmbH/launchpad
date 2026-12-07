import { describe, expect, it } from "@effect/vitest";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts";
import { RelayClientPrincipal } from "@t3tools/contracts/relay";
import type { RepositoryWorkflow, RepositoryWorkflowJob } from "@t3tools/contracts/workflows";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Statement from "effect/unstable/sql/Statement";
import { RelayDb } from "../db.ts";
import { EnvironmentConnector } from "../environments/EnvironmentConnector.ts";
import { respondToWorkflowJob } from "../http/WorkflowsApi.ts";
import { layer as organizations } from "../tenancy/Organizations.ts";
import { layer as repositories } from "../tenancy/Repositories.ts";
import { ThreadVmRuntimeConfiguration } from "../threads/ThreadVmRuntime.ts";
import { seed } from "../workflowEvents/test-fixture.ts";
import { databaseUrl, withDatabase } from "../workflowSources/test-fixture.ts";
import { refreshWorkflowJob } from "./WorkflowDispatcher.ts";
import { Workflows, layer as workflows } from "./Workflows.ts";

const machineWorkflowsRemoved =
  "Machine workflows were removed. Run this work from the repository's board.";
const createdAt = "2026-11-30T12:00:00.000Z";
const machine = {
  kind: "machine",
  environmentId: EnvironmentId.make("environment"),
  projectId: ProjectId.make("project"),
} as const;
const steps: RepositoryWorkflow["definition"]["steps"] = [
  {
    kind: "agent",
    id: "agent",
    title: "Agent",
    instruction: "Implement the issue.",
    modelSelection: null,
  },
];
const classicWorkflow = (
  workflowId: string,
  target: RepositoryWorkflow["definition"]["target"],
): RepositoryWorkflow => ({
  workflowId,
  organizationId: "org",
  repositoryId: "repo",
  revision: 2,
  definition: { name: "Implement", target, steps },
  archived: true,
  createdAt,
  updatedAt: createdAt,
});
const withPrincipal = (userId: string) =>
  Effect.provideService(RelayClientPrincipal, { userId, token: "fixture" });

const setup = Effect.gen(function* () {
  const sql = (yield* RelayDb).$client;
  const fs = yield* FileSystem.FileSystem;
  for (const name of [
    "20260819121924_amused_blue_blade",
    "20261028130056_codex_vm_connections",
    "20261103125456_workflow_run_configuration",
    "20261203081821_repository_env_files",
  ]) {
    const path = new URL(`../../migrations/postgres/${name}/migration.sql`, import.meta.url)
      .pathname;
    const migration = yield* fs.readFileString(path);
    for (const statement of migration.split("--> statement-breakpoint")) {
      if (statement.trim()) yield* sql.unsafe(statement);
    }
  }
  yield* seed;
  yield* sql`CREATE TABLE relay_thread_vm_policies (
    organization_id text PRIMARY KEY,
    workflow_policy_revision integer NOT NULL DEFAULT 1,
    max_running_workflow_vms integer NOT NULL DEFAULT 10
  )`;
  yield* sql`ALTER TABLE relay_thread_placements ADD COLUMN environment_id text`;
  yield* sql`CREATE TABLE relay_thread_vm_allocations (
    allocation_id text PRIMARY KEY, thread_id text, resource_kind text,
    state text, compute_ref text, deleted_at text
  )`;
  yield* sql`CREATE TABLE relay_thread_vm_provisions (allocation_id text PRIMARY KEY)`;
  yield* sql`CREATE TABLE relay_thread_vm_capacity (
    operation_id text PRIMARY KEY, allocation_id text, state text
  )`;
  yield* sql`
    INSERT INTO relay_codex_vm_connections
      (organization_id,connection_id,issuer,subject,client_id,status,payload_sealed,expires_at,updated_at)
    VALUES ('org','codex','issuer','subject','client','connected','sealed','2099-01-01','2026')
  `;
  for (const workflow of [
    classicWorkflow("vm", { kind: "vm", baseBranch: null }),
    classicWorkflow("machine", machine),
  ])
    yield* sql`INSERT INTO relay_repository_workflows (workflow_id, repository_id, revision, record)
      VALUES (${workflow.workflowId}, 'repo', ${workflow.revision}, ${sql.json(workflow)})`;
});

const testClassicJobs = <A, E, R>(program: Effect.Effect<A, E, R>) =>
  withDatabase(
    setup.pipe(
      Effect.andThen(program),
      Effect.provide([
        workflows,
        organizations,
        repositories,
        Layer.mock(EnvironmentConnector)({
          dispatchJob: () => Effect.die("A job admitted before boards must not reach a Machine"),
        }),
      ]),
      Effect.provideService(ThreadVmRuntimeConfiguration, { settings: undefined }),
      withPrincipal("reader"),
    ),
  );

const insertJob = Effect.fnUntraced(function* (
  jobId: string,
  record: Omit<RepositoryWorkflowJob, "jobId" | "repositoryId" | "createdAt" | "updatedAt">,
  submitterUserId: string | null = "reader",
) {
  const store = yield* Workflows;
  yield* store.createJob({
    jobId,
    repositoryId: "repo",
    organizationId: "org",
    submitterUserId,
    repositoryCanonicalKey: "github.com/example/repository",
    status: record.status,
    record: { ...record, jobId, repositoryId: "repo", createdAt, updatedAt: createdAt },
    revision: 0,
    leaseUntil: null,
    pendingControl: null,
    createdAt,
    checkedAt: createdAt,
  });
  return jobId;
});

const queueVmJob = (jobId: string, submitterUserId = "reader") =>
  insertJob(
    jobId,
    {
      origin: { kind: "manual", userId: submitterUserId },
      workflowId: "vm",
      runtime: null,
      instruction: "Implement the issue.",
      status: "queued",
      detail: "Waiting for a VM slot.",
      queueReason: { code: "vm_waiting_capacity", retryAt: null },
      vmAdmission: { codexConnectionId: "codex" },
      workflow: null,
      progress: null,
    },
    submitterUserId,
  );

describe.skipIf(!databaseUrl)("jobs admitted before boards (PostgreSQL)", () => {
  it.live("keeps a queued VM job waiting after board generation archived its workflow", () =>
    testClassicJobs(
      Effect.gen(function* () {
        const jobId = yield* queueVmJob("queued-vm");
        expect(yield* refreshWorkflowJob(jobId)).toMatchObject({
          status: "queued",
          queueReason: { code: "vm_waiting_capacity", retryAt: null },
        });
      }),
    ),
  );

  it.live("ends queued and running Machine jobs once with a pointer to the board", () =>
    testClassicJobs(
      Effect.gen(function* () {
        const queued = yield* insertJob("queued-machine", {
          origin: { kind: "manual", userId: "reader" },
          workflowId: "machine",
          runtime: null,
          instruction: "Implement the issue.",
          status: "queued",
          detail: "Waiting for the selected environment.",
          workflow: null,
          progress: null,
        });
        const running = yield* insertJob("running-machine", {
          origin: { kind: "manual", userId: "reader" },
          workflowId: "machine",
          runtime: machine,
          instruction: "Implement the issue.",
          status: "awaiting_review",
          detail: "Review the change.",
          workflow: classicWorkflow("machine", machine),
          requiredProtocol: 8,
          startAttempted: true,
          progress: {
            revision: 3,
            status: "awaiting_review",
            threadId: ThreadId.make("thread"),
            detail: "Review the change.",
            checkpoint: {
              kind: "review",
              stepId: "agent",
              role: "maintainer",
              checkpointId: "review",
              turnId: "turn",
              checkpointRef: "refs/launchpad/review",
              checkpointTurnCount: 1,
            },
            approvalPending: true,
          },
        });
        for (const jobId of [queued, running]) {
          const ended = yield* refreshWorkflowJob(jobId);
          expect(ended).toMatchObject({
            status: "failed",
            detail: machineWorkflowsRemoved,
            queueReason: null,
          });
          const row = (yield* (yield* Workflows).getJob(jobId))!;
          expect(yield* refreshWorkflowJob(jobId)).toEqual(ended);
          expect((yield* (yield* Workflows).getJob(jobId))?.revision).toBe(row.revision);
        }
        expect((yield* (yield* Workflows).getJob(running))?.record.progress).toMatchObject({
          status: "failed",
          detail: machineWorkflowsRemoved,
          checkpoint: null,
          approvalPending: false,
        });
        expect(yield* (yield* Workflows).pendingJobs()).toEqual([]);
      }),
    ),
  );

  for (const actor of ["reader", "admin"] as const) {
    it.live(`holds the ${actor}'s current authority at the queued cancellation write`, () =>
      testClassicJobs(
        Effect.gen(function* () {
          const jobId = yield* queueVmJob("queued-vm");
          const entered = yield* Deferred.make<void>();
          const release = yield* Deferred.make<void>();
          const cancellation = yield* respondToWorkflowJob(
            { repositoryId: "repo", jobId },
            { operation: "cancel" },
          ).pipe(
            withPrincipal(actor),
            Effect.provideService(Statement.CurrentTransformer, (statement) => {
              const [query, values] = statement.compile();
              return query.startsWith('update "relay_workflow_jobs"') &&
                values.includes("cancelled")
                ? Deferred.succeed(entered, undefined).pipe(
                    Effect.andThen(Deferred.await(release)),
                    Effect.as(statement),
                  )
                : Effect.succeed(statement);
            }),
            Effect.forkChild,
          );
          yield* Deferred.await(entered);
          const sql = (yield* RelayDb).$client;
          const probes = [
            sql`SELECT 1 FROM relay_organization_members
              WHERE organization_id='org' AND user_id=${actor} FOR UPDATE NOWAIT`,
            sql`SELECT 1 FROM relay_repositories
              WHERE organization_id='org' AND repository_id='repo' FOR NO KEY UPDATE NOWAIT`,
          ];
          if (actor === "reader")
            probes.push(sql`SELECT 1 FROM relay_repository_access
              WHERE repository_id='repo' AND user_id=${actor} FOR UPDATE NOWAIT`);
          try {
            for (const probe of probes) {
              expect(yield* Effect.flip(probe)).toMatchObject({
                _tag: "SqlError",
                reason: { _tag: "LockTimeoutError" },
              });
            }
          } finally {
            yield* Deferred.succeed(release, undefined);
          }
          expect((yield* Fiber.join(cancellation)).status).toBe("cancelled");
        }),
      ),
    );
  }

  it.live("withdraws a revoked queued cancellation and lets a maintainer cancel the run", () =>
    testClassicJobs(
      Effect.gen(function* () {
        const jobId = yield* queueVmJob("queued-vm");
        const store = yield* Workflows;
        const row = (yield* store.getJob(jobId))!;
        yield* store.updateJob(
          row,
          { ...row.record, status: "cancelling" },
          { userId: "reader", response: { operation: "cancel" } },
        );
        const sql = (yield* RelayDb).$client;
        yield* sql`DELETE FROM relay_repository_access WHERE repository_id='repo' AND user_id='reader'`;
        expect(yield* refreshWorkflowJob(jobId)).toMatchObject({
          status: "queued",
          detail: expect.stringContaining("no longer has permission"),
        });
        expect((yield* store.getJob(jobId))?.pendingControl).toBeNull();

        const cancelled = yield* respondToWorkflowJob(
          { repositoryId: "repo", jobId },
          { operation: "cancel" },
        ).pipe(withPrincipal("maintainer"));
        expect(cancelled.status).toBe("cancelled");
      }),
    ),
  );

  it.live("lets a developer cancel only their own queued run and frees its VM slot", () =>
    testClassicJobs(
      Effect.gen(function* () {
        const jobId = yield* queueVmJob("queued-vm");
        const sql = (yield* RelayDb).$client;
        const threadId = `workflow:${jobId}`;
        yield* sql`INSERT INTO relay_thread_placements
            (thread_id,workflow_job_id,organization_id,repository_id)
            VALUES (${threadId},${jobId},'org','repo')`;
        yield* sql`INSERT INTO relay_thread_vm_allocations VALUES
            (${jobId},${threadId},'organization_workflow','creating',NULL,NULL)`;
        yield* sql`INSERT INTO relay_thread_vm_capacity VALUES (${jobId},${jobId},'waiting')`;
        yield* sql`INSERT INTO relay_organization_members(organization_id,user_id,role)
          VALUES ('org','another-developer','member')`;
        yield* sql`INSERT INTO relay_repository_access(repository_id,user_id,organization_id,role)
          VALUES ('repo','another-developer','org','developer')`;
        const cancel = respondToWorkflowJob(
          { repositoryId: "repo", jobId },
          { operation: "cancel" },
        );
        const other = yield* cancel.pipe(withPrincipal("another-developer"), Effect.flip);
        expect(other._tag).toBe("RelayTenancyForbiddenError");
        expect((yield* cancel).status).toBe("cancelled");
        expect(
          yield* sql`SELECT state FROM relay_thread_vm_allocations WHERE allocation_id=${jobId}`,
        ).toEqual([{ state: "deleted" }]);
        expect(
          yield* sql`SELECT state FROM relay_thread_vm_capacity WHERE operation_id=${jobId}`,
        ).toEqual([{ state: "released" }]);
      }),
    ),
  );
});

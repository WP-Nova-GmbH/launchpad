import { EnvironmentId, ProjectId } from "@t3tools/contracts";
import { WorkflowConflictError, type RepositoryWorkflow } from "@t3tools/contracts/workflows";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { PgDialect } from "drizzle-orm/pg-core";
import type { SQL } from "drizzle-orm";
import { RelayDb } from "../db.ts";
import { make, type WorkflowJobRecord } from "./Workflows.ts";

const NOW = "2026-10-08T12:00:00.000Z";
const workflow: RepositoryWorkflow & {
  definition: RepositoryWorkflow["definition"] & {
    target: Extract<RepositoryWorkflow["definition"]["target"], { kind: "machine" }>;
  };
} = {
  workflowId: "flow-1",
  organizationId: "org-1",
  repositoryId: "repo-1",
  revision: 1,
  archived: false,
  createdAt: NOW,
  updatedAt: NOW,
  definition: {
    name: "Implement",
    target: {
      kind: "machine",
      environmentId: EnvironmentId.make("env-1"),
      projectId: ProjectId.make("project-1"),
    },
    steps: [
      {
        id: "agent",
        kind: "agent",
        title: "Agent",
        instruction: "Implement",
        modelSelection: null,
      },
      { id: "review", kind: "review", title: "Review", role: "maintainer" },
    ],
  },
};

it.effect("prevents late acceptance from replacing a saved cancellation", () =>
  Effect.gen(function* () {
    let saved: WorkflowJobRecord = {
      jobId: "job-1",
      repositoryId: "repo-1",
      organizationId: "org-1",
      submitterUserId: "user-1",
      repositoryCanonicalKey: "github.com/acme/repo",
      status: "dispatching",
      revision: 2,
      leaseUntil: NOW,
      pendingControl: null,
      createdAt: NOW,
      checkedAt: NOW,
      record: {
        jobId: "job-1",
        repositoryId: "repo-1",
        workflowId: workflow.workflowId,
        runtime: workflow.definition.target,
        instruction: "Fix issue",
        status: "dispatching",
        detail: null,
        workflow,
        progress: null,
        createdAt: NOW,
        updatedAt: NOW,
      },
    };
    const dialect = new PgDialect();
    const db = {
      update: () => ({
        set: (next: Partial<WorkflowJobRecord>) => ({
          where: (condition: SQL) => ({
            returning: () =>
              Effect.sync(() => {
                const [jobId, revision] = dialect.sqlToQuery(condition).params;
                if (jobId !== saved.jobId || revision !== saved.revision) return [];
                saved = { ...saved, ...next };
                return [saved];
              }),
          }),
        }),
      }),
    } as unknown as RelayDb["Service"];
    const store = yield* make.pipe(Effect.provideService(RelayDb, db));
    const offered = saved;
    const cancelling = yield* store.updateJob(
      offered,
      { ...offered.record, status: "cancelling" },
      {
        userId: "maintainer",
        response: { operation: "cancel" },
      },
    );
    assert.instanceOf(
      yield* Effect.flip(
        store.updateJob(offered, { ...offered.record, status: "preparing" }, null),
      ),
      WorkflowConflictError,
    );
    assert.strictEqual(saved.status, "cancelling");
    assert.strictEqual(saved.pendingControl?.response.operation, "cancel");
    const cancelled = yield* store.updateJob(
      cancelling,
      { ...cancelling.record, status: "cancelled" },
      null,
    );
    assert.instanceOf(
      yield* Effect.flip(
        store.updateJob(cancelling, { ...cancelling.record, status: "running" }, null),
      ),
      WorkflowConflictError,
    );
    assert.deepStrictEqual(
      yield* store.updateJob(cancelled, { ...cancelled.record, status: "running" }, null),
      cancelled,
    );
    assert.strictEqual(saved.status, "cancelled");
    assert.isNull(saved.pendingControl);
  }),
);

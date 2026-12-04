import * as PgClient from "@effect/sql-pg/PgClient";
import * as PgDrizzle from "drizzle-orm/effect-postgres";
import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import { describe, expect, it } from "@effect/vitest";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts";
import { Schema, Effect, Layer, Redacted, FileSystem } from "effect";
import {
  WorkflowInvalidError,
  RepositoryWorkflowJobSummary,
  type RepositoryWorkflow,
  type WorkflowJobPage,
} from "@t3tools/contracts/workflows";
import { RelayDb } from "../db.ts";
import { make, type WorkflowJobRecord } from "./Workflows.ts";

// Opt in explicitly; every table/index is connection-local and rolled back.
const url = process.env.WORKFLOW_PAGES_TEST_DATABASE_URL;
const isJobSummary = Schema.is(RepositoryWorkflowJobSummary);
const layer = Layer.effect(RelayDb, PgDrizzle.makeWithDefaults()).pipe(
  Layer.provideMerge(PgClient.layer({ url: Redacted.make(url ?? "") })),
  Layer.provideMerge(NodeFileSystem.layer),
);
const job = (
  jobId: string,
  status: WorkflowJobRecord["status"] = "running",
  repositoryId = "repo",
): WorkflowJobRecord => ({
  jobId,
  repositoryId,
  organizationId: "org",
  submitterUserId: "author",
  repositoryCanonicalKey: null,
  status,
  revision: 0,
  leaseUntil: null,
  pendingControl: null,
  checkedAt: "2026-01-01T00:00:00.000Z",
  createdAt: "2026-01-01T00:00:00.000Z",
  record: {
    jobId,
    repositoryId,
    workflowId: "workflow",
    runtime: null,
    instruction: "x".repeat(2000),
    status,
    detail: null,
    workflow: null,
    progress: null,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
  },
});
describe.skipIf(!url)("workflow run pages (PostgreSQL)", () => {
  it.effect(
    "backfills bounded summaries, keeps old waits discoverable, and seeks through tied timestamps",
    () =>
      Effect.gen(function* () {
        const sql = yield* PgClient.PgClient;
        const fs = yield* FileSystem.FileSystem;
        const initial = yield* fs.readFileString(
          new URL(
            "../../migrations/postgres/20261008114100_repository_workflows/migration.sql",
            import.meta.url,
          ).pathname,
        );
        const migration = yield* fs.readFileString(
          new URL(
            "../../migrations/postgres/20261015110011_workflow_job_pages/migration.sql",
            import.meta.url,
          ).pathname,
        );
        const result = yield* sql
          .withTransaction(
            Effect.gen(function* () {
              for (const statement of initial.split("--> statement-breakpoint"))
                yield* sql.unsafe(statement.replace("CREATE TABLE", "CREATE TEMP TABLE"));
              const store = yield* make;
              // A legacy row exists before adding the generated projection.
              const waiting = job("000-old-wait", "awaiting_review");
              yield* store.createJob(waiting);
              for (const statement of migration.split("--> statement-breakpoint"))
                yield* sql.unsafe(statement);
              const originMigration = yield* fs.readFileString(
                new URL(
                  "../../migrations/postgres/20261015151148_workflow_origin/migration.sql",
                  import.meta.url,
                ).pathname,
              );
              for (const statement of originMigration.split("--> statement-breakpoint"))
                yield* sql.unsafe(statement);
              const eventsMigration = yield* fs.readFileString(
                new URL(
                  "../../migrations/postgres/20261016074602_workflow_events/migration.sql",
                  import.meta.url,
                ).pathname,
              );
              // This legacy fixture has no native source tables; the source suite runs the full migration.
              for (const statement of eventsMigration.split("--> statement-breakpoint"))
                if (
                  statement.trim() &&
                  !/ALTER TABLE "relay_workflow_(connections|authorizations)"/.test(statement)
                )
                  yield* sql.unsafe(statement);

              const foundation = yield* fs.readFileString(
                new URL(
                  "../../migrations/postgres/20261102170843_workflow_execution_foundation/migration.sql",
                  import.meta.url,
                ).pathname,
              );
              for (const statement of foundation.split("--> statement-breakpoint"))
                if (statement.trim() && !statement.includes("relay_thread_"))
                  yield* sql.unsafe(statement);
              yield* sql`CREATE TEMP TABLE relay_thread_placements (
                thread_id text, organization_id text, repository_id text, workflow_job_id text,
                audience text, operation_id text
              ) ON COMMIT DROP`;
              yield* sql`CREATE TEMP TABLE relay_thread_vm_restores (
                operation_id text, thread_id text, phase text, error_code text,
                boot_recovery_started_at timestamptz, boot_receipt jsonb
              ) ON COMMIT DROP`;
              yield* sql`ALTER TABLE relay_repository_workflows ADD COLUMN board_stage_id varchar(64)`;

              expect((yield* store.getJob(waiting.jobId))?.record.origin).toEqual({
                kind: "manual",
                userId: "author",
              });
              for (let n = 0; n < 151; n++)
                yield* store.createJob(job(`done-${String(n).padStart(3, "0")}`, "done"));
              for (let n = 0; n < 122; n++)
                yield* store.createJob(job(`run-${String(n).padStart(3, "0")}`));
              yield* store.createJob(job("foreign", "awaiting_review", "other-repo"));
              const savedWorkflow: RepositoryWorkflow = {
                workflowId: "workflow",
                organizationId: "org",
                repositoryId: "repo",
                revision: 1,
                archived: true,
                createdAt: "2026-01-01T00:00:00.000Z",
                updatedAt: "2026-01-01T00:00:00.000Z",
                definition: {
                  name: "Archived workflow",
                  target: {
                    kind: "machine",
                    environmentId: EnvironmentId.make("environment"),
                    projectId: ProjectId.make("project"),
                  },
                  steps: [
                    {
                      id: "agent",
                      kind: "agent",
                      title: "Implement",
                      instruction: "Implement",
                      modelSelection: null,
                    },
                  ],
                },
              };
              const attention = yield* store.pageJobs("repo", { view: "attention" });
              expect(attention.jobs.map((j) => j.jobId)).toEqual([waiting.jobId]);
              expect(attention.jobs[0]!.instruction).toHaveLength(500);
              expect(isJobSummary(attention.jobs[0])).toBe(true);
              expect(attention.jobs[0]).not.toHaveProperty("workflow");
              expect(attention.jobs[0]).not.toHaveProperty("progress");
              const ids: string[] = [];
              let cursor: string | null = null;
              do {
                const page: WorkflowJobPage = yield* store.pageJobs("repo", {
                  view: "active",
                  limit: 50,
                  ...(cursor ? { cursor } : {}),
                });
                expect(page.jobs.length).toBeLessThanOrEqual(50);
                ids.push(...page.jobs.map((j) => j.jobId));
                cursor = page.nextCursor;
              } while (cursor);
              expect(ids).toHaveLength(123);
              expect(new Set(ids).size).toBe(123);
              expect(ids[0]).toBe(waiting.jobId);
              const history = yield* store.pageJobs("repo", { view: "history", limit: 100 });
              expect(history.jobs).toHaveLength(100);
              expect(history.jobs[0]!.jobId).toBe("done-150");
              const older = yield* store.pageJobs("repo", {
                view: "history",
                cursor: history.nextCursor!,
              });
              expect(older.jobs).toHaveLength(50);
              const last = yield* store.pageJobs("repo", {
                view: "history",
                cursor: older.nextCursor!,
              });
              expect(last.jobs.map((j) => j.jobId)).toEqual(["done-000"]);
              expect(last.nextCursor).toBeNull();
              for (const [repositoryId, view] of [
                ["other-repo", "history"],
                ["repo", "active"],
              ] as const) {
                expect(
                  yield* store
                    .pageJobs(repositoryId, { view, cursor: history.nextCursor! })
                    .pipe(Effect.flip),
                ).toBeInstanceOf(WorkflowInvalidError);
              }
              expect(
                yield* store
                  .pageJobs("repo", { view: "active", cursor: "malformed" })
                  .pipe(Effect.flip),
              ).toBeInstanceOf(WorkflowInvalidError);
              const complete = {
                ...waiting.record,
                status: "done" as const,
                updatedAt: "2026-02-01T00:00:00.000Z",
              };
              yield* store.updateJob(waiting, complete);
              expect((yield* store.pageJobs("repo", { view: "attention" })).jobs).toEqual([]);
              const saved = (yield* store.pageJobs("repo", { view: "history", limit: 100 })).jobs;
              // Same createdAt means this old job appears on a later history page, not sorted by updatedAt.
              expect(saved.some((j) => j.jobId === waiting.jobId)).toBe(false);
              const [projection] = yield* sql<{
                summary: { status: string; updatedAt: string };
              }>`SELECT summary FROM relay_workflow_jobs WHERE job_id = ${waiting.jobId}`;
              expect(projection!.summary.status).toBe("done");
              expect(projection!.summary.updatedAt).toBe(complete.updatedAt);
              expect(yield* store.listJobs("repo")).toHaveLength(100);
              const blocked = job("blocked", "queued");
              blocked.record = { ...blocked.record, detail: "Restore the archived workflow." };
              const cancelling = job("cancellation-failed", "cancelling");
              cancelling.record = {
                ...cancelling.record,
                progress: {
                  revision: 1,
                  status: "cancelling",
                  threadId: ThreadId.make("thread"),
                  detail: "Cleanup failed",
                  checkpoint: null,
                  retryableCancellation: true,
                },
              };
              yield* store.createJob(blocked);
              yield* store.createJob(cancelling);
              yield* store.createJob(job("queued-without-block", "queued"));
              yield* store.createJob(job("cancellation-in-progress", "cancelling"));
              yield* store.createJob(job("paused", "paused"));
              yield* store.createJob(job("input", "awaiting_input"));
              expect(
                (yield* store.pageJobs("repo", { view: "attention" })).jobs.map((j) => j.jobId),
              ).toEqual(["blocked", "cancellation-failed", "input", "paused"]);

              const capacity = job("000-vm-capacity", "queued");
              capacity.record = {
                ...capacity.record,
                queueReason: { code: "vm_waiting_capacity", retryAt: null },
              };
              yield* store.createJob(capacity);
              const limitDisabled = job("001-vm-limit-disabled", "queued");
              limitDisabled.record = {
                ...limitDisabled.record,
                queueReason: { code: "vm_limit_disabled", retryAt: null },
              };
              yield* store.createJob(limitDisabled);
              const active = yield* store.pageJobs("repo", { view: "active", limit: 1 });
              expect(active.jobs).toMatchObject([{ jobId: capacity.jobId, needsAttention: false }]);
              const firstAttention = yield* store.pageJobs("repo", { view: "attention", limit: 1 });
              expect(firstAttention.jobs).toMatchObject([
                { jobId: limitDisabled.jobId, needsAttention: true },
              ]);
              const nextAttention = yield* store.pageJobs("repo", {
                view: "attention",
                limit: 1,
                cursor: firstAttention.nextCursor!,
              });
              expect(nextAttention.jobs).toMatchObject([{ jobId: blocked.jobId }]);
              expect(
                yield* store
                  .pageJobs("repo", {
                    view: "active",
                    cursor:
                      '{"version":2,"repositoryId":"repo","view":"active","createdAt":"2026-01-01","jobId":"any"}',
                  })
                  .pipe(Effect.flip),
              ).toBeInstanceOf(WorkflowInvalidError);

              for (const status of ["awaiting_input", "cancelling", "running"] as const) {
                const recovery = job(`recovery-${status}`, status, "recovery-repo");
                const threadId = ThreadId.make(`thread-${status}`);
                recovery.record = {
                  ...recovery.record,
                  runtime: { kind: "vm", threadId },
                  queueReason: { code: "vm_waiting_capacity", retryAt: null },
                  vmRecovery: { state: "recovery_error" },
                  progress: {
                    revision: 1,
                    status: status === "cancelling" ? "awaiting_input" : status,
                    threadId,
                    detail: null,
                    checkpoint: null,
                  },
                };
                yield* store.createJob(recovery);
              }
              const cleanup = job("recovery-vm-cleanup", "cancelling", "recovery-repo");
              const threadId = ThreadId.make("thread-native-cleanup");
              cleanup.record = {
                ...cleanup.record,
                runtime: { kind: "vm", threadId },
                progress: {
                  revision: 1,
                  status: "awaiting_input",
                  threadId,
                  detail: null,
                  checkpoint: null,
                },
              };
              yield* store.createJob(cleanup);
              yield* sql`INSERT INTO relay_thread_placements VALUES
                (${threadId},${cleanup.organizationId},${cleanup.repositoryId},${cleanup.jobId},'repository','restore-cleanup')`;
              yield* sql`INSERT INTO relay_thread_vm_restores VALUES
                ('restore-cleanup',${threadId},'aborting','boot_deletion_unconfirmed',clock_timestamp(),'{}'::jsonb)`;
              const recoveryPage = yield* store.pageJobs("recovery-repo", {
                view: "attention",
                limit: 2,
              });
              expect(recoveryPage.jobs.map((item) => item.jobId)).toEqual([
                "recovery-awaiting_input",
                "recovery-cancelling",
              ]);
              expect(recoveryPage.nextCursor).not.toBeNull();
              const cleanupPage = yield* store.pageJobs("recovery-repo", {
                view: "attention",
                limit: 2,
                cursor: recoveryPage.nextCursor!,
              });
              expect(cleanupPage.jobs).toMatchObject([
                { jobId: cleanup.jobId, needsAttention: true },
              ]);
              expect(cleanupPage.nextCursor).toBeNull();

              const input = job("answered-input", "awaiting_input", "confirmation-repo");
              input.pendingControl = {
                userId: "author",
                response: {
                  operation: "input",
                  checkpointId: "input",
                  expectedRevision: 1,
                  text: "answer",
                },
              };
              const activeInput = job("open-input", "awaiting_input", input.repositoryId);
              const approval = job("approved-review", "awaiting_review", input.repositoryId);
              approval.record = {
                ...approval.record,
                workflow: {
                  ...savedWorkflow,
                  repositoryId: approval.repositoryId,
                  archived: false,
                },
                progress: {
                  revision: 1,
                  status: "awaiting_review",
                  threadId: ThreadId.make("approval-thread"),
                  detail: "Earlier final-check failure",
                  checkpoint: null,
                  approvalPending: true,
                  steps: [{ stepId: "agent", generation: 0, status: "completed" }],
                },
              };
              const finalCheck = (
                id: string,
                progress: Partial<NonNullable<typeof approval.record.progress>>,
              ) => {
                const row = job(id, "awaiting_review", input.repositoryId);
                row.record = {
                  ...row.record,
                  workflow: approval.record.workflow,
                  progress: { ...approval.record.progress!, approvalPending: false, ...progress },
                };
                return row;
              };
              const blockedFinal = finalCheck("blocked-final-checks", {
                retryableApproval: true,
                detail: "Cannot verify the result. Cancel the run and start again.",
              });
              const blank = finalCheck("blank-final-checks", { detail: " \t\n" });
              const review = finalCheck("open-review", {
                steps: [
                  { stepId: "agent", generation: 0, status: "completed" },
                  { stepId: "agent", generation: 1, status: "waiting" },
                ],
              });
              const retryableSave = job("retryable-save", "awaiting_review", input.repositoryId);
              const retryableThreadId = ThreadId.make("retryable-save-thread");
              retryableSave.record = {
                ...retryableSave.record,
                runtime: { kind: "vm", threadId: retryableThreadId },
                progress: {
                  ...approval.record.progress!,
                  threadId: retryableThreadId,
                  approvalPending: false,
                  resultSaving: {
                    publicationId: "11111111-1111-4111-8111-111111111111",
                    state: "failed",
                    resultId: null,
                    detail: `  Workflow storage rejected this publication. ${"x".repeat(500)}  `,
                    retryable: true,
                  },
                },
              };
              retryableSave.pendingControl = {
                userId: "author",
                responseId: "pending-feedback",
                response: {
                  operation: "request_changes",
                  checkpointId: "review",
                  expectedRevision: 1,
                  text: "Revise the result",
                },
              };
              for (const row of [
                input,
                activeInput,
                approval,
                blank,
                blockedFinal,
                review,
                retryableSave,
              ])
                yield* store.createJob(row);
              const statuses = () =>
                store
                  .pageJobs(input.repositoryId, { view: "attention" })
                  .pipe(
                    Effect.map((page) =>
                      page.jobs.map(({ jobId, checkpointResponsePending, completionState }) => [
                        jobId,
                        checkpointResponsePending,
                        completionState,
                      ]),
                    ),
                  );
              expect(yield* statuses()).toEqual([
                [input.jobId, true, undefined],
                [approval.jobId, true, "finishing"],
                [blank.jobId, undefined, "finishing"],
                [blockedFinal.jobId, undefined, "completion_blocked"],
                [activeInput.jobId, undefined, undefined],
                [review.jobId, undefined, undefined],
                [retryableSave.jobId, undefined, "save_failed"],
              ]);
              const { jobs: completionRows } = yield* store.pageJobs(input.repositoryId, {
                view: "attention",
              });
              const savedFailure = completionRows.find(
                ({ jobId }) => jobId === retryableSave.jobId,
              );
              expect(savedFailure?.detail).toBeNull();
              expect(savedFailure?.completionDetail).toMatch(
                /^Workflow storage rejected this publication\./,
              );
              expect(savedFailure?.completionDetail).toHaveLength(500);
              expect(
                completionRows.find(({ jobId }) => jobId === blockedFinal.jobId),
              ).toMatchObject({
                detail: null,
                completionDetail: "Cannot verify the result. Cancel the run and start again.",
              });
              expect(
                completionRows.find(({ jobId }) => jobId === blank.jobId)?.completionDetail,
              ).toBeUndefined();
              const currentSave = retryableSave.record.progress!.resultSaving!;
              const retrying = yield* store.updateJob(retryableSave, retryableSave.record, {
                userId: "author",
                response: {
                  operation: "retry_saving",
                  publicationId: currentSave.publicationId,
                  expectedRevision: 1,
                },
              });
              expect(yield* statuses()).toContainEqual([
                retryableSave.jobId,
                undefined,
                "retrying_save",
              ]);

              yield* store.updateJob(retrying, {
                ...retrying.record,
                progress: {
                  ...retrying.record.progress!,
                  resultSaving: { ...currentSave, state: "saving", retryable: false, detail: null },
                },
              });
              expect(yield* statuses()).toContainEqual([
                retryableSave.jobId,
                undefined,
                "saving_result",
              ]);

              return yield* Effect.fail("rollback-pages" as const);
            }),
          )
          .pipe(Effect.flip);
        expect(result).toBe("rollback-pages");
      }).pipe(Effect.provide(layer), Effect.scoped),
  );
});

import { ThreadId } from "@t3tools/contracts";
import type { RepositoryWorkflowJob, WorkflowJobProgress } from "@t3tools/contracts/workflows";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { RelayDb } from "../db.ts";
import { iso } from "../workflowSources/Store.ts";
import { databaseUrl, transport, withDatabase } from "../workflowSources/test-fixture.ts";
import { deliverLinearIssueStatuses } from "./IssueStatus.ts";
import {
  clock,
  configured,
  enableBeforeEvent,
  issue,
  receive,
  seed,
  trigger,
} from "./test-fixture.ts";

const statusUpdates = { inProgressStateId: "working", readyForReviewStateId: "review" };

const setup = Effect.fnUntraced(function* () {
  yield* seed;
  const sql = (yield* RelayDb).$client;
  yield* sql`UPDATE relay_workflow_connections SET can_update_issue_status=true,viewer_id='launchpad'`;
  const saved = yield* enableBeforeEvent();
  const workflow = { ...saved, automation: { enabled: true, trigger, statusUpdates } };
  const time = yield* clock;
  const created = issue(time);
  expect((yield* receive(created)).status).toBe(200);
  const [admitted] = yield* sql<{
    record: RepositoryWorkflowJob;
  }>`SELECT record FROM relay_workflow_jobs`;
  const job = admitted!.record;
  let current = {
    id: "issue",
    team: { id: "team" },
    state: { id: "ready" },
    updatedAt: created.data.updatedAt,
    archivedAt: null,
  };
  const writes: string[] = [];
  let rejectNextWrite: "before" | "after" | "unknown" | undefined;
  const change = (status: string, at: number) => {
    current = { ...current, state: { id: status }, updatedAt: iso(time + at) };
  };
  const publish = (status: string, previous: string, at: number, actorId: string) =>
    receive(
      issue(time + at, {
        action: "update",
        actor: { id: actorId, type: "user" },
        updatedFrom: { stateId: previous },
        data: { ...created.data, stateId: status, updatedAt: iso(time + at) },
      }),
    );
  const publishTitleEdit = (status: string, at: number) =>
    receive(
      issue(time + at, {
        action: "update",
        actor: { id: "human", type: "user" },
        updatedFrom: { title: created.data.title },
        data: { ...created.data, stateId: status, title: "New title", updatedAt: iso(time + at) },
      }),
    );
  const fake = transport((request) => {
    if (request.body._tag !== "Uint8Array") throw new Error("Expected JSON body");
    const body = JSON.parse(new TextDecoder().decode(request.body.body)) as {
      variables: { stateId?: string };
    };
    const target = body.variables.stateId;
    if (!target)
      return Response.json({ data: { organization: { id: "workspace" }, issue: current } });
    writes.push(target);
    const reject = rejectNextWrite;
    rejectNextWrite = undefined;
    if (reject === "before") return Response.json({}, { status: 429 });
    if (reject === "unknown") return Response.json({}, { status: 503 });
    change(target, Date.parse(current.updatedAt) - time + 10);
    if (reject === "after") return Response.json({}, { status: 503 });
    return Response.json({ data: { issueUpdate: { success: true, issue: current } } });
  });
  const stage = (
    revision: number,
    phase: NonNullable<WorkflowJobProgress["linearStatus"]>["phase"],
    status: WorkflowJobProgress["status"] = "running",
    prUrl: string | null = status === "done" ? "https://github.test/pull/1" : null,
  ) => {
    const record: RepositoryWorkflowJob = {
      ...job,
      workflow,
      status,
      progress: {
        revision,
        status,
        threadId: ThreadId.make("thread"),
        detail: null,
        checkpoint: null,
        linearStatus: { phase, revision },
        pullRequestUrl: prUrl,
      },
    };
    return sql`UPDATE relay_workflow_jobs SET status=${status},record=${sql.json(record)} WHERE job_id=${job.jobId}`;
  };
  return {
    writes,
    stage,
    change,
    publish,
    publishTitleEdit,
    drain: deliverLinearIssueStatuses().pipe(Effect.provide(fake)),
    rejectNext: (position: "before" | "after" | "unknown") => {
      rejectNextWrite = position;
    },
    retryNow: sql`UPDATE relay_workflow_linear_status SET next_attempt_at=NULL WHERE job_id=${job.jobId}`,
    getState: () =>
      sql<{
        warning: string | null;
        settled_revision: number;
      }>`SELECT warning,settled_revision FROM relay_workflow_linear_status WHERE job_id=${job.jobId}`,
  };
});

describe.skipIf(!databaseUrl)("Linear issue status delivery", () => {
  it.live(
    "follows Agent, Review and rework, and its own signed update does not trigger a workflow",
    () =>
      withDatabase(
        configured(
          Effect.gen(function* () {
            const run = yield* setup();
            yield* enableBeforeEvent("on-progress", {
              ...trigger,
              event: "entered_status",
              stateId: "working",
            });
            yield* run.drain;
            expect(run.writes).toEqual([]);
            yield* run.stage(1, "in_progress");
            yield* run.drain;
            expect((yield* run.publish("working", "ready", 10, "launchpad")).status).toBe(200);
            const sql = (yield* RelayDb).$client;
            expect(yield* sql`SELECT job_id FROM relay_workflow_jobs`).toHaveLength(1);
            yield* run.stage(2, "ready_for_review", "awaiting_review");
            yield* run.drain;
            yield* run.stage(3, "in_progress");
            yield* run.drain;
            yield* run.stage(4, "ready_for_review", "awaiting_review");
            yield* run.drain;
            yield* run.stage(4, "ready_for_review", "done");
            yield* run.drain;
            expect(run.writes).toEqual(["working", "review", "working", "review"]);
            expect((yield* run.publish("working", "review", 100, "human")).status).toBe(200);
            expect(yield* sql`SELECT job_id FROM relay_workflow_jobs`).toHaveLength(2);
          }),
        ),
      ),
  );

  it.live("honors a manual move while queued even when the issue is moved back", () =>
    withDatabase(
      configured(
        Effect.gen(function* () {
          const run = yield* setup();
          yield* run.publish("blocked", "ready", 2, "human");
          yield* run.publish("ready", "blocked", 4, "human");
          run.change("ready", 4);
          yield* run.stage(1, "in_progress");
          yield* run.drain;
          yield* run.stage(2, "ready_for_review", "awaiting_review");
          yield* run.drain;
          expect(run.writes).toEqual([]);
        }),
      ),
    ),
  );

  it.live("repairs a crossed manual move after confirming Launchpad's write was last", () =>
    withDatabase(
      configured(
        Effect.gen(function* () {
          const run = yield* setup();
          yield* run.stage(1, "in_progress");
          yield* run.drain;
          // The human move happened before Linear applied the write, and its webhook arrived later.
          yield* run.publish("blocked", "ready", 5, "human");
          yield* run.drain;
          yield* run.stage(2, "ready_for_review", "awaiting_review");
          yield* run.drain;
          expect(run.writes).toEqual(["working", "blocked"]);
        }),
      ),
    ),
  );

  it.live("waits for a signed echo before repairing a crossed move with a lost reply", () =>
    withDatabase(
      configured(
        Effect.gen(function* () {
          const run = yield* setup();
          run.rejectNext("after");
          yield* run.stage(1, "in_progress");
          yield* run.drain;
          yield* run.publish("blocked", "ready", 5, "human");
          yield* run.retryNow;
          yield* run.drain;
          expect(run.writes).toEqual(["working"]);
          yield* run.publish("working", "blocked", 10, "launchpad");
          yield* run.retryNow;
          yield* run.drain;
          expect(run.writes).toEqual(["working", "blocked"]);
        }),
      ),
    ),
  );

  it.live("repairs a crossed manual move when a title edit changed the issue version", () =>
    withDatabase(
      configured(
        Effect.gen(function* () {
          const run = yield* setup();
          yield* run.stage(1, "in_progress");
          yield* run.drain;
          yield* run.publish("blocked", "ready", 5, "human");
          yield* run.publish("working", "blocked", 10, "launchpad");
          run.change("working", 15);
          yield* run.drain;
          expect(run.writes).toEqual(["working"]);
          expect((yield* run.publishTitleEdit("working", 15)).status).toBe(200);
          yield* run.retryNow;
          yield* run.drain;
          yield* run.stage(2, "ready_for_review", "awaiting_review");
          yield* run.drain;
          expect(run.writes).toEqual(["working", "blocked"]);
        }),
      ),
    ),
  );

  it.live(
    "keeps a newer human move authoritative when the Linear read still shows the old write",
    () =>
      withDatabase(
        configured(
          Effect.gen(function* () {
            const run = yield* setup();
            yield* run.stage(1, "in_progress");
            yield* run.drain;
            yield* run.publish("blocked", "working", 15, "human");
            yield* run.drain;
            yield* run.stage(2, "ready_for_review", "awaiting_review");
            yield* run.drain;
            expect(run.writes).toEqual(["working"]);
          }),
        ),
      ),
  );

  it.live("drops the old retry and permits the last Review update after a successful PR", () =>
    withDatabase(
      configured(
        Effect.gen(function* () {
          const run = yield* setup();
          run.rejectNext("before");
          yield* run.stage(1, "in_progress");
          yield* run.drain;
          yield* run.stage(2, "ready_for_review", "done");
          yield* run.retryNow;
          yield* run.drain;
          expect(run.writes).toEqual(["working", "review"]);
          expect(yield* run.getState()).toEqual([{ warning: null, settled_revision: 2 }]);
        }),
      ),
    ),
  );

  it.live("waits for a timed-out older write before delivering the newer Review status", () =>
    withDatabase(
      configured(
        Effect.gen(function* () {
          const run = yield* setup();
          run.rejectNext("unknown");
          yield* run.stage(1, "in_progress");
          yield* run.drain;
          yield* run.stage(2, "ready_for_review", "awaiting_review");
          yield* run.drain;
          expect(run.writes).toEqual(["working"]);
          run.change("working", 10);
          yield* run.publish("working", "ready", 10, "launchpad");
          yield* run.retryNow;
          yield* run.drain;
          expect(run.writes).toEqual(["working", "review"]);
        }),
      ),
    ),
  );

  it.live("delivers an earned Review status after Done even without a PR", () =>
    withDatabase(
      configured(
        Effect.gen(function* () {
          const run = yield* setup();
          yield* run.stage(1, "in_progress", "done", null);
          yield* run.drain;
          expect(run.writes).toEqual([]);
          expect(yield* run.getState()).toEqual([]);
          yield* run.stage(2, "ready_for_review", "done", null);
          yield* run.drain;
          expect(run.writes).toEqual(["review"]);
          expect(yield* run.getState()).toEqual([{ warning: null, settled_revision: 2 }]);
        }),
      ),
    ),
  );

  it.live("observes an applied write after a lost reply and drops a later cancelled retry", () =>
    withDatabase(
      configured(
        Effect.gen(function* () {
          const run = yield* setup();
          run.rejectNext("after");
          yield* run.stage(1, "in_progress");
          yield* run.drain;
          yield* run.publish("working", "ready", 10, "launchpad");
          run.change("working", 12);
          yield* run.retryNow;
          yield* run.drain;
          expect(run.writes).toEqual(["working"]);
          run.rejectNext("before");
          yield* run.stage(2, "ready_for_review", "awaiting_review");
          yield* run.drain;
          yield* run.stage(2, "ready_for_review", "cancelled");
          yield* run.retryNow;
          yield* run.drain;
          expect(run.writes).toEqual(["working", "review"]);
        }),
      ),
    ),
  );
});

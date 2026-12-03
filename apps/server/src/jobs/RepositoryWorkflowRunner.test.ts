import { RepositoryAccess } from "../auth/RepositoryAccess.ts";
import * as Deferred from "effect/Deferred";
import {
  WorkflowActions,
  WorkflowActionError,
  changeWorkflowAction,
  type WorkflowActionIO,
} from "./WorkflowActions.ts";
import {
  type WorkflowOrigin,
  EnvironmentAuthorizationError,
  ApprovalRequestId,
  CheckpointRef,
  CommandId,
  EnvironmentId,
  MessageId,
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadPromptQueue,
  ThreadId,
  TurnId,
  EventId,
  type OrchestrationCommand,
  type OrchestrationReadModel,
  type OrchestrationEvent,
} from "@t3tools/contracts";
import {
  WORKFLOW_VM_PUBLISHING_PROTOCOL,
  WorkflowControlResult,
  type RepositoryWorkflow,
} from "@t3tools/contracts/workflows";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Ref from "effect/Ref";
import * as Scope from "effect/Scope";
import * as Exit from "effect/Exit";
import * as Queue from "effect/Queue";
import { TestClock } from "effect/testing";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import { makeThreadExecutionFence } from "../persistence/ThreadExecutionFence.ts";
import { workflowVmCancellationSeal } from "../relay/WorkflowVmCancellation.ts";
import * as Store from "./WorkflowRunStore.ts";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import { make as makeCheckpointDiffQuery } from "../checkpointing/CheckpointDiffQuery.ts";
import { CheckpointStore } from "../checkpointing/CheckpointStore.ts";
import { ProjectionSnapshotQuery } from "../orchestration/Services/ProjectionSnapshotQuery.ts";
import { WorkflowVmAttempts } from "../relay/WorkflowVmAttempts.ts";
import { GitVcsDriver } from "../vcs/GitVcsDriver.ts";
import {
  OrganizationSkillDelivery,
  OrganizationSkillDeliveryError,
} from "../relay/OrganizationSkillDelivery.ts";
import { decodeWorkflowResultCapture } from "./WorkflowResultOutbox.ts";
const decodeRecovery = Schema.decodeUnknownEffect(Schema.fromJsonString(Store.WorkflowRunRecovery));
const encodePromptQueue = Schema.encodeEffect(Schema.fromJsonString(ThreadPromptQueue));
import {
  make,
  type WorkflowRequest,
  type WorkflowRunnerError,
  type RepositoryWorkflowRunnerShape,
} from "./RepositoryWorkflowRunner.ts";
import { decidePromptQueueCommand } from "../orchestration/promptQueueDecider.ts";
import { createEmptyReadModel, projectEvent } from "../orchestration/projector.ts";

import {
  NOW,
  MODEL,
  PROJECT,
  workflow,
  thread,
  request,
  control,
  retryRequest,
  retryCancellation,
  completed,
  persistence,
  harness,
  test,
  workflowAccess,
} from "./RepositoryWorkflowRunner.test-fixture.ts";

it.effect.each(["cancel", "repository change"] as const)(
  "serves controls during a Machine fetch and rechecks admission after %s",
  (change) =>
    test(
      Effect.gen(function* () {
        const h = yield* harness;
        const git = yield* GitVcsDriver.pipe(Effect.provide(h.mocks));
        const fetching = yield* Deferred.make<void>();
        const finishFetch = yield* Deferred.make<void>();
        const fetchCount = yield* Ref.make(0);
        const runner = yield* make.pipe(
          Effect.provideService(GitVcsDriver, {
            ...git,
            fetchRemote: (input) =>
              Effect.gen(function* () {
                if ((yield* Ref.updateAndGet(fetchCount, (count) => count + 1)) === 2) {
                  yield* Deferred.succeed(fetching, undefined);
                  yield* Deferred.await(finishFetch);
                }
                yield* git.fetchRemote(input);
              }),
          }),
          Effect.provide(h.mocks),
        );
        assert.equal((yield* runner.handle(request())).outcome, "accepted");
        yield* h.awaitPrompt;
        yield* h.completeCurrent;
        assert.equal((yield* runner.handle(control("status"))).progress?.status, "awaiting_review");

        const start = yield* runner.handle(request("job-2")).pipe(Effect.forkScoped);
        yield* Deferred.await(fetching);
        assert.equal((yield* runner.handle(control("status"))).progress?.status, "awaiting_review");
        if (change === "cancel") {
          assert.equal((yield* runner.handle(control("cancel", "job-2"))).outcome, "cancelled");
        } else {
          yield* Ref.set(h.repositoryKey, "github.com/acme/different-repo");
        }
        yield* Deferred.succeed(finishFetch, undefined);
        const result = yield* Fiber.join(start);
        assert.equal(result.outcome, change === "cancel" ? "cancelled" : "unavailable");
        const store = yield* Store.WorkflowRunStore;
        assert.isNull(yield* store.get("job-2"));
        assert.lengthOf(yield* h.starts, 1);
      }),
    ),
);

const recoverDelivery = Effect.fn(function* (h: Effect.Success<typeof harness>) {
  yield* h.complete;
  let current = (yield* Ref.get(h.currentThread))!;
  const apply = Effect.fn(function* (command: Parameters<typeof decidePromptQueueCommand>[1]) {
    const planned = yield* decidePromptQueueCommand(current, command, false);
    let state: OrchestrationReadModel = { ...createEmptyReadModel(NOW), threads: [current] };
    for (const event of planned)
      state = yield* projectEvent(state, { ...event, sequence: state.snapshotSequence + 1 });
    current = state.threads[0]!;
  });
  const queued = (yield* h.starts)[0]!;
  yield* apply({ ...queued, commandId: CommandId.make("queue-fixture"), threadId: current.id });
  current = {
    ...current,
    promptQueue: {
      ...current.promptQueue!,
      preparation: { ...current.promptQueue!.preparation!, state: "ready", settled: true },
      awaitingTurnId: null,
      admissions: [],
    },
  };
  yield* apply({
    type: "thread.prompt.claim",
    commandId: CommandId.make("uncertain-handoff"),
    threadId: current.id,
    messageId: MessageId.make("workflow:job-1:prompt"),
    expectedRevision: current.promptQueue!.entries[0]!.revision,
    expectedControlRevision: current.promptQueue!.revision,
    createdAt: NOW,
  });
  yield* apply({
    type: "thread.prompt.unknown",
    commandId: CommandId.make("restart-unknown"),
    threadId: current.id,
    attemptId: CommandId.make("uncertain-handoff"),
    detail: "Server restarted during delivery",
    createdAt: NOW,
  });
  current = { ...current, session: { ...current.session!, status: "stopped" } };
  yield* Ref.set(h.currentThread, current);
});

it.effect("rejects a VM workflow before reserving or starting machine work", () =>
  test(
    Effect.gen(function* () {
      const h = yield* harness;
      const runner = yield* h.newRunner;
      const start = request();
      const result = yield* runner.handle({
        ...start,
        control: {
          ...start.control,
          runtime: { kind: "vm", threadId: ThreadId.make("workflow-vm") },
          workflow: {
            ...workflow,
            definition: { ...workflow.definition, target: { kind: "vm", baseBranch: null } },
          },
        },
      });
      assert.equal(result.outcome, "unavailable");
      assert.isNull(yield* (yield* Store.WorkflowRunStore).get(start.jobId));
      assert.lengthOf(yield* h.starts, 0);
    }),
  ),
);

it.effect.each([
  {
    template: "fix({{issueKey}}): update",
    name: "Ship",
    error: /needs a run triggered by a Linear issue/u,
  },
  { template: "fix: {{workflowName}}", name: "A".repeat(100), error: /exceeds 100 characters/u },
])(
  "rejects a VM Push with an unusable commit subject before Agent work",
  ({ template, name, error }) =>
    test(
      Effect.gen(function* () {
        const h = yield* harness;
        const store = yield* Store.WorkflowRunStore;
        const { fence, binding, start } = yield* prepareVmWorkflow(h);
        yield* fence.activate(binding);
        const runner = yield* h.newRunner.pipe(
          Effect.provideService(
            WorkflowActions,
            WorkflowActions.of({
              available: Effect.succeed(true),
              vmAvailable: Effect.succeed(true),
              recover: () => Effect.die("No action should start"),
              execute: () => Effect.die("No action should start"),
            }),
          ),
        );
        assert(start.control.operation === "start");
        const result = yield* runner.handle({
          ...start,
          control: {
            ...start.control,
            workflow: {
              ...start.control.workflow,
              definition: {
                ...start.control.workflow.definition,
                name,
                steps: [
                  ...workflow.definition.steps,
                  {
                    id: "push",
                    kind: "action",
                    title: "Push branch",
                    action: "push",
                    commitSubject: template,
                  },
                ],
              },
            },
          },
        });
        assert.equal(result.outcome, "invalid_configuration");
        assert.match(result.detail!, error);
        assert.isNull(yield* store.get(start.jobId));
        assert.lengthOf(yield* h.starts, 0);
      }),
    ),
);

it.effect("durably cancels before acceptance and refuses a delayed Start after restart", () =>
  test(
    Effect.gen(function* () {
      const h = yield* harness;
      const scope = yield* Scope.make();
      const runner = yield* h.newRunner.pipe(Effect.provideService(Scope.Scope, scope));
      assert.strictEqual((yield* runner.handle(control("cancel"))).outcome, "cancelled");
      yield* Scope.close(scope, Exit.void);
      const recovered = yield* h.newRunner;
      assert.strictEqual((yield* recovered.handle(request())).outcome, "cancelled");
      assert.strictEqual((yield* recovered.handle(control("status"))).outcome, "cancelled");
      assert.strictEqual((yield* h.starts).length, 0);
      assert.isNull(yield* (yield* Store.WorkflowRunStore).get("job-1"));
      assert.isFalse(yield* (yield* Store.WorkflowRunStore).isExecuting());
      const mismatch = {
        ...control("cancel"),
        control: { ...control("cancel").control, repositoryId: "another-repo" },
      };
      assert.strictEqual((yield* recovered.handle(mismatch)).outcome, "conflict");
      assert.strictEqual((yield* recovered.handle(request())).outcome, "cancelled");
    }),
  ),
);

it.effect("retries a confirmed stop failure once and ignores old failure evidence", () =>
  test(
    Effect.gen(function* () {
      const h = yield* harness;
      const runner = yield* h.newRunner;
      yield* runner.handle(request());
      yield* h.complete;
      yield* Ref.update(h.currentThread, (current) => ({
        ...current!,
        session: { ...current!.session!, status: "running" as const },
      }));
      const initial = (yield* runner.handle(control("cancel"))).progress!;
      const stop = (yield* Ref.get(h.commands)).find(
        (command) => command.type === "thread.session.stop",
      )!;
      yield* Ref.update(h.currentThread, (current) => ({
        ...current!,
        activities: [
          ...current!.activities,
          {
            id: EventId.make("failed-stop"),
            kind: "provider.session.stop.failed",
            tone: "error" as const,
            summary: "Stop failed",
            turnId: null,
            createdAt: NOW,
            payload: { stopCommandId: stop.commandId, detail: "Provider could not stop" },
          },
        ],
      }));
      const failed = (yield* runner.handle(control("status"))).progress!;
      assert.isTrue(failed.retryableCancellation);
      assert.isTrue(yield* (yield* Store.WorkflowRunStore).isExecuting());
      assert.strictEqual(
        (yield* runner.handle(retryCancellation(initial.revision))).outcome,
        "conflict",
      );
      const response = retryCancellation(failed.revision);
      const retry = (yield* runner.handle(response)).progress!;
      assert.isFalse(retry.retryableCancellation);
      yield* runner.handle(response);
      yield* runner.handle(control("status"));
      const stops = (yield* Ref.get(h.commands)).filter(
        (command) => command.type === "thread.session.stop",
      );
      assert.strictEqual(stops.length, 2);
      assert.notStrictEqual(stops[0]!.commandId, stops[1]!.commandId);
      yield* Ref.update(h.currentThread, (current) => ({
        ...current!,
        session: { ...current!.session!, status: "stopped" as const },
      }));
      assert.strictEqual((yield* runner.handle(control("status"))).progress?.status, "cancelled");
      assert.isFalse(yield* (yield* Store.WorkflowRunStore).isExecuting());
    }),
  ),
);

it.effect(
  "offers an explicit cancellation retry after an accepted stop loses its worker on restart",
  () =>
    test(
      Effect.gen(function* () {
        const h = yield* harness;
        const scope = yield* Scope.make();
        const runner = yield* h.newRunner.pipe(Effect.provideService(Scope.Scope, scope));
        yield* runner.handle(request());
        yield* runner.handle(control("cancel"));
        yield* Scope.close(scope, Exit.void);
        const recovered = yield* h.newRunner;
        const progress = (yield* recovered.handle(control("status"))).progress!;
        assert.isTrue(progress.retryableCancellation);
        assert.include(progress.detail!, "restart");
        assert.strictEqual(
          (yield* Ref.get(h.commands)).filter((command) => command.type === "thread.session.stop")
            .length,
          1,
        );
        yield* recovered.handle(retryCancellation(progress.revision));
        assert.strictEqual(
          (yield* Ref.get(h.commands)).filter((command) => command.type === "thread.session.stop")
            .length,
          2,
        );
      }),
    ),
);

it.effect(
  "dismisses a recovered delivery handoff after stopping without another provider delivery",
  () =>
    test(
      Effect.gen(function* () {
        const h = yield* harness;
        const runner = yield* h.newRunner;
        yield* runner.handle(request());
        yield* recoverDelivery(h);
        assert.isNotNull((yield* Ref.get(h.currentThread))!.promptQueue!.handoff);
        assert.strictEqual((yield* runner.handle(control("cancel"))).progress?.status, "cancelled");
        const savedThread = (yield* Ref.get(h.currentThread))!;
        assert.isNull(savedThread.promptQueue!.handoff);
        assert.isNull(savedThread.promptQueue!.awaitingTurnId);
        assert.isFalse(savedThread.promptQueue!.enabled);
        assert.strictEqual((yield* h.starts).length, 1);
        assert.isFalse(yield* (yield* Store.WorkflowRunStore).isExecuting());
      }),
    ),
);

for (const boundary of ["before_dismiss", "after_dismiss"] as const) {
  it.effect(`recovers queue dismissal ${boundary} without repeating delivery or dismissal`, () =>
    test(
      Effect.gen(function* () {
        const h = yield* harness;
        const scope = yield* Scope.make();
        const runner = yield* h.newRunner.pipe(Effect.provideService(Scope.Scope, scope));
        yield* runner.handle(request());
        yield* recoverDelivery(h);
        yield* Ref.set(h.dismissalMode, boundary);
        yield* runner.handle(control("cancel")).pipe(Effect.flip);
        const store = yield* Store.WorkflowRunStore;
        const saved = (yield* store.get("job-1"))!;
        assert.isNotNull(saved.pendingQueueDismissal);
        assert.isTrue(yield* store.isExecuting());
        yield* Scope.close(scope, Exit.void);
        yield* Ref.set(h.dismissalMode, "normal");
        const recovered = yield* h.newRunner;
        assert.strictEqual(
          (yield* recovered.handle(control("status"))).progress?.status,
          "cancelled",
        );
        const dismissals = (yield* Ref.get(h.commands)).filter(
          (command) => command.type === "thread.queue.resolve",
        );
        assert.strictEqual(dismissals.length, 1);
        assert.strictEqual(dismissals[0]!.commandId, saved.pendingQueueDismissal!.commandId);
        assert.strictEqual((yield* h.starts).length, 1);
        assert.isFalse(yield* store.isExecuting());
        assert.isNull((yield* store.get("job-1"))!.pendingQueueDismissal);
      }),
    ),
  );
}

it.effect("rechecks a changed queue revision before dismissing recovered delivery", () =>
  test(
    Effect.gen(function* () {
      const h = yield* harness;
      const runner = yield* h.newRunner;
      yield* runner.handle(request());
      yield* recoverDelivery(h);
      yield* Ref.set(h.dismissalMode, "change_revision");
      const pending = (yield* runner.handle(control("cancel"))).progress!;
      assert.strictEqual(pending.status, "cancelling");
      assert.isFalse(pending.retryableCancellation);
      assert.isTrue(yield* (yield* Store.WorkflowRunStore).isExecuting());
      assert.strictEqual((yield* runner.handle(control("status"))).progress?.status, "cancelled");
      const dismissals = (yield* Ref.get(h.commands)).filter(
        (command) => command.type === "thread.queue.resolve",
      );
      assert.strictEqual(dismissals.length, 2);
      assert.notStrictEqual(dismissals[0]!.commandId, dismissals[1]!.commandId);
      assert.strictEqual((yield* h.starts).length, 1);
      assert.isFalse(yield* (yield* Store.WorkflowRunStore).isExecuting());
    }),
  ),
);

it.effect("requires explicit retry after dismissal rejection at the same queue revision", () =>
  test(
    Effect.gen(function* () {
      const h = yield* harness;
      const runner = yield* h.newRunner;
      yield* runner.handle(request());
      yield* recoverDelivery(h);
      yield* Ref.set(h.dismissalMode, "reject_dismiss");
      const rejected = (yield* runner.handle(control("cancel"))).progress!;
      assert.isTrue(rejected.retryableCancellation);
      yield* Ref.set(h.dismissalMode, "normal");
      yield* runner.handle(control("status"));
      yield* runner.handle(control("cancel"));
      assert.strictEqual(
        (yield* Ref.get(h.commands)).filter((command) => command.type === "thread.queue.resolve")
          .length,
        1,
      );
      assert.isTrue(yield* (yield* Store.WorkflowRunStore).isExecuting());
      assert.strictEqual(
        (yield* runner.handle(retryCancellation(rejected.revision))).progress?.status,
        "cancelled",
      );
      const dismissals = (yield* Ref.get(h.commands)).filter(
        (command) => command.type === "thread.queue.resolve",
      );
      assert.strictEqual(dismissals.length, 2);
      assert.notStrictEqual(dismissals[0]!.commandId, dismissals[1]!.commandId);
      assert.strictEqual((yield* h.starts).length, 1);
    }),
  ),
);

it.effect(
  "does not dismiss uncertain delivery while provider or setup stopping is unconfirmed",
  () =>
    test(
      Effect.gen(function* () {
        const h = yield* harness;
        const runner = yield* h.newRunner;
        yield* runner.handle(request());
        yield* recoverDelivery(h);
        yield* Ref.update(h.currentThread, (current) => ({
          ...current!,
          session: { ...current!.session!, status: "running" as const },
        }));
        assert.strictEqual(
          (yield* runner.handle(control("cancel"))).progress?.status,
          "cancelling",
        );
        assert.isFalse(
          (yield* Ref.get(h.commands)).some((command) => command.type === "thread.queue.resolve"),
        );
        yield* Ref.update(h.currentThread, (current) => ({
          ...current!,
          session: { ...current!.session!, status: "stopped" as const },
          promptQueue: {
            ...current!.promptQueue!,
            preparation: {
              ...current!.promptQueue!.preparation!,
              state: "failed" as const,
              settled: false,
            },
          },
        }));
        assert.strictEqual(
          (yield* runner.handle(control("status"))).progress?.status,
          "cancelling",
        );
        assert.isFalse(
          (yield* Ref.get(h.commands)).some((command) => command.type === "thread.queue.resolve"),
        );
        assert.isTrue(yield* (yield* Store.WorkflowRunStore).isExecuting());
        yield* Ref.update(h.currentThread, (current) => ({
          ...current!,
          promptQueue: {
            ...current!.promptQueue!,
            preparation: { ...current!.promptQueue!.preparation!, settled: true },
          },
        }));
        assert.strictEqual((yield* runner.handle(control("status"))).progress?.status, "cancelled");
        assert.strictEqual((yield* h.starts).length, 1);
        assert.isFalse(yield* (yield* Store.WorkflowRunStore).isExecuting());
      }),
    ),
);

it.effect("atomically chooses acceptance or a cancellation fence and preserves accepted runs", () =>
  test(
    Effect.gen(function* () {
      const h = yield* harness;
      const runner = yield* h.newRunner;
      yield* runner.handle(request());
      const store = yield* Store.WorkflowRunStore;
      const accepted = (yield* store.get("job-1"))!;
      const [acceptance, cancellation] = yield* Effect.all(
        [
          store.tryAccept({
            ...accepted,
            jobId: "raced-job",
            executionReserved: false,
            progress: { ...accepted.progress, threadId: ThreadId.make("workflow:raced-job:agent") },
          }),
          store.cancelBeforeAcceptance({
            jobId: "raced-job",
            organizationId: "org-1",
            repositoryId: "repo-1",
            projectId: PROJECT,
            repositoryCanonicalKey: request().repositoryCanonicalKey,
            createdAt: NOW,
          }),
        ],
        { concurrency: "unbounded" },
      );
      assert.strictEqual(acceptance, cancellation.run !== null);
      assert.strictEqual(acceptance, cancellation.cancellation === null);
      assert.strictEqual((yield* store.get("raced-job")) !== null, acceptance);
      assert.strictEqual((yield* store.getCancellation("raced-job")) === null, acceptance);
      const existing = yield* store.cancelBeforeAcceptance({
        jobId: "job-1",
        organizationId: "org-1",
        repositoryId: "repo-1",
        projectId: PROJECT,
        repositoryCanonicalKey: request().repositoryCanonicalKey,
        createdAt: NOW,
      });
      assert.isNotNull(existing.run);
      assert.isNull(existing.cancellation);
    }),
  ),
);

function approvalRequested(
  threadId: ThreadId,
  requestId: string,
  requestType: string,
): OrchestrationEvent {
  return {
    type: "thread.activity-appended",
    sequence: 1,
    eventId: EventId.make(`approval-event:${requestId}`),
    aggregateKind: "thread",
    aggregateId: threadId,
    occurredAt: NOW,
    commandId: null,
    causationEventId: null,
    correlationId: null,
    metadata: {},
    payload: {
      threadId,
      activity: {
        id: EventId.make(`approval:${requestId}`),
        kind: "approval.requested",
        tone: "approval",
        summary: "Run tests",
        turnId: null,
        createdAt: NOW,
        payload: { requestId, requestType, detail: "pnpm test" },
      },
    },
  };
}

it.effect(
  "consults with the frozen job context in the worktree prepared after supervisor attachment",
  () =>
    test(
      Effect.gen(function* () {
        const h = yield* harness;
        const runner = yield* h.newRunner;
        yield* runner.handle(request());
        const current = (yield* Ref.get(h.currentThread))!;
        yield* Ref.set(h.currentThread, { ...current, worktreePath: "/jobs/job-1" });
        yield* h.emit(approvalRequested(current.id, "approval-1", "command_execution_approval"));
        const consultation = yield* Queue.take(h.modelCalls);
        assert.strictEqual(consultation.cwd, "/jobs/job-1");
        assert.strictEqual(
          consultation.stepInstruction,
          workflow.definition.steps.find((step) => step.kind === "agent")!.instruction,
        );
        assert.strictEqual(consultation.jobContext, request().instruction);
        assert.include(consultation.reviewConstraint!, "human review");
      }),
    ),
);

it.effect("accepts a job once, bounds bursts, and freezes its definition", () =>
  test(
    Effect.gen(function* () {
      const h = yield* harness;
      const runner = yield* h.newRunner;
      const first = yield* runner.handle(request());
      assert.strictEqual(first.progress?.status, "preparing");
      const changed = {
        ...request(),
        control: {
          ...request().control,
          operation: "start" as const,
          workflow: {
            ...workflow,
            revision: 2,
            definition: { ...workflow.definition, name: "Edited after offer" },
          },
        },
      };
      yield* runner.handle(changed);
      const burst = yield* Effect.forEach(
        ["job-2", "job-3", "job-4"],
        (id) => runner.handle(request(id)),
        { concurrency: "unbounded" },
      );
      assert.isTrue(burst.every((result) => result.outcome === "busy"));
      assert.strictEqual((yield* h.starts).length, 1);
      assert.strictEqual(
        (yield* (yield* Store.WorkflowRunStore).get("job-1"))?.workflow.definition.name,
        workflow.definition.name,
      );
    }),
  ),
);

it.effect.each(["launchpad", "launchpad-job", "t3-job"] as const)(
  "recovers accepted work on the %s branch without another prompt",
  (prefix) =>
    test(
      Effect.gen(function* () {
        const h = yield* harness;
        const scope = yield* Scope.make();
        const first = yield* h.newRunner.pipe(Effect.provideService(Scope.Scope, scope));
        yield* first.handle(request());
        assert.equal((yield* h.starts)[0]?.bootstrap?.prepareWorktree?.branch, "launchpad/job-1");
        yield* Scope.close(scope, Exit.void);
        if (prefix !== "launchpad") {
          const store = yield* Store.WorkflowRunStore;
          const { jobBranchPrefix: _prefix, ...accepted } = (yield* store.get("job-1"))!;
          yield* store.save(
            prefix === "t3-job" ? accepted : { ...accepted, jobBranchPrefix: prefix },
          );
          const branch = `${prefix}/job-1`;
          yield* Ref.set(h.branch, branch);
          yield* Ref.update(h.currentThread, (value) => ({ ...value!, branch }));
        }
        const restarted = yield* h.newRunner;
        yield* h.complete;
        yield* Ref.update(h.currentThread, (value) => ({
          ...value!,
          promptQueue: { ...value!.promptQueue!, finalizedTurnId: null },
        }));
        assert.strictEqual(
          (yield* restarted.handle(control("status"))).progress?.status,
          "running",
        );
        yield* h.complete;
        assert.strictEqual(
          (yield* restarted.handle(control("status"))).progress?.status,
          "awaiting_review",
        );
        assert.strictEqual((yield* h.starts).length, 1);
      }),
    ),
);

it.effect.each([
  "ready",
  "previous-turn",
  "restart",
  "ready-only",
  "late-confirmation",
  "skipped-ready",
  "missing",
  "failed",
  "failed-ready",
  "interrupted-ready",
  "mixed-read",
  "prior-generation",
  "previously-paused",
  "requested-hold",
  "manual-hold",
  "unrelated-pause",
  "branch-changed",
  "resolved",
  "legacy",
  "legacy-failed",
  "legacy-disabled",
  "legacy-retained-admission",
  "legacy-resolved",
] as const)(
  "reconciles the durable prompt after queue finalization clears its admission (%s)",
  (scenario) =>
    test(
      Effect.gen(function* () {
        const h = yield* harness;
        const scope = yield* Scope.make();
        let runner = yield* h.newRunner.pipe(Effect.provideService(Scope.Scope, scope));
        yield* runner.handle(request());
        let current = (yield* Ref.get(h.currentThread))!;
        const history: OrchestrationEvent[] = [];
        const apply = Effect.fnUntraced(function* (
          command: Parameters<typeof decidePromptQueueCommand>[1],
        ) {
          const planned = yield* decidePromptQueueCommand(current, command, false);
          let state: OrchestrationReadModel = { ...createEmptyReadModel(NOW), threads: [current] };
          for (const event of planned) {
            const stored: OrchestrationEvent = { ...event, sequence: history.length + 1 };
            const legacyEvent =
              scenario.startsWith("legacy") && stored.type === "thread.prompt-queue-changed"
                ? { ...stored, payload: { ...stored.payload, finalization: undefined } }
                : stored;
            history.push(legacyEvent);
            state = yield* projectEvent(state, legacyEvent);
          }
          current = state.threads[0]!;
        });
        const prompt = (yield* h.starts)[0]!;
        const promptId =
          scenario === "prior-generation"
            ? MessageId.make("workflow:job-1:step:agent:1:prompt")
            : prompt.message.messageId;
        yield* apply({
          ...prompt,
          commandId: CommandId.make("finalization-fixture-enqueue"),
          message: { ...prompt.message, messageId: promptId },
        });
        current = {
          ...current,
          branch: "launchpad/job-1",
          worktreePath: "/jobs/job-1",
          promptQueue: {
            ...current.promptQueue!,
            preparation: { ...current.promptQueue!.preparation!, state: "ready", settled: true },
          },
        };
        const attemptId = CommandId.make("finalization-fixture-claim");
        const turnId = TurnId.make("finalized-agent-turn");
        yield* apply({
          type: "thread.prompt.claim",
          commandId: attemptId,
          threadId: current.id,
          messageId: promptId,
          expectedRevision: current.promptQueue!.entries[0]!.revision,
          expectedControlRevision: current.promptQueue!.revision,
          createdAt: NOW,
        });
        yield* apply({
          type: "thread.prompt.admit",
          commandId: CommandId.make("finalization-fixture-admit"),
          threadId: current.id,
          attemptId,
          turnId,
          evidence: "provider-ack",
          createdAt: NOW,
        });
        const result = completed(current);
        if (scenario === "previous-turn") {
          current = {
            ...current,
            latestTurn: { ...result.latestTurn!, state: "error" },
            session: { ...result.session!, status: "error" },
          };
        }
        yield* Ref.set(h.currentThread, current);
        assert.equal(
          (yield* runner.handle(control("status"))).progress?.status,
          scenario === "prior-generation" ? "preparing" : "running",
        );
        const store = yield* Store.WorkflowRunStore;
        const admission = current.promptQueue!.admissions[0]!;
        assert.isTrue((yield* store.get("job-1"))?.executionReserved);
        current = {
          ...current,
          latestTurn: {
            ...result.latestTurn!,
            turnId,
            state: scenario === "restart" ? "error" : "completed",
          },
          checkpoints:
            scenario === "missing"
              ? []
              : [
                  {
                    ...result.checkpoints[0]!,
                    turnId,
                    status: scenario === "failed" ? "error" : "ready",
                  },
                ],
        };
        if (scenario === "ready-only" || scenario === "late-confirmation") {
          yield* Ref.set(h.currentThread, current);
          assert.equal((yield* runner.handle(control("status"))).progress?.status, "running");
          yield* apply({
            type: "thread.prompt.unknown",
            commandId: CommandId.make("finalization-fixture-unknown"),
            threadId: current.id,
            attemptId,
            detail: "Restart interrupted provider delivery",
            createdAt: NOW,
          });
          yield* Ref.set(h.currentThread, current);
          const uncertain = (yield* runner.handle(control("status"))).progress;
          assert.equal(uncertain?.status, "paused");
          assert.include(uncertain?.detail, "Prompt delivery could not be confirmed");
          assert.isTrue((yield* store.get("job-1"))?.executionReserved);
          assert.lengthOf(yield* h.starts, 1);
          if (scenario === "ready-only") return;
        }
        if (scenario === "legacy-disabled") {
          yield* apply({
            type: "thread.queue.pause",
            commandId: CommandId.make("finalization-fixture-pause"),
            threadId: current.id,
            createdAt: NOW,
          });
        }
        const resolved = scenario === "resolved" || scenario === "legacy-resolved";
        if (resolved) {
          current = {
            ...current,
            promptQueue: {
              ...current.promptQueue!,
              pauseReason: { code: "delivery-unknown", detail: "Test uncertain delivery" },
            },
          };
          yield* apply({
            type: "thread.queue.resolve",
            commandId: CommandId.make("finalization-fixture-resolve"),
            threadId: current.id,
            resolution: "dismiss",
            expectedRevision: current.promptQueue!.revision,
            createdAt: NOW,
          });
        } else {
          yield* apply({
            type: "thread.queue.finalize",
            commandId: CommandId.make("finalization-fixture-finalize"),
            threadId: current.id,
            turnId,
            outcome:
              scenario === "interrupted-ready" || scenario === "legacy-disabled"
                ? "interrupted"
                : scenario === "legacy-failed"
                  ? "failed"
                  : "completed",
            checkpoint:
              scenario === "missing" || scenario === "failed" || scenario === "failed-ready"
                ? "error"
                : scenario === "skipped-ready"
                  ? "skipped"
                  : "ready",
            createdAt: NOW,
          });
        }
        assert.isEmpty(current.promptQueue!.admissions);
        assert.equal(current.messages.find(({ id }) => id === promptId)?.turnId, turnId);
        if (scenario === "legacy-disabled") {
          const finalize = history.at(-1);
          assert.equal(current.promptQueue?.enabled, false);
          assert.equal(finalize?.type, "thread.prompt-queue-changed");
          assert.isUndefined(
            finalize?.type === "thread.prompt-queue-changed" && finalize.payload.control,
          );
        }
        if (scenario === "legacy-retained-admission") {
          current = {
            ...current,
            messages: current.messages.filter(({ id }) => id !== promptId),
            promptQueue: { ...current.promptQueue!, admissions: [admission] },
          };
        }
        if (scenario.startsWith("legacy")) {
          const sql = yield* SqlClient.SqlClient;
          const encodePayload = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
          const preceding = scenario === "legacy" ? 1_100 : 0;
          if (preceding) {
            const payload = yield* encodePayload({ threadId: current.id, updatedAt: NOW });
            yield* sql`WITH RECURSIVE indices(n) AS (
              SELECT 1 UNION ALL SELECT n + 1 FROM indices WHERE n < ${preceding}
            ) INSERT INTO orchestration_events (
              event_id, aggregate_kind, stream_id, stream_version, event_type, occurred_at,
              actor_kind, payload_json, metadata_json
            ) SELECT 'previous-event-' || n, 'thread', ${current.id}, n,
              'thread.prompt-queue-changed', ${NOW}, 'server', ${payload}, '{}' FROM indices`;
          }
          for (const event of history) {
            const payload = yield* encodePayload(event.payload);
            yield* sql`INSERT INTO orchestration_events (
              event_id, aggregate_kind, stream_id, stream_version, event_type, occurred_at,
              command_id, actor_kind, payload_json, metadata_json
            ) VALUES (${event.eventId}, 'thread', ${current.id}, ${preceding + event.sequence},
              ${event.type}, ${NOW}, ${event.commandId}, 'server', ${payload}, '{}')`;
          }
        }
        const savedPause = [
          "previously-paused",
          "requested-hold",
          "manual-hold",
          "unrelated-pause",
        ].includes(scenario);
        if (savedPause) {
          const run = (yield* store.get("job-1"))!;
          yield* store.save({
            ...run,
            ...(scenario === "requested-hold"
              ? { manualPause: { state: "requested", promptId } as const }
              : scenario === "manual-hold"
                ? { manualPause: { state: "paused", promptId: null } as const }
                : {}),
            progress: {
              ...run.progress,
              status: "paused",
              detail:
                scenario === "unrelated-pause"
                  ? "Setup needs attention"
                  : "The admitted turn could not be reconciled. Cancel this job before starting again.",
            },
          });
        }
        if (scenario === "branch-changed") yield* Ref.set(h.branch, "different-branch");
        yield* Ref.set(h.currentThread, current);
        if (scenario === "restart") {
          yield* Scope.close(scope, Exit.void);
          runner = yield* h.newRunner;
        }
        if (scenario === "mixed-read") {
          // The queue can finalize between reading checkpoint rows and reading the queue.
          yield* Ref.set(h.nextThreadRead, { ...current, checkpoints: [] });
        }
        const progress = (yield* runner.handle(control("status"))).progress!;
        if (scenario === "missing" || scenario === "failed" || scenario === "failed-ready") {
          assert.equal(progress.status, "paused");
          assert.include(progress.detail!, "The result checkpoint could not be saved");
          assert.isNull(progress.checkpoint);
        } else if (scenario === "legacy-failed" || scenario === "interrupted-ready") {
          assert.equal(progress.status, "paused");
          assert.include(progress.detail!, "The agent turn stopped without a complete result");
          assert.isNull(progress.checkpoint);
        } else if (resolved || scenario === "legacy-disabled") {
          assert.equal(progress.status, "paused");
          assert.include(
            progress.detail!,
            "The admitted turn was resolved without a confirmed result",
          );
          assert.isNull(progress.checkpoint);
        } else if (scenario === "prior-generation") {
          assert.equal(progress.status, "preparing");
          assert.isNull(progress.checkpoint);
        } else if (["manual-hold", "unrelated-pause", "branch-changed"].includes(scenario)) {
          assert.equal(progress.status, "paused");
        } else {
          if (scenario === "requested-hold") assert.equal(progress.status, "paused");
          assert.equal(progress.underlyingStatus, "awaiting_review");
          assert.equal(
            progress.checkpoint && "turnId" in progress.checkpoint && progress.checkpoint.turnId,
            turnId,
          );
        }
        const run = (yield* store.get("job-1"))!;
        assert.equal(run.executionReserved, run.progress.status !== "awaiting_review");
        if (scenario === "requested-hold") assert.equal(run.manualPause?.state, "paused");
        assert.equal(
          (yield* runner.handle(control("status"))).progress?.revision,
          progress.revision,
        );
        assert.lengthOf(yield* h.starts, 1);
      }),
    ),
);

it.effect(
  "requires the current checkpoint and unchanged files/head before idempotent approval",
  () =>
    test(
      Effect.gen(function* () {
        const h = yield* harness;
        const runner = yield* h.newRunner;
        yield* runner.handle(request());
        yield* h.complete;
        let review = (yield* runner.handle(control("status"))).progress!;
        const stale = {
          ...approve(review),
          control: {
            ...approve(review).control,
            operation: "approve" as const,
            expectedRevision: 0,
            checkpointId: "old",
          },
        };
        assert.strictEqual((yield* runner.handle(stale)).outcome, "conflict");
        for (const change of ["files", "head", "during-capture"]) {
          yield* Ref.set(h.workspaceTree, change === "files" ? "changed-tree" : "prepared-tree");
          yield* Ref.set(h.head, change === "head" ? "changed-head" : "base-sha");
          yield* Ref.set(h.headAfterCapture, change === "during-capture" ? "changed-head" : null);
          const refused = yield* settleResponse(h, runner, approve(review));
          assert.equal(refused.progress?.status, "awaiting_review");
          assert.include(refused.progress?.detail ?? "", "changed");
          review = refused.progress!;
        }
        yield* Ref.set(h.head, "base-sha");
        yield* Ref.set(h.headAfterCapture, null);
        const response = approve(review);
        assert.strictEqual((yield* settleResponse(h, runner, response)).progress?.status, "done");
        assert.strictEqual((yield* runner.handle(response)).progress?.status, "done");
        assert.strictEqual((yield* runner.handle(control("cancel"))).progress?.status, "done");
      }),
    ),
);

it.effect("keeps cancellation pending until setup and provider stop are acknowledged", () =>
  test(
    Effect.gen(function* () {
      const h = yield* harness;
      const runner = yield* h.newRunner;
      yield* runner.handle(request());
      assert.strictEqual((yield* runner.handle(control("cancel"))).progress?.status, "cancelling");
      yield* Ref.update(h.currentThread, (value) => ({
        ...value!,
        promptQueue: {
          ...value!.promptQueue!,
          preparation: {
            ...value!.promptQueue!.preparation!,
            state: "failed" as const,
            settled: false,
          },
        },
      }));
      assert.strictEqual((yield* runner.handle(control("status"))).progress?.status, "cancelling");
      yield* Ref.update(h.currentThread, (value) => ({
        ...value!,
        promptQueue: {
          ...value!.promptQueue!,
          preparation: { ...value!.promptQueue!.preparation!, settled: true },
        },
      }));
      assert.strictEqual((yield* runner.handle(control("status"))).progress?.status, "cancelled");
      yield* h.complete;
      assert.strictEqual((yield* runner.handle(control("status"))).progress?.status, "cancelled");
      assert.strictEqual((yield* h.starts).length, 1);
    }),
  ),
);

it.effect(
  "pauses failed preparation, retries explicitly, and protects the owned thread/worktree",
  () =>
    test(
      Effect.gen(function* () {
        const h = yield* harness;
        const runner = yield* h.newRunner;
        yield* runner.handle(request());
        yield* Ref.update(h.currentThread, (value) => ({
          ...value!,
          worktreePath: "/jobs/job-1",
          promptQueue: {
            ...value!.promptQueue!,
            preparation: {
              ...value!.promptQueue!.preparation!,
              state: "failed" as const,
              settled: true,
              failure: { reason: "interrupted" as const, detail: "Setup was interrupted" },
            },
          },
        }));
        const paused = (yield* runner.handle(control("status"))).progress!;
        assert.strictEqual(paused.status, "paused");
        const store = yield* Store.WorkflowRunStore;
        assert.isTrue(
          Option.isSome(
            yield* store
              .requireCommand({
                type: "thread.session.stop",
                commandId: CommandId.make("external-stop"),
                threadId: ThreadId.make("workflow:job-1:agent"),
                createdAt: NOW,
              })
              .pipe(Effect.flip, Effect.option),
          ),
        );
        assert.isTrue(
          Option.isSome(
            yield* store.requireWorkspace("/jobs/job-1").pipe(Effect.flip, Effect.option),
          ),
        );
        assert.strictEqual(
          (yield* runner.handle(retryRequest(paused.revision))).progress?.status,
          "preparing",
        );
        assert.strictEqual((yield* h.starts).length, 1);
        assert.strictEqual(
          (yield* Ref.get(h.commands)).filter(
            (command) => command.type === "thread.preparation.retry",
          ).length,
          1,
        );
      }),
    ),
);

for (const boundary of ["before_retry", "after_retry"] as const) {
  it.effect(`recovers preparation retry ${boundary} without duplicate delivery`, () =>
    test(
      Effect.gen(function* () {
        const h = yield* harness;
        const scope = yield* Scope.make();
        const runner = yield* h.newRunner.pipe(Effect.provideService(Scope.Scope, scope));
        yield* runner.handle(request());
        yield* h.failPreparation;
        const paused = (yield* runner.handle(control("status"))).progress!;
        yield* Ref.set(h.retryMode, boundary);
        yield* runner.handle(retryRequest(paused.revision)).pipe(Effect.flip);
        const store = yield* Store.WorkflowRunStore;
        const saved = (yield* store.get("job-1"))!;
        assert.strictEqual(saved.progress.status, "preparing");
        assert.isNotNull(saved.pendingPreparationRetry);
        assert.isTrue(yield* store.isExecuting());
        yield* Scope.close(scope, Exit.void);
        yield* Ref.set(h.retryMode, "normal");
        if (boundary === "after_retry") yield* h.complete;
        const restarted = yield* h.newRunner;
        const recovered = (yield* restarted.handle(control("status"))).progress!;
        assert.strictEqual(
          recovered.status,
          boundary === "after_retry" ? "awaiting_review" : "preparing",
        );
        assert.isNull((yield* store.get("job-1"))!.pendingPreparationRetry);
        const retries = (yield* Ref.get(h.commands)).filter(
          (cmd) => cmd.type === "thread.preparation.retry",
        );
        assert.strictEqual(retries.length, 1);
        assert.strictEqual(retries[0]!.commandId, saved.pendingPreparationRetry!.commandId);
        assert.strictEqual((yield* h.starts).length, 1);
        if (boundary === "after_retry") assert.isFalse(yield* store.isExecuting());
      }),
    ),
  );
}

it.effect("uses a fresh retry identity after durable rejection", () =>
  test(
    Effect.gen(function* () {
      const h = yield* harness;
      const runner = yield* h.newRunner;
      yield* runner.handle(request());
      yield* h.failPreparation;
      const paused = (yield* runner.handle(control("status"))).progress!;
      yield* Ref.set(h.retryMode, "reject_retry");
      const rejected = (yield* runner.handle(retryRequest(paused.revision))).progress!;
      assert.strictEqual(rejected.status, "paused");
      assert.include(rejected.detail!, "Preparation changed");
      assert.isTrue(rejected.retryablePreparation);
      assert.isNull((yield* (yield* Store.WorkflowRunStore).get("job-1"))!.pendingPreparationRetry);
      yield* Ref.set(h.retryMode, "normal");
      assert.strictEqual(
        (yield* runner.handle(retryRequest(rejected.revision))).progress?.status,
        "preparing",
      );
      const retries = (yield* Ref.get(h.commands)).filter(
        (cmd) => cmd.type === "thread.preparation.retry",
      );
      assert.strictEqual(retries.length, 2);
      assert.notStrictEqual(retries[0]!.commandId, retries[1]!.commandId);
    }),
  ),
);

it.effect("fences redelivered retry after the accepted preparation fails again", () =>
  test(
    Effect.gen(function* () {
      const h = yield* harness;
      const runner = yield* h.newRunner;
      yield* runner.handle(request());
      yield* h.failPreparation;
      const paused = (yield* runner.handle(control("status"))).progress!;
      const response = retryRequest(paused.revision);
      yield* Ref.set(h.retryMode, "after_retry");
      yield* runner.handle(response).pipe(Effect.flip);
      yield* h.failPreparation;
      yield* Ref.set(h.retryMode, "normal");
      const repeated = yield* runner.handle(response);
      assert.strictEqual(repeated.outcome, "conflict");
      assert.strictEqual(repeated.progress?.status, "paused");
      assert.strictEqual(
        (yield* Ref.get(h.commands)).filter((cmd) => cmd.type === "thread.preparation.retry")
          .length,
        1,
      );
      assert.strictEqual(
        (yield* runner.handle(retryRequest(repeated.progress!.revision))).progress?.status,
        "preparing",
      );
      assert.strictEqual(
        (yield* Ref.get(h.commands)).filter((cmd) => cmd.type === "thread.preparation.retry")
          .length,
        2,
      );
    }),
  ),
);

it.effect("cancels an undispatched retry before reconciliation can deliver it", () =>
  test(
    Effect.gen(function* () {
      const h = yield* harness;
      const runner = yield* h.newRunner;
      yield* runner.handle(request());
      yield* h.failPreparation;
      const paused = (yield* runner.handle(control("status"))).progress!;
      yield* Ref.set(h.retryMode, "before_retry");
      yield* runner.handle(retryRequest(paused.revision)).pipe(Effect.flip);
      yield* Ref.set(h.retryMode, "normal");
      assert.strictEqual((yield* runner.handle(control("cancel"))).progress?.status, "cancelled");
      const store = yield* Store.WorkflowRunStore;
      assert.isNull((yield* store.get("job-1"))!.pendingPreparationRetry);
      assert.isFalse(yield* store.isExecuting());
      assert.strictEqual(
        (yield* Ref.get(h.commands)).filter((cmd) => cmd.type === "thread.preparation.retry")
          .length,
        0,
      );
      assert.strictEqual((yield* runner.handle(request("job-2"))).outcome, "accepted");
    }),
  ),
);

it.effect("keeps cancellation reserved until an accepted retry acknowledges setup settlement", () =>
  test(
    Effect.gen(function* () {
      const h = yield* harness;
      const runner = yield* h.newRunner;
      yield* runner.handle(request());
      yield* h.failPreparation;
      const paused = (yield* runner.handle(control("status"))).progress!;
      yield* Ref.set(h.retryMode, "after_retry");
      yield* runner.handle(retryRequest(paused.revision)).pipe(Effect.flip);
      const store = yield* Store.WorkflowRunStore;
      const cancelling = yield* runner.handle(control("cancel"));
      assert.strictEqual(cancelling.progress?.status, "cancelling");
      assert.strictEqual(
        (yield* runner.handle(control("cancel"))).progress?.revision,
        cancelling.progress!.revision,
      );
      assert.isTrue(yield* store.isExecuting());
      assert.isNull((yield* store.get("job-1"))!.pendingPreparationRetry);
      yield* Ref.update(h.currentThread, (value) => ({
        ...value!,
        promptQueue: {
          ...value!.promptQueue!,
          preparation: {
            ...value!.promptQueue!.preparation!,
            state: "failed" as const,
            settled: true,
          },
        },
      }));
      assert.strictEqual((yield* runner.handle(control("status"))).progress?.status, "cancelled");
      assert.isFalse(yield* store.isExecuting());
      assert.strictEqual(
        (yield* Ref.get(h.commands)).filter((cmd) => cmd.type === "thread.preparation.retry")
          .length,
        1,
      );
      assert.strictEqual((yield* runner.handle(retryRequest(paused.revision))).outcome, "conflict");
    }),
  ),
);

it.effect(
  "releases automatic capacity at review and rejects aliased workspace/thread creation",
  () =>
    test(
      Effect.gen(function* () {
        const h = yield* harness;
        const runner = yield* h.newRunner;
        yield* runner.handle(request());
        yield* h.complete;
        assert.strictEqual(
          (yield* runner.handle(control("status"))).progress?.status,
          "awaiting_review",
        );
        const store = yield* Store.WorkflowRunStore;
        assert.isFalse(yield* store.isExecuting());
        assert.isTrue(
          Option.isSome(
            yield* store
              .requireWorkspace("/jobs/job-1/../job-1/subdir")
              .pipe(Effect.flip, Effect.option),
          ),
        );
        const create: OrchestrationCommand = {
          type: "thread.create",
          commandId: CommandId.make("external-create"),
          threadId: ThreadId.make("other-thread"),
          projectId: PROJECT,
          title: "Bypass",
          modelSelection: MODEL,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: "launchpad/job-1",
          worktreePath: "/jobs/job-1",
          createdAt: NOW,
        };
        assert.isTrue(
          Option.isSome(yield* store.requireCommand(create).pipe(Effect.flip, Effect.option)),
        );
        assert.strictEqual(
          (yield* runner.handle(control("cancel"))).progress?.status,
          "cancelling",
        );
        assert.isFalse(yield* store.isExecuting());
        assert.strictEqual((yield* runner.handle(request("job-2"))).outcome, "accepted");
      }),
    ),
);

it.effect("recovers a persisted cancellation intent before its stop command was sent", () =>
  test(
    Effect.gen(function* () {
      const h = yield* harness;
      const first = yield* h.newRunner;
      yield* first.handle(request());
      const store = yield* Store.WorkflowRunStore;
      const saved = (yield* store.get("job-1"))!;
      yield* store.save({ ...saved, progress: { ...saved.progress, status: "cancelling" } });
      const recovered = yield* h.newRunner;
      yield* recovered.handle(control("status"));
      assert.strictEqual(
        (yield* Ref.get(h.commands)).filter((command) => command.type === "thread.session.stop")
          .length,
        1,
      );
      assert.strictEqual((yield* h.starts).length, 1);
    }),
  ),
);

it.effect("cancels a reserved job before its thread was created without dispatching work", () =>
  test(
    Effect.gen(function* () {
      const h = yield* harness;
      const runner = yield* h.newRunner;
      yield* runner.handle(request());
      const store = yield* Store.WorkflowRunStore;
      const saved = (yield* store.get("job-1"))!;
      yield* store.save({ ...saved, promptDispatched: false });
      yield* Ref.set(h.currentThread, null);
      const count = (yield* Ref.get(h.commands)).length;
      const cancelled = yield* runner.handle(control("cancel"));
      assert.strictEqual(cancelled.progress?.status, "cancelled");
      assert.include(cancelled.progress!.detail!, "before the agent started");
      assert.isFalse(yield* store.isExecuting());
      assert.strictEqual((yield* Ref.get(h.commands)).length, count);
    }),
  ),
);

it.effect("persists one execution reservation per environment and frees it at review", () =>
  test(
    Effect.gen(function* () {
      const h = yield* harness;
      const runner = yield* h.newRunner;
      yield* runner.handle(request());
      const store = yield* Store.WorkflowRunStore;
      const first = (yield* store.get("job-1"))!;
      const another = {
        ...first,
        jobId: "job-reservation",
        progress: { ...first.progress, threadId: ThreadId.make("workflow:job-reservation:agent") },
      };
      assert.isFalse(yield* store.tryAccept(another));
      assert(another.runtime.kind === "machine");
      const otherEnvironment = {
        ...another,
        jobId: "other-env-job",
        runtime: { ...another.runtime, environmentId: EnvironmentId.make("env-2") },
        progress: { ...another.progress, threadId: ThreadId.make("workflow:other-env-job:agent") },
        workflow: {
          ...another.workflow,
          definition: {
            ...another.workflow.definition,
            target: { ...another.runtime, environmentId: EnvironmentId.make("env-2") },
          },
        },
      };
      assert.isTrue(yield* store.tryAccept(otherEnvironment));
      yield* h.complete;
      yield* runner.handle(control("status"));
      assert.isTrue(yield* store.tryAccept(another));
      assert.isFalse(yield* store.tryAccept(another));
    }),
  ),
);

it.effect(
  "refuses unsupported/disabled providers and a checkout whose repository changed before acceptance",
  () =>
    test(
      Effect.gen(function* () {
        const h = yield* harness;
        const runner = yield* h.newRunner;
        const provider = (yield* Ref.get(h.providers))[0]!;
        for (const driver of ["cursor", "grok", "opencode", "antigravity"]) {
          yield* Ref.set(h.providers, [{ ...provider, driver: ProviderDriverKind.make(driver) }]);
          assert.strictEqual((yield* runner.handle(request())).outcome, "unavailable");
        }
        yield* Ref.set(h.providers, [{ ...provider, enabled: false }]);
        assert.strictEqual((yield* runner.handle(request())).outcome, "unavailable");
        yield* Ref.set(h.providers, [provider]);
        yield* Ref.set(h.repositoryKey, "github.com/acme/different-repo");
        assert.strictEqual((yield* runner.handle(request())).outcome, "unavailable");
        assert.isNull(yield* (yield* Store.WorkflowRunStore).get("job-1"));
        assert.strictEqual((yield* h.starts).length, 0);
      }),
    ),
);

it.effect("keeps individual approval responses available while refusing session-wide trust", () =>
  test(
    Effect.gen(function* () {
      const h = yield* harness;
      const runner = yield* h.newRunner;
      yield* runner.handle(request());
      const store = yield* Store.WorkflowRunStore;
      const approval: OrchestrationCommand = {
        type: "thread.approval.respond",
        commandId: CommandId.make("external-trust"),
        threadId: ThreadId.make("workflow:job-1:agent"),
        requestId: ApprovalRequestId.make("request-1"),
        decision: "acceptAlways",
        createdAt: NOW,
      };
      assert.isTrue(
        Option.isSome(yield* store.requireCommand(approval).pipe(Effect.flip, Effect.option)),
      );
      yield* store.requireCommand({ ...approval, decision: "decline" });
    }),
  ),
);

const approve = (progress: Store.WorkflowRun["progress"]): WorkflowRequest => ({
  ...request(),
  control: {
    operation: "approve",
    organizationId: "org-1",
    repositoryId: "repo-1",
    projectId: PROJECT,
    expectedRevision: progress.revision,
    checkpointId: progress.checkpoint!.checkpointId,
  },
});
const settleResponse = Effect.fn(function* (
  h: Effect.Success<typeof harness>,
  runner: RepositoryWorkflowRunnerShape,
  response: WorkflowRequest,
) {
  const reply = yield* runner.handle(response);
  if (!reply.progress?.approvalPending || reply.outcome !== "accepted") return reply;
  const revision = reply.progress.revision;
  yield* h.awaitRun(
    (run) =>
      run.progress.revision > revision &&
      !run.progress.approvalPending &&
      !(
        run.sequence?.cursor === run.workflow.definition.steps.length &&
        run.progress.status === "awaiting_review" &&
        !run.progress.detail
      ),
  );
  return yield* runner.handle({
    ...response,
    control: {
      operation: "status",
      organizationId: response.control.organizationId,
      repositoryId: response.control.repositoryId,
      projectId: response.control.projectId,
    },
  });
});

const prepareVmWorkflow = Effect.fnUntraced(function* (
  h: Effect.Success<typeof harness>,
  steps: RepositoryWorkflow["definition"]["steps"] = workflow.definition.steps,
) {
  const sql = yield* SqlClient.SqlClient;
  const fence = makeThreadExecutionFence(sql);
  const binding = {
    jobId: "job-1",
    organizationId: "org-1",
    repositoryId: "repo-1",
    threadId: ThreadId.make("workflow:job-1"),
    allocationId: "allocation",
    environmentId: EnvironmentId.make("guest"),
    generation: 1,
    operationId: "operation",
    projectId: PROJECT,
  };
  const workflowVm = {
    binding,
    workspaceRoot: "/repo",
    baseBranch: "main",
    baseSha: "base-sha",
  };
  const original = request();
  const start: WorkflowRequest = {
    ...original,
    workflowVm,
    control: {
      ...original.control,
      runtime: { kind: "vm", threadId: binding.threadId },
      workflow: {
        ...workflow,
        definition: { ...workflow.definition, steps, target: { kind: "vm", baseBranch: null } },
      },
    },
  };
  yield* Ref.set(h.currentThread, {
    ...thread(),
    id: binding.threadId,
    branch: "t3-job/job-1",
  });
  yield* Ref.set(h.branch, "t3-job/job-1");
  yield* fence.prepare({ ...binding, relayUrl: "https://relay.test" });
  return { fence, binding, workflowVm, start };
});

const capacityFixture = Effect.fnUntraced(function* (
  steps?: RepositoryWorkflow["definition"]["steps"],
) {
  const h = yield* harness;
  const { binding, fence, workflowVm, start } = yield* prepareVmWorkflow(h, steps);
  yield* fence.activate(binding);
  const store = yield* Store.WorkflowRunStore;
  const scope = yield* Scope.make();
  yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void));
  const runner = yield* h.newRunner.pipe(Effect.provideService(Scope.Scope, scope));
  assert.equal((yield* runner.handle(start)).outcome, "accepted");
  const status = { ...control("status"), workflowVm };
  const baseline = {
    checkpointRef: CheckpointRef.make("refs/t3/checkpoints/workflow-base"),
    commitId: "pinned-baseline",
    treeId: "baseline-tree",
    baselineCommitId: "pinned-baseline",
  };
  yield* store.saveCheckpointPin(binding, "", 0, baseline, null, undefined, new Uint8Array());

  const changeQueue = Effect.fnUntraced(function* (
    command: Parameters<typeof decidePromptQueueCommand>[1],
  ) {
    const thread = (yield* Ref.get(h.currentThread))!;
    const events = yield* decidePromptQueueCommand(thread, command, false);
    let state: OrchestrationReadModel = { ...createEmptyReadModel(NOW), threads: [thread] };
    for (const event of events)
      state = yield* projectEvent(state, { ...event, sequence: state.snapshotSequence + 1 });
    yield* Ref.set(h.currentThread, state.threads[0]!);
    return state.threads[0]!;
  });

  // As in the real failure, the user message survives admission cleanup and
  // the partial Git pin exists even though the provider turn ended in error.
  const finalize = Effect.fnUntraced(function* (
    outcome: "model-capacity" | "unclassified" | "checkpoint-error" | "no-pin" | "completed",
    onSessionError?: Effect.Effect<void, WorkflowRunnerError>,
  ) {
    const prompt = (yield* h.starts).at(-1)!;
    const previous = (yield* Ref.get(h.currentThread))!;
    const current = completed(previous, prompt.message.messageId);
    const point = current.checkpoints.at(-1)!;
    const { turnId } = point;
    const failed = outcome !== "completed";
    const admitted = {
      ...current,
      worktreePath: null,
      session: { ...current.session!, status: failed ? ("error" as const) : ("ready" as const) },
      latestTurn: {
        ...current.latestTurn!,
        state: failed ? ("error" as const) : ("completed" as const),
      },
      checkpoints: current.checkpoints.map((entry) =>
        failed && entry.turnId === turnId ? { ...entry, status: "error" as const } : entry,
      ),
      messages: [
        ...previous.messages,
        {
          id: prompt.message.messageId,
          turnId,
          text: prompt.message.text,
          role: "user" as const,
          streaming: false,
          createdAt: NOW,
          updatedAt: NOW,
        },
      ],
      promptQueue: {
        ...current.promptQueue!,
        entries: [],
        awaitingTurnId: turnId,
        finalizedTurnId: previous.promptQueue!.finalizedTurnId,
      },
    };
    if (onSessionError) {
      yield* Ref.set(h.currentThread, {
        ...admitted,
        latestTurn: { ...admitted.latestTurn, state: "running", completedAt: null },
        checkpoints: previous.checkpoints,
      });
      // A paused run can pin a late checkpoint only for a durably admitted turn.
      const queueJson = yield* encodePromptQueue(admitted.promptQueue);
      yield* (yield* SqlClient.SqlClient)`INSERT INTO projection_thread_prompt_queues(thread_id,state_json)
        VALUES (${binding.threadId},${queueJson})`;
      yield* onSessionError;
    }
    if (outcome !== "no-pin" && outcome !== "checkpoint-error")
      assert.isNotNull(
        yield* store.saveCheckpointPin(binding, turnId, point.checkpointTurnCount, {
          ...baseline,
          checkpointRef: point.checkpointRef,
          commitId: `commit-${turnId}`,
          treeId: "prepared-tree",
        }),
      );
    yield* Ref.set(h.currentThread, admitted);
    const finalized = yield* changeQueue({
      type: "thread.queue.finalize",
      commandId: CommandId.make(`finalize-${turnId}`),
      threadId: binding.threadId,
      turnId,
      createdAt: NOW,
      outcome: failed ? "failed" : "completed",
      checkpoint: outcome === "checkpoint-error" ? "error" : "ready",
      ...(failed && outcome !== "unclassified" ? { failureReason: "model-capacity" as const } : {}),
      ...(failed
        ? { detail: outcome === "unclassified" ? "Rate limit reached" : "Model is at capacity" }
        : {}),
    });
    assert.equal(finalized.promptQueue?.finalizedTurnId, turnId);
    assert.isEmpty(finalized.promptQueue!.admissions);
    if (failed) assert.isFalse(finalized.promptQueue!.enabled);
    return turnId;
  });
  return { h, binding, workflowVm, scope, runner, status, finalize, changeQueue };
});

it.effect.each(["queued", "admitted before restart"] as const)(
  "lets an accepted capacity retry finish on Pause when its acknowledgement was lost (%s)",
  (phase) =>
    test(
      Effect.gen(function* () {
        const { h, binding, workflowVm, scope, runner, status, finalize, changeQueue } =
          yield* capacityFixture();
        yield* finalize("model-capacity");
        let progress = (yield* runner.handle(status)).progress!;
        yield* Ref.set(h.promptOutage, "after");
        yield* TestClock.adjust("30 seconds");
        const outage = yield* Effect.flip(runner.handle(status));
        assert.include(outage.message, "acknowledgement lost");
        const queue = (yield* Ref.get(h.currentThread))!.promptQueue!;
        const retry = queue.entries[0]!;
        let activeRunner = runner;
        if (phase === "admitted before restart") {
          const attemptId = CommandId.make("claim-retry");
          yield* changeQueue({
            type: "thread.prompt.claim",
            commandId: attemptId,
            threadId: binding.threadId,
            messageId: retry.messageId,
            expectedRevision: retry.revision,
            expectedControlRevision: queue.revision,
            createdAt: NOW,
          });
          yield* changeQueue({
            type: "thread.prompt.admit",
            commandId: CommandId.make("admit-retry"),
            threadId: binding.threadId,
            attemptId,
            turnId: TurnId.make("job-1-turn-2"),
            evidence: "provider-ack",
            createdAt: NOW,
          });
          yield* Scope.close(scope, Exit.void);
          activeRunner = yield* h.newRunner;
          progress = (yield* activeRunner.handle(status)).progress!;
          assert.equal(progress.status, "running");
        }
        const holding = (yield* activeRunner.handle({
          ...manualRequest(progress, "pause"),
          workflowVm,
        })).progress!;
        assert.equal(holding.manualPause?.state, "requested");
        const successfulTurn = yield* finalize("completed");
        yield* activeRunner.handle(status);
        yield* (yield* SqlClient.SqlClient)`UPDATE workflow_result_outbox SET status='acknowledged'
          WHERE job_id=${binding.jobId} AND json_extract(result_json,'$.turnId')=${successfulTurn}`;
        const paused = (yield* activeRunner.handle(status)).progress!;
        assert.equal(paused.status, "paused");
        assert.equal(paused.manualPause?.state, "paused");
        assert.equal(paused.stepId, "review");
        assert(paused.checkpoint && "turnId" in paused.checkpoint);
        assert.equal(paused.checkpoint.turnId, successfulTurn);
        assert.lengthOf(yield* h.starts, 2);
      }),
    ),
);

it.effect("recognizes a model-capacity finalization after a provisional stopped Agent pause", () =>
  test(
    Effect.gen(function* () {
      const { h, runner, status, finalize } = yield* capacityFixture();
      const failedTurn = yield* finalize(
        "model-capacity",
        Effect.gen(function* () {
          const provisional = (yield* runner.handle(status)).progress!;
          assert.equal(provisional.status, "paused");
          assert.include(provisional.detail!, "could not be reattached after stopping");
          assert.isUndefined(provisional.agentRetryAttempt);
        }),
      );
      const next = (yield* runner.handle(status)).progress!;
      assert.equal(next.agentRetryAttempt, 1);
      yield* TestClock.adjust("30 seconds");
      yield* runner.handle(status);
      assert.equal((yield* h.starts).at(1)?.resumeAfterModelCapacity?.turnId, failedTurn);
    }),
  ),
);

it.effect.each(["another prompt", "a user pause"] as const)(
  "preserves the queue when %s arrives during model-capacity backoff",
  (change) =>
    test(
      Effect.gen(function* () {
        const { h, runner, status, finalize, changeQueue } = yield* capacityFixture();
        yield* finalize("model-capacity");
        assert.equal((yield* runner.handle(status)).progress?.agentRetryAttempt, 1);
        const prompt = (yield* h.starts)[0]!;
        const commandId = CommandId.make("concurrent-queue-edit");
        const queue = (yield* changeQueue(
          change === "another prompt"
            ? {
                ...prompt,
                commandId,
                message: { ...prompt.message, messageId: MessageId.make("unrelated-work") },
              }
            : { type: "thread.queue.pause", commandId, threadId: prompt.threadId, createdAt: NOW },
        )).promptQueue!;
        yield* TestClock.adjust("30 seconds");
        const stopped = (yield* runner.handle(status)).progress!;
        assert.equal(stopped.status, "paused");
        yield* TestClock.adjust("5 minutes");
        yield* runner.handle(status);
        assert.deepEqual((yield* Ref.get(h.currentThread))!.promptQueue, queue);
        assert.isFalse(queue.enabled);
      }),
    ),
);

it.effect(
  "resumes a model-capacity failure at its original deadline after a restart and saves the successful retry",
  () =>
    test(
      Effect.gen(function* () {
        const { h, binding, runner, scope, status, finalize } = yield* capacityFixture();
        const initial = (yield* h.starts)[0]!;
        const failedTurn = yield* finalize("model-capacity");
        const scheduled = (yield* runner.handle(status)).progress!;
        assert.equal(scheduled.status, "preparing");
        assert.equal(scheduled.agentRetryAttempt, 1);
        assert.match(scheduled.detail ?? "", /capacity/i);
        assert.isNull(scheduled.checkpoint);
        yield* TestClock.adjust("18 seconds");
        yield* runner.handle(status);
        yield* Scope.close(scope, Exit.void);
        const restarted = yield* h.newRunner;
        yield* TestClock.adjust("11 seconds");
        yield* restarted.handle(status);
        assert.lengthOf(yield* h.starts, 1);
        yield* TestClock.adjust("1 second");
        yield* restarted.handle(status);
        yield* restarted.handle(status);
        const attempts = yield* h.starts;
        assert.lengthOf(attempts, 2);
        const retry = attempts[1]!;
        assert.equal(retry.threadId, initial.threadId);
        assert.notEqual(retry.message.messageId, initial.message.messageId);
        assert.equal(retry.resumeAfterModelCapacity?.turnId, failedTurn);
        assert.isDefined(initial.modelSelection);
        assert.deepEqual(retry.modelSelection, initial.modelSelection);
        assert.isUndefined(retry.bootstrap);
        const queue = (yield* Ref.get(h.currentThread))!.promptQueue!;
        assert.isTrue(queue.enabled);
        assert.deepEqual(
          queue.entries.map((entry) => entry.messageId),
          [retry.message.messageId],
        );

        const successfulTurn = yield* finalize("completed");
        yield* restarted.handle(status);
        yield* (yield* SqlClient.SqlClient)`UPDATE workflow_result_outbox SET status='acknowledged'
      WHERE job_id=${binding.jobId} AND json_extract(result_json,'$.turnId')=${successfulTurn}`;
        const review = (yield* restarted.handle(status)).progress!;
        assert.equal(review.status, "awaiting_review");
        assert.equal(review.stepId, "review");
        assert.equal(review.generation, scheduled.generation);
        assert(review.checkpoint && "turnId" in review.checkpoint);
        assert.equal(review.checkpoint.turnId, successfulTurn);
      }),
    ),
);

it.effect("retries a Conversation answer after model capacity without losing the answer", () =>
  test(
    Effect.gen(function* () {
      const { h, binding, workflowVm, runner, status, finalize } = yield* capacityFixture([
        {
          id: "plan",
          kind: "agent",
          title: "Grill the issue",
          instruction: "Interview the person about the issue",
          modelSelection: null,
          conversation: { role: "member" },
        },
        ...workflow.definition.steps,
      ]);
      const askedTurn = yield* finalize("completed");
      yield* Ref.update(h.currentThread, (current) => ({
        ...current!,
        messages: [
          ...current!.messages,
          {
            id: MessageId.make(`assistant:${askedTurn}`),
            role: "assistant" as const,
            text: [
              "```workflow-question",
              JSON.stringify({
                question: "Which export formats?",
                options: [{ label: "CSV" }, { label: "CSV and JSON" }],
                recommended: 0,
              }),
              "```",
            ].join("\n"),
            turnId: askedTurn,
            streaming: false,
            createdAt: NOW,
            updatedAt: NOW,
          },
        ],
      }));
      yield* runner.handle(status);
      yield* (yield* SqlClient.SqlClient)`UPDATE workflow_result_outbox SET status='acknowledged'
        WHERE job_id=${binding.jobId} AND json_extract(result_json,'$.turnId')=${askedTurn}`;
      const asked = (yield* runner.handle(status)).progress!;
      assert.equal(asked.status, "awaiting_input");
      assert.equal(
        asked.checkpoint?.kind === "input" && asked.checkpoint.question,
        "Which export formats?",
      );

      yield* runner.handle({ ...checkpointResponse(asked, "input", "CSV only"), workflowVm });
      yield* runner.handle(status);
      const answered = (yield* h.starts)[1]!;
      assert.equal(answered.message.messageId, "workflow:job-1:step:plan:0:round:1:prompt");
      yield* finalize("model-capacity");
      assert.equal((yield* runner.handle(status)).progress?.agentRetryAttempt, 1);
      yield* TestClock.adjust("30 seconds");
      yield* runner.handle(status);

      const retry = (yield* h.starts)[2]!;
      assert.equal(retry.message.messageId, "workflow:job-1:step:plan:0:round:1:retry:1:prompt");
      assert.include(retry.message.text, "model capacity error");
      assert.include(retry.message.text, "CSV only");
      assert.notInclude(retry.message.text, "Interview the person about the issue");
    }),
  ),
);

it.effect("stops after three model-capacity retries with increasing delays", () =>
  test(
    Effect.gen(function* () {
      const { h, runner, status, finalize } = yield* capacityFixture();
      for (const delay of [30, 60, 120]) {
        const before = (yield* h.starts).length;
        yield* finalize("model-capacity");
        assert.equal((yield* runner.handle(status)).progress?.status, "preparing");
        yield* TestClock.adjust((delay - 1) * 1_000);
        yield* runner.handle(status);
        assert.lengthOf(yield* h.starts, before);
        yield* TestClock.adjust("1 second");
        yield* runner.handle(status);
        assert.lengthOf(yield* h.starts, before + 1);
      }
      yield* finalize("model-capacity");
      const exhausted = (yield* runner.handle(status)).progress!;
      assert.equal(exhausted.status, "paused");
      assert.match(exhausted.detail ?? "", /capacity/i);
      yield* TestClock.adjust("5 minutes");
      yield* runner.handle(status);
      const attempts = yield* h.starts;
      assert.lengthOf(attempts, 4);
      assert.equal(new Set(attempts.map((attempt) => attempt.message.messageId)).size, 4);
    }),
  ),
);

it.effect.each(["cancel", "pause"] as const)(
  "respects %s during the model-capacity delay",
  (action) =>
    test(
      Effect.gen(function* () {
        const { h, runner, workflowVm, status, finalize } = yield* capacityFixture();
        yield* finalize("model-capacity");
        const pending = (yield* runner.handle(status)).progress!;
        assert.equal(pending.agentRetryAttempt, 1);
        if (action === "cancel") yield* TestClock.adjust("30 seconds");
        const operation = action === "pause" ? manualRequest(pending, "pause") : control("cancel");
        yield* runner.handle({ ...operation, workflowVm });
        yield* TestClock.adjust("2 minutes");
        const held = (yield* runner.handle(status)).progress!;
        assert.lengthOf(yield* h.starts, 1);
        if (action === "pause") {
          assert.equal(held.status, "paused");
          yield* runner.handle({ ...manualRequest(held, "resume"), workflowVm });
          yield* runner.handle(status);
          assert.lengthOf(yield* h.starts, 2);
        } else {
          assert.include(["cancelling", "cancelled"], held.status);
        }
      }),
    ),
);

it.effect.each(["unclassified", "checkpoint-error", "no-pin"] as const)(
  "does not retry a failed Agent without model-capacity proof and a saved workspace (%s)",
  (outcome) =>
    test(
      Effect.gen(function* () {
        const { h, runner, status, finalize } = yield* capacityFixture();
        yield* finalize(outcome);
        assert.equal((yield* runner.handle(status)).progress?.status, "paused");
        yield* TestClock.adjust("5 minutes");
        yield* runner.handle(status);
        assert.lengthOf(yield* h.starts, 1);
      }),
    ),
);

it.effect.each(["checkpoint-error", "unclassified"] as const)(
  "retains the latest captured Agent edits when cancelling a capacity retry (%s)",
  (retryOutcome) =>
    test(
      Effect.gen(function* () {
        const { h, binding, runner, workflowVm, status, finalize } = yield* capacityFixture();
        const firstTurn = yield* finalize("model-capacity");
        assert.equal((yield* runner.handle(status)).progress?.agentRetryAttempt, 1);
        yield* TestClock.adjust("30 seconds");
        yield* runner.handle(status);
        const retryTurn = yield* finalize(retryOutcome);
        assert.equal((yield* runner.handle(status)).progress?.status, "paused");
        yield* runner.handle({ ...control("cancel"), workflowVm });
        yield* Ref.update(h.currentThread, (thread) => ({ ...thread!, session: null }));
        yield* Ref.set(h.providerProof, true);
        const cancelled = (yield* runner.handle(status)).progress;
        assert.equal(cancelled?.status, "cancelled");
        if (retryOutcome === "checkpoint-error")
          assert.include(cancelled?.detail, "last captured Agent changes");
        yield* runner.handle(status);

        const sql = yield* SqlClient.SqlClient;
        const [row, ...others] = yield* sql<{ result: string }>`
          SELECT result_json AS result FROM workflow_result_outbox
          WHERE job_id=${binding.jobId} AND result_json IS NOT NULL`;
        assert(row);
        assert.isEmpty(others);
        const capture = yield* decodeWorkflowResultCapture(row.result);
        const expectedTurn = retryOutcome === "checkpoint-error" ? firstTurn : retryTurn;
        assert.equal(capture.turnId, expectedTurn);
        assert.equal(capture.commitId, `commit-${expectedTurn}`);
        assert.equal(capture.outcome, "cancelled");
      }),
    ),
);

it.effect("keeps the original VM workload cancellation identity across new retry commands", () =>
  test(
    Effect.gen(function* () {
      const h = yield* harness;
      const { fence, binding, workflowVm, start } = yield* prepareVmWorkflow(h);
      yield* fence.activate(binding);
      const runner = yield* h.newRunner;
      yield* runner.handle(start);
      yield* Ref.set(h.providerProof, false);
      const store = yield* Store.WorkflowRunStore;
      let run = (yield* store.get(start.jobId))!;
      const originalId = `workflow:${start.jobId}:cancel`;
      yield* store.save({
        ...run,
        cancellationAttempt: { commandId: originalId, createdAt: NOW },
        progress: { ...run.progress, status: "cancelling", retryableCancellation: true },
      });
      let previousCommand = originalId;
      for (let attempt = 0; attempt < 2; attempt++) {
        run = (yield* store.get(start.jobId))!;
        yield* runner.handle({ ...retryCancellation(run.progress.revision), workflowVm });
        const retried = (yield* store.get(start.jobId))!;
        assert(retried.cancellationAttempt);
        assert.notEqual(retried.cancellationAttempt.commandId, previousCommand);
        assert.equal(retried.cancellationAttempt.workloadCancellationId, originalId);
        assert.equal(
          workflowVmCancellationSeal({
            jobId: start.jobId,
            cancellationId:
              retried.cancellationAttempt.workloadCancellationId ??
              retried.cancellationAttempt.commandId,
          }),
          workflowVmCancellationSeal({ jobId: start.jobId, cancellationId: originalId }),
        );
        previousCommand = retried.cancellationAttempt.commandId;
        yield* store.save({
          ...retried,
          progress: {
            ...retried.progress,
            revision: retried.progress.revision + 1,
            retryableCancellation: true,
          },
        });
      }
    }),
  ),
);

it.effect.each(["live", "restarted", "unrelated-attempt"] as const)(
  "answers a VM tool request while the current Agent handoff is uncertain (%s)",
  (mode) =>
    test(
      Effect.gen(function* () {
        const h = yield* harness;
        const scope = yield* Scope.make();
        let runner = yield* h.newRunner.pipe(Effect.provideService(Scope.Scope, scope));
        const { fence, binding, workflowVm, start } = yield* prepareVmWorkflow(h);
        yield* fence.activate(binding);
        assert.equal((yield* runner.handle(start)).outcome, "accepted");

        let current = (yield* Ref.get(h.currentThread))!;
        const apply = Effect.fnUntraced(function* (
          command: Parameters<typeof decidePromptQueueCommand>[1],
        ) {
          let state: OrchestrationReadModel = { ...createEmptyReadModel(NOW), threads: [current] };
          for (const event of yield* decidePromptQueueCommand(current, command, false))
            state = yield* projectEvent(state, { ...event, sequence: state.snapshotSequence + 1 });
          current = state.threads[0]!;
        });
        const [prompt] = yield* h.starts;
        yield* apply(prompt!);
        current = {
          ...current,
          promptQueue: {
            ...current.promptQueue!,
            preparation: { ...current.promptQueue!.preparation!, state: "ready", settled: true },
          },
        };
        const attemptId = CommandId.make("vm-approval-uncertain-handoff");
        yield* apply({
          type: "thread.prompt.claim",
          commandId: attemptId,
          threadId: binding.threadId,
          messageId: prompt!.message.messageId,
          expectedRevision: current.promptQueue!.entries[0]!.revision,
          expectedControlRevision: current.promptQueue!.revision,
          createdAt: NOW,
        });
        yield* apply({
          type: "thread.prompt.unknown",
          commandId: CommandId.make("vm-approval-lost-ack"),
          threadId: binding.threadId,
          attemptId,
          detail: "Native turn acknowledgement was lost",
          createdAt: NOW,
        });
        yield* Ref.set(h.currentThread, current);
        const status = { ...control("status"), workflowVm };
        assert.equal((yield* runner.handle(status)).progress?.status, "paused");
        if (mode === "restarted") {
          yield* Scope.close(scope, Exit.void);
          runner = yield* h.newRunner;
          assert.equal((yield* runner.handle(status)).progress?.status, "paused");
        }
        if (mode === "unrelated-attempt") {
          const queue = current.promptQueue!;
          const pause = queue.pauseReason;
          assert(pause?.code === "delivery-unknown");
          yield* Ref.set(h.currentThread, {
            ...current,
            promptQueue: {
              ...queue,
              pauseReason: {
                ...pause,
                resumeOnConfirmedAttemptId: CommandId.make("other-attempt"),
              },
            },
          });
          assert.equal((yield* runner.handle(status)).progress?.status, "paused");
          yield* h.emit(
            approvalRequested(binding.threadId, "unrelated-approval", "file_read_approval"),
          );
          yield* Ref.set(h.currentThread, current);
          assert.equal((yield* runner.handle(status)).progress?.status, "paused");
        }

        yield* h.emit(
          approvalRequested(binding.threadId, "recovering-approval", "file_read_approval"),
        );
        const response = yield* h.awaitCommand(
          (command) =>
            command.type === "thread.approval.respond" &&
            command.requestId === "recovering-approval",
        );
        assert.include(response, { decision: "accept" });
        assert.isFalse(
          (yield* Ref.get(h.commands)).some(
            (command) =>
              command.type === "thread.approval.respond" &&
              command.requestId === "unrelated-approval",
          ),
        );
        assert.lengthOf(yield* h.starts, 1);
        yield* Scope.close(scope, Exit.void);
      }),
    ),
);

it.effect.each(["escalates", "unavailable"] as const)(
  "declines a VM tool approval when the supervisor %s",
  (outcome) =>
    test(
      Effect.gen(function* () {
        const h = yield* harness;
        const runner = yield* h.newRunner;
        const { fence, binding, start } = yield* prepareVmWorkflow(h);
        yield* fence.activate(binding);
        yield* Ref.set(
          h.approvalVerdict,
          outcome === "escalates"
            ? { verdict: "escalate" as const, reasoning: "Need a decision" }
            : null,
        );
        assert.equal((yield* runner.handle(start)).outcome, "accepted");

        const requestEvent = approvalRequested(
          binding.threadId,
          "approval-1",
          "command_execution_approval",
        );
        yield* h.emit(requestEvent);
        yield* h.emit(requestEvent);
        yield* h.emit(approvalRequested(binding.threadId, "approval-after", "file_read_approval"));
        yield* h.awaitCommand(
          (command) =>
            command.type === "thread.approval.respond" && command.requestId === "approval-after",
        );

        const commands = yield* Ref.get(h.commands);
        assert.deepEqual(
          commands.flatMap((command) =>
            command.type === "thread.approval.respond" ? [command.decision] : [],
          ),
          ["decline", "accept"],
        );
        assert.includeDeepMembers(
          commands.flatMap((command) =>
            command.type === "thread.activity.append" &&
            command.activity.kind === "job.supervisor.verdict"
              ? [command.activity.payload]
              : [],
          ),
          [
            {
              requestId: "approval-1",
              requestType: "command_execution_approval",
              verdict: "deny",
              reasoning: `${outcome === "escalates" ? "Need a decision" : "The supervisor model did not return a usable approval verdict."} Workflow VM tool approvals cannot be handed to a human.`,
              consultedModel: true,
            },
          ],
        );
      }),
    ),
);

it.effect.each([true, false])(
  "binds VM review to the exact saved checkpoint pin (%s)",
  (matchingPin) =>
    test(
      Effect.gen(function* () {
        const h = yield* harness;
        const runner = yield* h.newRunner;
        const { fence, binding, workflowVm, start } = yield* prepareVmWorkflow(h);
        assert.equal((yield* runner.handle(start)).outcome, "unavailable");
        yield* fence.activate(binding);
        assert.include(yield* runner.handle({ ...control("status"), workflowVm }), {
          outcome: "missing",
          vmPublishingProtocol: WORKFLOW_VM_PUBLISHING_PROTOCOL,
        });
        assert.equal((yield* runner.handle(start)).progress?.threadId, binding.threadId);
        assert.equal((yield* runner.handle(start)).outcome, "accepted");
        const prompts = yield* h.starts;
        assert.lengthOf(prompts, 1);
        assert.deepEqual(prompts[0]?.bootstrap, { runSetupScript: true });
        assert.equal(yield* Ref.get(h.fetches), 0);
        yield* Ref.update(h.currentThread, (current) => ({
          ...completed(current!),
          worktreePath: null,
        }));
        const store = yield* Store.WorkflowRunStore;
        const checkpoint = (yield* Ref.get(h.currentThread))!.checkpoints[0]!;
        const pin = {
          checkpointRef: checkpoint.checkpointRef,
          commitId: "pinned-commit",
          treeId: "prepared-tree",
          baselineCommitId: "pinned-baseline",
        };
        yield* store.saveCheckpointPin(
          binding,
          "",
          0,
          {
            checkpointRef: CheckpointRef.make("refs/t3/checkpoints/workflow-base"),
            commitId: pin.baselineCommitId,
            treeId: "baseline-tree",
            baselineCommitId: pin.baselineCommitId,
          },
          null,
          undefined,
          new Uint8Array(),
        );
        assert.deepEqual(
          yield* store.saveCheckpointPin(
            binding,
            matchingPin ? checkpoint.turnId : TurnId.make("previous-agent-turn"),
            checkpoint.checkpointTurnCount,
            pin,
          ),
          pin,
        );
        let review = yield* runner.handle({ ...control("status"), workflowVm });
        if (matchingPin) {
          yield* (yield* SqlClient.SqlClient)`UPDATE workflow_result_outbox SET status='acknowledged' WHERE job_id=${binding.jobId}`;
          review = yield* runner.handle({ ...control("status"), workflowVm });
        }
        if (!matchingPin) {
          assert.equal(review.progress?.status, "paused");
          assert.include(review.progress?.detail, "The result checkpoint could not be saved");
          assert.isNull(review.progress?.checkpoint);
          assert.isTrue((yield* store.get(binding.jobId))?.executionReserved);
          return;
        }
        assert.equal(review.progress?.status, "awaiting_review");
        const respond = { ...approve(review.progress!), workflowVm };
        yield* Ref.set(
          h.checkpointTrees,
          new Map([[`${pin.checkpointRef}^{tree}`, "changed-tree"]]),
        );
        yield* Ref.set(h.workspaceTree, "changed-tree");
        const refused = yield* settleResponse(h, runner, respond);
        assert.include(refused.progress?.detail ?? "", "Prepared files changed");
        yield* Ref.set(h.workspaceTree, pin.treeId);
        const finished = yield* settleResponse(h, runner, {
          ...respond,
          control: {
            operation: "approve",
            organizationId: respond.control.organizationId,
            repositoryId: respond.control.repositoryId,
            projectId: respond.control.projectId,
            checkpointId: refused.progress!.checkpoint!.checkpointId,
            expectedRevision: refused.progress!.revision,
          },
        });
        assert.equal(finished.progress?.status, "done");
        assert.equal((yield* store.get(binding.jobId))?.worktreePath, "/repo");
      }),
    ),
);
const backgroundScript = {
  id: "preview",
  name: "Preview",
  command: "preview",
  async: true,
};
const withBackground = (h: Effect.Success<typeof harness>, settled = false) =>
  Ref.update(h.currentThread, (current) => ({
    ...current!,
    promptQueue: {
      ...current!.promptQueue!,
      preparation: {
        ...current!.promptQueue!.preparation!,
        script: backgroundScript,
        settled,
      },
    },
  }));

it.effect.each(["approve", "changed", "cancel"] as const)(
  "review retains the preview and ownership until cleanup: %s",
  (action) =>
    test(
      Effect.gen(function* () {
        const h = yield* harness;
        const runner = yield* h.newRunner;
        yield* runner.handle(request());
        yield* h.complete;
        yield* withBackground(h);
        const review = (yield* runner.handle(control("status"))).progress!;
        assert.strictEqual(review.status, "awaiting_review");
        const store = yield* Store.WorkflowRunStore;
        assert.isFalse(yield* store.isExecuting());
        assert.isNotNull(yield* store.getByThread(review.threadId));
        const response = approve(review);
        const pending = (yield* runner.handle(response)).progress!;
        assert.isTrue(pending.approvalPending);
        const approvalId = yield* Queue.take(h.cleanups);
        yield* runner.handle(response);
        yield* runner.handle(control("status"));
        assert.strictEqual(yield* Queue.size(h.cleanups), 0);
        assert.isNotNull(yield* store.getByThread(review.threadId));
        if (action === "changed") yield* Ref.set(h.workspaceTree, "changed-tree");
        if (action === "cancel") {
          yield* Ref.update(h.currentThread, (current) => ({
            ...current!,
            session: { ...current!.session!, status: "stopped" as const },
            promptQueue: {
              ...current!.promptQueue!,
              preparation: {
                ...current!.promptQueue!.preparation!,
                state: "failed" as const,
                settled: true,
              },
            },
          }));
          assert.strictEqual(
            (yield* runner.handle(control("cancel"))).progress?.status,
            "cancelling",
          );
          const cancelId = yield* Queue.take(h.cleanups);
          assert.notStrictEqual(approvalId, cancelId);
          yield* Queue.offer(h.cleanupOutcomes, null);
          yield* Queue.offer(h.cleanupOutcomes, null);
          const cancelled = yield* h.awaitRun((run) => run.progress.status === "cancelled");
          assert.isNull(cancelled.approvalAttempt);
          assert.isNull(cancelled.approvedBy);
          assert.isNull(yield* store.getByThread(review.threadId));
        } else {
          yield* Queue.offer(h.cleanupOutcomes, null);
          const finished = yield* h.awaitRun(
            (run) =>
              run.progress.approvalPending === false &&
              run.progress.revision > pending.revision &&
              (run.progress.status === "done" || run.progress.detail !== null),
          );
          assert.strictEqual(
            finished.progress.status,
            action === "changed" ? "awaiting_review" : "done",
          );
          assert.strictEqual(finished.approvedBy, action === "changed" ? null : "user-1");
          assert.strictEqual(
            (yield* store.getByThread(review.threadId)) !== null,
            action === "changed",
          );
          if (action === "changed") assert.include(finished.progress.detail!, "files changed");
        }
      }),
    ),
);
it.effect(
  "approval cleanup failure requires an explicit retry and retains the first approver",
  () =>
    test(
      Effect.gen(function* () {
        const h = yield* harness;
        const runner = yield* h.newRunner;
        yield* runner.handle(request());
        yield* h.complete;
        yield* withBackground(h, true);
        const review = (yield* runner.handle(control("status"))).progress!;
        const first = approve(review);
        yield* runner.handle(first);
        const firstId = yield* Queue.take(h.cleanups);
        yield* Queue.offer(h.cleanupOutcomes, "Termination denied");
        const failed = yield* h.awaitRun((run) => run.progress.retryableApproval === true);
        assert.strictEqual(failed.progress.status, "awaiting_review");
        assert.isFalse(failed.progress.approvalPending);
        yield* runner.handle(first);
        yield* runner.handle(control("status"));
        assert.strictEqual(yield* Queue.size(h.cleanups), 0);
        const retry = { ...approve(failed.progress), userId: "another-maintainer" };
        yield* runner.handle(retry);
        assert.notStrictEqual(yield* Queue.take(h.cleanups), firstId);
        yield* Queue.offer(h.cleanupOutcomes, null);
        const done = yield* h.awaitRun((run) => run.progress.status === "done");
        assert.strictEqual(done.approvedBy, "user-1");
      }),
    ),
);
it.effect.each(["status", "restart"] as const)(
  "unknown delivery before admission stays visibly paused and never retries: %s",
  (boundary) =>
    test(
      Effect.gen(function* () {
        const h = yield* harness;
        const scope = yield* Scope.make();
        const first = yield* h.newRunner.pipe(Effect.provideService(Scope.Scope, scope));
        yield* first.handle(request());
        yield* h.complete;
        let current = (yield* Ref.get(h.currentThread))!;
        current = {
          ...current,
          latestTurn: null,
          checkpoints: [],
          session: null,
          promptQueue: {
            ...current.promptQueue!,
            admissions: [],
            finalizedTurnId: null,
            awaitingTurnId: null,
            preparation: { ...current.promptQueue!.preparation!, state: "ready", settled: true },
          },
        };
        const apply = Effect.fn(function* (
          command: Parameters<typeof decidePromptQueueCommand>[1],
        ) {
          const events = yield* decidePromptQueueCommand(current, command, false);
          let state: OrchestrationReadModel = { ...createEmptyReadModel(NOW), threads: [current] };
          for (const event of events)
            state = yield* projectEvent(state, { ...event, sequence: state.snapshotSequence + 1 });
          current = state.threads[0]!;
        });
        yield* apply({
          type: "thread.prompt.enqueue",
          threadId: current.id,
          commandId: CommandId.make("unknown-enqueue"),
          message: {
            messageId: MessageId.make("workflow:job-1:prompt"),
            text: "work",
            attachments: [],
          },
          runtimeMode: "approval-required",
          interactionMode: "default",
          createdAt: NOW,
        });
        yield* apply({
          type: "thread.prompt.claim",
          commandId: CommandId.make("claim-before-crash"),
          threadId: current.id,
          messageId: MessageId.make("workflow:job-1:prompt"),
          expectedRevision: current.promptQueue!.entries[0]!.revision,
          expectedControlRevision: current.promptQueue!.revision,
          createdAt: NOW,
        });
        yield* apply({
          type: "thread.prompt.unknown",
          commandId: CommandId.make("crashed-delivery"),
          threadId: current.id,
          attemptId: CommandId.make("claim-before-crash"),
          detail: "Lost delivery acknowledgement",
          createdAt: NOW,
        });
        current = {
          ...current,
          promptQueue: {
            ...current.promptQueue!,
            preparation: {
              ...current.promptQueue!.preparation!,
              state: "failed",
              settled: true,
              failure: { reason: "interrupted", detail: "Setup also failed" },
            },
          },
        };
        yield* Ref.set(h.currentThread, current);
        if (boundary === "restart") yield* Scope.close(scope, Exit.void);
        const runner = boundary === "restart" ? yield* h.newRunner : first;
        const paused = (yield* runner.handle(control("status"))).progress!;
        assert.strictEqual(paused.status, "paused");
        assert.isFalse(paused.retryablePreparation);
        assert.include(paused.detail!, "delivery could not be confirmed");
        assert.strictEqual(
          (yield* runner.handle(control("status"))).progress?.revision,
          paused.revision,
        );
        assert.strictEqual(
          (yield* runner.handle(retryRequest(paused.revision))).outcome,
          "conflict",
        );
        assert.strictEqual((yield* h.starts).length, 1);
        assert.isTrue(yield* (yield* Store.WorkflowRunStore).isExecuting());
        assert.isNotNull(yield* (yield* Store.WorkflowRunStore).getByThread(current.id));
        assert.isNotNull((yield* Ref.get(h.currentThread))?.promptQueue?.handoff);
        const cancelled = (yield* runner.handle(control("cancel"))).progress!;
        assert.strictEqual(cancelled.status, "cancelled");
      }),
    ),
);

it.effect.each(["pending", "confirmed"] as const)(
  "recovers approval %s without changing the approved result",
  (boundary) =>
    test(
      Effect.gen(function* () {
        const h = yield* harness;
        const scope = yield* Scope.make();
        const first = yield* h.newRunner.pipe(Effect.provideService(Scope.Scope, scope));
        yield* first.handle(request());
        yield* h.complete;
        yield* withBackground(h);
        const review = (yield* first.handle(control("status"))).progress!;
        const response = approve(review);
        yield* first.handle(response);
        const commandId = yield* Queue.take(h.cleanups);
        yield* Scope.close(scope, Exit.void);
        const store = yield* Store.WorkflowRunStore;
        if (boundary === "confirmed") {
          yield* Ref.set(h.confirmedCleanup, true);
          const saved = (yield* store.get("job-1"))!;
          yield* store.save({
            ...saved,
            approvalAttempt: {
              ...saved.approvalAttempt!,
              setupCleanup: { ...saved.approvalAttempt!.setupCleanup!, state: "done" },
            },
          });
        }
        const recovered = yield* h.newRunner;
        const state = (yield* recovered.handle(response)).progress!;
        if (boundary === "pending") {
          assert.isTrue(state.approvalPending);
          assert.strictEqual(yield* Queue.take(h.cleanups), commandId);
          yield* Queue.offer(h.cleanupOutcomes, null);
          yield* h.awaitRun((run) => run.progress.status === "done");
        } else {
          yield* h.awaitRun((run) => run.progress.status === "done");
          assert.strictEqual(yield* Queue.size(h.cleanups), 0);
        }
        const done = (yield* store.get("job-1"))!;
        assert.strictEqual(done.approvedBy, "user-1");
        assert.strictEqual(done.progress.checkpoint?.checkpointId, review.checkpoint?.checkpointId);
        assert.strictEqual((yield* h.starts).length, 1);
      }),
    ),
);

it.effect.each(["projection", "final-write", "race", "replacement"] as const)(
  "cleanup proof survives approval settlement recovery: %s",
  (boundary) =>
    test(
      Effect.gen(function* () {
        const h = yield* harness;
        const runner = yield* h.newRunner;
        yield* runner.handle(request());
        yield* h.complete;
        yield* withBackground(h);
        const review = (yield* runner.handle(control("status"))).progress!;
        yield* Ref.update(h.currentThread, (current) => ({
          ...current!,
          promptQueue: {
            ...current!.promptQueue!,
            preparation: {
              ...current!.promptQueue!.preparation!,
              state: "failed" as const,
              settled: false,
              failure: { reason: "interrupted" as const, detail: "Setup failed before restart" },
            },
          },
        }));
        if (boundary === "projection") yield* Ref.set(h.settlementMode, "reject");
        if (boundary === "race") yield* Ref.set(h.settlementMode, "race");
        if (boundary === "final-write") yield* Ref.set(h.finalWriteFailures, 1);
        yield* runner.handle(approve(review));
        yield* Queue.take(h.cleanups);
        if (boundary === "replacement")
          yield* Ref.update(h.currentThread, (current) => ({
            ...current!,
            promptQueue: {
              ...current!.promptQueue!,
              preparation: {
                ...current!.promptQueue!.preparation!,
                attemptId: CommandId.make("replacement"),
              },
            },
          }));
        yield* Queue.offer(h.cleanupOutcomes, null);
        const finished = yield* h.awaitRun(
          (run) =>
            run.progress.approvalPending === false &&
            run.progress.revision > review.revision + 1 &&
            (run.progress.status === "done" || run.progress.detail !== null),
        );
        const preparation = (yield* Ref.get(h.currentThread))!.promptQueue!.preparation!;
        if (boundary === "replacement") {
          assert.strictEqual(finished.progress.status, "awaiting_review");
          assert.isFalse(finished.progress.retryableApproval);
          assert.isNull(finished.approvalAttempt);
          assert.isFalse(preparation.settled);
          assert.include(finished.progress.detail!, "Cancel the job");
          return;
        }
        if (boundary !== "race") {
          assert.isTrue(finished.progress.retryableApproval);
          assert.strictEqual(finished.progress.status, "awaiting_review");
          yield* Ref.set(h.settlementMode, "normal");
          const retried = yield* settleResponse(h, runner, {
            ...approve(finished.progress),
            userId: "another-maintainer",
          });
          assert.strictEqual(retried.progress?.status, "done");
        } else assert.strictEqual(finished.progress.status, "done");
        const done = (yield* (yield* Store.WorkflowRunStore).get("job-1"))!;
        assert.strictEqual(done.approvedBy, "user-1");
        const settled = (yield* Ref.get(h.currentThread))!.promptQueue!.preparation!;
        assert.strictEqual(settled.state, "failed");
        assert.isTrue(settled.settled);
        assert.strictEqual(settled.failure?.detail, "Setup failed before restart");
        assert.strictEqual(yield* Queue.size(h.cleanups), 0);
        assert.strictEqual((yield* h.starts).length, 1);
      }),
    ),
);
it.effect(
  "a persistence outage retains accepted approval and reuses cleanup on reconciliation",
  () =>
    test(
      Effect.gen(function* () {
        const h = yield* harness;
        const scope = yield* Scope.make();
        const runner = yield* h.newRunner.pipe(Effect.provideService(Scope.Scope, scope));
        yield* runner.handle(request());
        yield* h.complete;
        yield* withBackground(h);
        const review = (yield* runner.handle(control("status"))).progress!;
        yield* runner.handle(approve(review));
        yield* Queue.take(h.cleanups);
        yield* Ref.set(h.finalWriteFailures, 2);
        yield* Queue.offer(h.cleanupOutcomes, null);
        yield* h.awaitRun((run) => run.approvalAttempt?.setupCleanup?.state === "done");
        yield* Queue.take(h.failedFinalWrites);
        yield* Queue.take(h.failedFinalWrites);
        yield* Scope.close(scope, Exit.void);
        const recovered = yield* h.newRunner;
        yield* recovered.handle(control("status"));
        yield* h.awaitRun((run) => run.progress.status === "done");
        assert.strictEqual(yield* Queue.size(h.cleanups), 0);
        assert.isTrue((yield* Ref.get(h.currentThread))!.promptQueue!.preparation!.settled);
      }),
    ),
);

const multiWorkflow: RepositoryWorkflow = {
  ...workflow,
  definition: {
    ...workflow.definition,
    steps: [
      { id: "brief", kind: "input", title: "Brief", question: "What is the goal?", role: "member" },
      workflow.definition.steps[0]!,
      workflow.definition.steps[1]!,
      {
        id: "details",
        kind: "input",
        title: "Details",
        question: "Any extra requirements?",
        role: "member",
      },
      {
        id: "verify",
        kind: "agent",
        title: "Verify",
        instruction: "Verify the updated result",
        modelSelection: null,
      },
      {
        id: "final-review",
        kind: "review",
        title: "Final review",
        role: "maintainer",
        reworkStepId: "agent",
      },
    ],
  },
};
const multiRequest = () => ({
  ...request(),
  control: { ...request().control, operation: "start" as const, workflow: multiWorkflow },
});
it.effect.each(["review", "finalization", "timeout", "fence lost"] as const)(
  "gives VM result verification its checkpoint capture budget (%s)",
  (boundary) =>
    test(
      Effect.gen(function* () {
        const finalization = boundary === "finalization" || boundary === "fence lost";
        const h = yield* harness;
        const { fence, binding, workflowVm, start } = yield* prepareVmWorkflow(h);
        yield* fence.activate(binding);
        const runner = yield* h.newRunner;
        yield* runner.handle({
          ...start,
          control: {
            ...start.control,
            operation: "start",
            runtime: { kind: "vm", threadId: binding.threadId },
            workflow: {
              ...workflow,
              definition: {
                ...workflow.definition,
                target: { kind: "vm", baseBranch: null },
                steps: finalization
                  ? [workflow.definition.steps[0]!]
                  : [
                      workflow.definition.steps[0]!,
                      workflow.definition.steps[1]!,
                      multiWorkflow.definition.steps[4]!,
                    ],
              },
            },
          },
        });
        yield* h.awaitPrompt;
        yield* h.completeCurrent;
        const store = yield* Store.WorkflowRunStore;
        const checkpoint = (yield* Ref.get(h.currentThread))!.checkpoints[0]!;
        yield* store.saveCheckpointPin(
          binding,
          "",
          0,
          {
            checkpointRef: CheckpointRef.make("refs/t3/checkpoints/workflow-base"),
            commitId: "pinned-baseline",
            treeId: "baseline-tree",
            baselineCommitId: "pinned-baseline",
          },
          null,
          undefined,
          new Uint8Array(),
        );
        yield* store.saveCheckpointPin(binding, checkpoint.turnId, checkpoint.checkpointTurnCount, {
          checkpointRef: checkpoint.checkpointRef,
          commitId: "pinned-commit",
          treeId: "prepared-tree",
          baselineCommitId: "pinned-baseline",
        });
        const gate = yield* Deferred.make<void>();
        yield* Ref.set(h.captureGate, gate);
        const status = { ...control("status"), workflowVm };
        yield* runner.handle(status);
        yield* (yield* SqlClient.SqlClient)`UPDATE workflow_result_outbox SET status='acknowledged' WHERE job_id=${binding.jobId}`;
        const result = (yield* runner.handle(status)).progress!;
        const response = { ...approve(result), workflowVm };
        if (!finalization)
          assert.isTrue((yield* runner.handle(response)).progress?.approvalPending);
        yield* Queue.take(h.captureStarted);

        yield* TestClock.adjust("599 seconds");
        const pending = (yield* runner.handle(status)).progress!;
        assert.isTrue(pending.approvalPending);
        assert.isFalse(pending.retryableApproval);
        assert.lengthOf(yield* h.starts, 1);
        assert.equal(yield* Ref.get(h.captureCount), 1);

        if (boundary === "fence lost") {
          const sql = yield* SqlClient.SqlClient;
          // Simulate ownership being retired while the final check is waiting on capture.
          yield* sql`UPDATE thread_execution_fences SET phase='retired' WHERE thread_id=${binding.threadId}`;
          yield* TestClock.adjust("181 seconds");
          const stopped = yield* h.awaitRun(
            (run) => run.progress.revision > pending.revision && !run.progress.approvalPending,
          );
          assert.strictEqual(stopped.progress.status, "finishing");
          assert.isFalse(stopped.progress.retryableApproval);
          assert.include(stopped.progress.detail!, "VM no longer owns");
          assert.isNull(stopped.approvalAttempt);
          return;
        }

        if (boundary === "timeout") {
          yield* TestClock.adjust("181 seconds");
          const failed = yield* h.awaitRun((run) => run.progress.retryableApproval === true);
          assert.isFalse(failed.progress.approvalPending);
          assert.include(failed.progress.detail!, "Retry approval");
          assert.lengthOf(yield* h.starts, 1);
          assert.equal((yield* runner.handle(response)).outcome, "accepted");
          assert.equal(yield* Ref.get(h.captureCount), 1);
          yield* Ref.set(h.captureGate, null);
          yield* runner.handle({ ...approve(failed.progress), workflowVm });
        }
        yield* Ref.set(h.captureGate, null);
        yield* Deferred.succeed(gate, undefined);
        if (finalization) {
          const finished = yield* h.awaitRun((run) => run.progress.status === "done");
          assert.isFalse(finished.progress.approvalPending);
          assert.isFalse(finished.progress.retryableApproval);
          assert.lengthOf(yield* h.starts, 1);
        } else {
          assert.include((yield* h.awaitPrompt).message.text, "Verify the updated result");
          assert.lengthOf(yield* h.starts, 2);
          const advanced = (yield* store.get(binding.jobId))!;
          assert.lengthOf(advanced.sequence!.responses, 1);
          assert.isNull(advanced.approvalAttempt);
          yield* runner.handle(response);
          assert.lengthOf(yield* h.starts, 2);
        }
      }),
    ),
);
it.effect(
  "accepts approval before verification and keeps status and duplicate delivery responsive",
  () =>
    test(
      Effect.gen(function* () {
        const h = yield* harness;
        const runner = yield* h.newRunner;
        yield* runner.handle(multiRequest());
        const input = (yield* runner.handle(control("status"))).progress!;
        yield* runner.handle(checkpointResponse(input, "input", "goal"));
        yield* h.completeCurrent;
        const review = (yield* runner.handle(control("status"))).progress!;
        const gate = yield* Deferred.make<void>();
        yield* Ref.set(h.captureGate, gate);
        const response = approve(review);
        const pending = yield* Effect.scoped(runner.handle(response));
        assert.equal(pending.outcome, "accepted");
        assert.isTrue(pending.progress?.approvalPending);
        yield* Queue.take(h.captureStarted);
        yield* TestClock.adjust("11 seconds");
        assert.isTrue((yield* runner.handle(control("status"))).progress?.approvalPending);
        assert.equal((yield* runner.handle(response)).outcome, "accepted");
        assert.equal(yield* Ref.get(h.captureCount), 1);
        assert.lengthOf(yield* h.starts, 1);
        yield* Ref.set(h.captureGate, null);
        yield* Deferred.succeed(gate, undefined);
        const verified = yield* h.awaitRun((run) => run.progress.status === "awaiting_input");
        assert.isFalse(verified.progress.approvalPending);
        assert.lengthOf(
          verified.sequence!.responses.filter((item) => item.operation === "approve"),
          1,
        );
        assert.equal((yield* runner.handle(response)).outcome, "accepted");
        assert.equal(yield* Ref.get(h.captureCount), 1);
      }),
    ),
);
it.effect.each(["restart", "cancel", "changed", "timeout"] as const)(
  "background review verification protects the next Agent across %s",
  (boundary) =>
    test(
      Effect.gen(function* () {
        const h = yield* harness;
        const scope = yield* Scope.make();
        yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void));
        let runner = yield* h.newRunner.pipe(Effect.provideService(Scope.Scope, scope));
        const start = request();
        yield* runner.handle({
          ...start,
          control: {
            ...start.control,
            operation: "start",
            workflow: {
              ...workflow,
              definition: {
                ...workflow.definition,
                steps: [
                  workflow.definition.steps[0]!,
                  workflow.definition.steps[1]!,
                  multiWorkflow.definition.steps[4]!,
                ],
              },
            },
          },
        });
        yield* h.awaitPrompt;
        yield* h.completeCurrent;
        const review = (yield* runner.handle(control("status"))).progress!;
        const gate = yield* Deferred.make<void>();
        yield* Ref.set(h.captureGate, gate);
        const response = approve(review);
        assert.isTrue((yield* runner.handle(response)).progress?.approvalPending);
        yield* Queue.take(h.captureStarted);
        assert.equal(
          (yield* runner.handle({ ...response, userId: "another-maintainer" })).outcome,
          "conflict",
        );
        if (boundary === "cancel") {
          yield* runner.handle(control("cancel"));
          yield* Ref.update(h.currentThread, (current) => ({
            ...current!,
            session: { ...current!.session!, status: "stopped" as const },
          }));
          yield* Ref.set(h.providerProof, true);
          yield* Deferred.succeed(gate, undefined);
          yield* runner.handle(control("status"));
          const cancelled = yield* h.awaitRun((run) => run.progress.status === "cancelled");
          assert.isNull(cancelled.approvalAttempt);
          assert.lengthOf(yield* h.starts, 1);
        } else if (boundary === "changed") {
          yield* Ref.set(h.workspaceTree, "changed-tree");
          yield* Deferred.succeed(gate, undefined);
          const changed = yield* h.awaitRun(
            (run) => run.progress.detail?.includes("files changed") === true,
          );
          assert.equal(changed.progress.status, "awaiting_review");
          assert.isFalse(changed.progress.approvalPending);
          assert.lengthOf(yield* h.starts, 1);
          assert.lengthOf(changed.sequence!.responses, 0);
        } else {
          if (boundary === "restart") {
            yield* Scope.close(scope, Exit.void);
            runner = yield* h.newRunner;
            assert.isTrue((yield* runner.handle(control("status"))).progress?.approvalPending);
            yield* Queue.take(h.captureStarted);
          } else {
            yield* TestClock.adjust("3 minutes");
            const failed = yield* h.awaitRun((run) => run.progress.retryableApproval === true);
            assert.isFalse(failed.progress.approvalPending);
            assert.include(failed.progress.detail!, "Retry approval");
            yield* runner.handle(response);
            assert.equal(yield* Ref.get(h.captureCount), 1);
            yield* Ref.set(h.captureGate, null);
            yield* runner.handle({ ...approve(failed.progress), userId: "another-maintainer" });
          }
          yield* Ref.set(h.captureGate, null);
          yield* Deferred.succeed(gate, undefined);
          const next = yield* h.awaitPrompt;
          assert.include(next.message.text, "Verify the updated result");
          assert.lengthOf(yield* h.starts, 2);
          const saved = (yield* (yield* Store.WorkflowRunStore).get("job-1"))!;
          assert.lengthOf(saved.sequence!.responses, 1);
          assert.equal(saved.sequence!.responses[0]!.userId, "user-1");
          yield* runner.handle(response);
          assert.lengthOf(yield* h.starts, 2);
        }
      }),
    ),
);
function checkpointResponse(
  progress: NonNullable<import("@t3tools/contracts/workflows").WorkflowControlResult["progress"]>,
  operation: "input" | "request_changes",
  text: string,
): WorkflowRequest {
  const binding = {
    ...control("status").control,
    checkpointId: progress.checkpoint!.checkpointId,
    expectedRevision: progress.revision,
    text,
  };
  return {
    ...request(),
    control: operation === "input" ? { ...binding, operation } : { ...binding, operation },
  };
}
it.effect(
  "retries a missing step skill and applies review-only skills to just the chosen Agent",
  () =>
    test(
      Effect.gen(function* () {
        const h = yield* harness;
        const calls = yield* Ref.make<readonly string[][]>([]);
        const skillAvailable = yield* Ref.make(false);
        const runner = yield* h.newRunner.pipe(
          Effect.provideService(OrganizationSkillDelivery, {
            stage: ({ names }) =>
              Effect.gen(function* () {
                if (!(yield* Ref.get(skillAvailable)))
                  return yield* new OrganizationSkillDeliveryError({
                    reason: "missing",
                    message: "Restore the missing organization skill design.",
                  });
                yield* Ref.update(calls, (previous) => [...previous, [...names]]);
                return names.map((name) => ({ name, path: `/pinned/${name}/SKILL.md` }));
              }),
            authorizePaths: () => Effect.void,
            canReadStagedFile: () => Effect.succeed(false),
            release: () => Effect.void,
            releaseThread: () => Effect.void,
          }),
        );
        const start = request();
        const agent = workflow.definition.steps[0]!;
        assert(agent.kind === "agent");
        const review = workflow.definition.steps[1]!;
        assert(review.kind === "review");
        const definition = {
          ...workflow.definition,
          steps: [
            { ...agent, organizationSkills: ["design"] },
            { ...agent, id: "second" },
            { ...review, reworkStepId: agent.id },
          ],
        };
        const missing = (yield* runner.handle({
          ...start,
          control: { ...start.control, workflow: { ...workflow, definition } },
        })).progress!;
        assert.isTrue(missing.skillPreparationFailed);
        assert.include(missing.detail!, "design");
        assert.isTrue((yield* runner.handle(control("status"))).progress?.retryablePreparation);
        assert.lengthOf(yield* h.starts, 0);
        yield* Ref.set(skillAvailable, true);
        yield* runner.handle(retryRequest(missing.revision));
        yield* h.completeCurrent;
        yield* runner.handle(control("status"));
        yield* h.completeCurrent;
        const waiting = (yield* runner.handle(control("status"))).progress!;
        assert.equal(waiting.status, "awaiting_review");
        const plain = checkpointResponse(waiting, "request_changes", "Use /review");
        assert(plain.control.operation === "request_changes");
        const picked = {
          ...plain,
          control: { ...plain.control, organizationSkills: ["design", "review"] },
        };
        yield* Ref.set(skillAvailable, false);
        const blocked = (yield* runner.handle(picked)).progress!;
        assert.isTrue(blocked.skillPreparationFailed);
        assert.lengthOf(yield* h.starts, 2);
        assert.deepEqual(blocked.responses?.at(-1)?.organizationSkills, ["design", "review"]);
        assert.equal((yield* runner.handle(plain)).outcome, "conflict");
        assert.equal((yield* runner.handle(picked)).outcome, "accepted");
        assert.equal(
          (yield* runner.handle({
            ...picked,
            control: { ...picked.control, organizationSkills: ["review", "design"] },
          })).outcome,
          "accepted",
        );
        yield* Ref.set(skillAvailable, true);
        yield* runner.handle(retryRequest(blocked.revision));
        yield* h.completeCurrent;
        yield* runner.handle(control("status"));
        assert.deepEqual(yield* Ref.get(calls), [["design"], ["design", "review"]]);
        assert.deepEqual(
          (yield* h.starts).map((cmd) => cmd.message.organizationSkillPaths?.map((s) => s.name)),
          [["design"], [], ["design", "review"], []],
        );
      }),
    ),
);
it.effect(
  "runs multiple human checkpoints, reuses setup, and reworks only the selected suffix",
  () =>
    test(
      Effect.gen(function* () {
        const h = yield* harness;
        const scope = yield* Scope.make();
        let runner = yield* h.newRunner.pipe(Effect.provideService(Scope.Scope, scope));
        const input = (yield* runner.handle(multiRequest())).progress!;
        assert.strictEqual(input.status, "awaiting_input");
        assert.isFalse(input.hasThread);
        assert.lengthOf(yield* h.starts, 0);
        const initialAnswer = checkpointResponse(input, "input", "Keep the prefix goal");
        yield* runner.handle(initialAnswer);
        assert.strictEqual((yield* h.starts)[0]!.bootstrap!.runSetupScript, true);
        yield* h.completeCurrent;
        yield* withBackground(h);
        const review = (yield* runner.handle(control("status"))).progress!;
        assert.strictEqual(review.status, "awaiting_review");
        const detail = (yield* settleResponse(h, runner, approve(review))).progress!;
        assert.strictEqual(detail.status, "awaiting_input");
        assert.lengthOf(yield* h.starts, 1);
        assert.strictEqual(yield* Queue.size(h.cleanups), 0);
        assert.isFalse((yield* Ref.get(h.currentThread))!.promptQueue!.preparation!.settled);
        yield* Scope.close(scope, Exit.void);
        runner = yield* h.newRunner;
        const restored = (yield* runner.handle(control("status"))).progress!;
        assert.strictEqual(restored.checkpoint!.checkpointId, detail.checkpoint!.checkpointId);
        yield* runner.handle(checkpointResponse(restored, "input", "Suffix requirement"));
        const second = (yield* h.starts)[1]!;
        assert.isUndefined(second.bootstrap);
        assert.include(second.message.text, "Keep the prefix goal");
        assert.include(second.message.text, "Suffix requirement");
        assert.strictEqual(second.threadId, review.threadId);
        yield* h.completeCurrent;
        const finalReview = (yield* runner.handle(control("status"))).progress!;
        assert.strictEqual(finalReview.checkpoint!.stepId, "final-review");
        yield* runner.handle(
          checkpointResponse(finalReview, "request_changes", "Please revise implementation"),
        );
        const rework = (yield* h.starts)[2]!;
        assert.isUndefined(rework.bootstrap);
        assert.strictEqual(rework.threadId, second.threadId);
        assert.include(rework.message.text, "Please revise implementation");
        assert.include(rework.message.text, "Keep the prefix goal");
        assert.notInclude(rework.message.text, "Suffix requirement");
        assert.strictEqual((yield* runner.handle(approve(finalReview))).outcome, "conflict");
        yield* h.completeCurrent;
        const freshReview = (yield* runner.handle(control("status"))).progress!;
        assert.strictEqual(freshReview.generation, 1);
        assert.notEqual(freshReview.checkpoint!.checkpointId, review.checkpoint!.checkpointId);
        const freshInput = (yield* settleResponse(h, runner, approve(freshReview))).progress!;
        assert.strictEqual(freshInput.status, "awaiting_input");
        assert.notEqual(freshInput.checkpoint!.checkpointId, detail.checkpoint!.checkpointId);
        assert.strictEqual(
          freshInput.responses!.filter((response) => response.operation === "input").length,
          2,
        );
      }),
    ),
);
it.effect("serializes competing Input responses and acknowledges an identical replay once", () =>
  test(
    Effect.gen(function* () {
      const h = yield* harness;
      const runner = yield* h.newRunner;
      const input = (yield* runner.handle(multiRequest())).progress!;
      const first = checkpointResponse(input, "input", "first answer");
      const second = { ...checkpointResponse(input, "input", "second answer"), userId: "teammate" };
      const replies = yield* Effect.all([runner.handle(first), runner.handle(second)], {
        concurrency: "unbounded",
      });
      assert.deepStrictEqual(replies.map((reply) => reply.outcome).sort(), [
        "accepted",
        "conflict",
      ]);
      assert.strictEqual((yield* runner.handle(first)).outcome, "accepted");
      assert.lengthOf(yield* h.starts, 1);
      assert.lengthOf((yield* runner.handle(control("status"))).progress!.responses!, 1);
    }),
  ),
);
it.effect(
  "keeps an accepted continuation waiting for capacity and cancellation prevents delivery",
  () =>
    test(
      Effect.gen(function* () {
        const h = yield* harness;
        const runner = yield* h.newRunner;
        const input = (yield* runner.handle(multiRequest())).progress!;
        const store = yield* Store.WorkflowRunStore;
        const run = (yield* store.get("job-1"))!;
        yield* store.save({
          ...run,
          jobId: "other",
          executionReserved: true,
          progress: {
            ...run.progress,
            threadId: ThreadId.make("workflow:other:agent"),
            status: "running",
          },
        });
        const waiting = (yield* runner.handle(checkpointResponse(input, "input", "queue this")))
          .progress!;
        assert.strictEqual(waiting.status, "waiting_capacity");
        assert.lengthOf(yield* h.starts, 0);
        yield* runner.handle(control("cancel"));
        const other = (yield* store.get("other"))!;
        yield* store.save({
          ...other,
          executionReserved: false,
          progress: { ...other.progress, status: "done" },
        });
        assert.strictEqual((yield* runner.handle(control("status"))).progress!.status, "cancelled");
        assert.lengthOf(yield* h.starts, 0);
      }),
    ),
);
it.effect(
  "completes an Agent-only workflow after final verification without a human approval",
  () =>
    test(
      Effect.gen(function* () {
        const h = yield* harness;
        const runner = yield* h.newRunner;
        yield* runner.handle({
          ...request(),
          control: {
            ...request().control,
            operation: "start",
            workflow: {
              ...workflow,
              definition: { ...workflow.definition, steps: [workflow.definition.steps[0]!] },
            },
          },
        });
        yield* h.completeCurrent;
        const done = (yield* settleResponse(h, runner, control("status"))).progress!;
        assert.strictEqual(done.status, "done");
        const progressEvents = (yield* Ref.get(h.commands)).filter(
          (command) =>
            command.type === "thread.activity.append" &&
            command.activity.kind === "workflow.progress",
        );
        assert.isTrue(
          progressEvents.some(
            (command) =>
              command.type === "thread.activity.append" &&
              command.activity.summary === "Workflow done",
          ),
        );
        assert.isNull((yield* (yield* Store.WorkflowRunStore).get("job-1"))!.approvedBy);
      }),
    ),
);

it.effect("wakes accepted continuations when capacity returns without replaying a response", () =>
  test(
    Effect.gen(function* () {
      const h = yield* harness;
      const runner = yield* h.newRunner;
      const input = (yield* runner.handle(multiRequest())).progress!;
      const store = yield* Store.WorkflowRunStore;
      const run = (yield* store.get("job-1"))!;
      yield* store.save({
        ...run,
        jobId: "other",
        executionReserved: true,
        progress: {
          ...run.progress,
          threadId: ThreadId.make("workflow:other:agent"),
          status: "running",
        },
      });
      yield* runner.handle(checkpointResponse(input, "input", "accepted while busy"));
      const other = (yield* store.get("other"))!;
      yield* store.save({
        ...other,
        executionReserved: false,
        progress: { ...other.progress, status: "done" },
      });
      yield* runner.handle(control("status"));
      yield* runner.handle(control("status"));
      assert.lengthOf(yield* h.starts, 1);
      assert.lengthOf((yield* runner.handle(control("status"))).progress!.responses!, 1);
    }),
  ),
);
it.effect(
  "blocks an intermediate changed result while allowing explicit rework on the same branch",
  () =>
    test(
      Effect.gen(function* () {
        const h = yield* harness;
        const runner = yield* h.newRunner;
        const input = (yield* runner.handle(multiRequest())).progress!;
        yield* runner.handle(checkpointResponse(input, "input", "goal"));
        yield* h.completeCurrent;
        const review = (yield* runner.handle(control("status"))).progress!;
        yield* Ref.set(h.workspaceTree, "changed-tree");
        const changed = (yield* settleResponse(h, runner, approve(review))).progress!;
        assert.include(changed.detail!, "files changed");
        assert.lengthOf(yield* h.starts, 1);
        assert.strictEqual(
          (yield* runner.handle(
            checkpointResponse(changed, "request_changes", "Include these edits"),
          )).outcome,
          "accepted",
        );
        assert.lengthOf(yield* h.starts, 2);
      }),
    ),
);
it.effect.each(["timeout", "files", "branch"] as const)(
  "automatic completion distinguishes retryable verification from a stop (%s)",
  (failure) =>
    test(
      Effect.gen(function* () {
        const h = yield* harness;
        const runner = yield* h.newRunner;
        yield* runner.handle({
          ...request(),
          control: {
            ...request().control,
            operation: "start",
            workflow: {
              ...workflow,
              definition: { ...workflow.definition, steps: [workflow.definition.steps[0]!] },
            },
          },
        });
        yield* h.completeCurrent;
        const gate = yield* Deferred.make<void>();
        yield* Ref.set(h.captureGate, gate);
        const pending = (yield* runner.handle(control("status"))).progress!;
        assert.strictEqual(pending.status, "finishing");
        assert.isTrue(pending.approvalPending);
        yield* Queue.take(h.captureStarted);

        if (failure === "timeout") {
          yield* TestClock.adjust("3 minutes");
        } else {
          if (failure === "files") yield* Ref.set(h.workspaceTree, "changed-tree");
          else yield* Ref.set(h.headAfterCapture, "changed-head");
          yield* Deferred.succeed(gate, undefined);
        }

        const stopped = yield* h.awaitRun(
          (run) =>
            run.progress.revision > pending.revision &&
            run.progress.status === "finishing" &&
            !run.progress.approvalPending,
        );
        const store = yield* Store.WorkflowRunStore;
        if (failure === "timeout") {
          assert.isTrue(stopped.progress.retryableApproval);
          assert.include(stopped.progress.detail!, "Retry approval");
          yield* Ref.set(h.captureGate, null);
          const resumed = yield* settleResponse(h, runner, approve(stopped.progress));
          assert.strictEqual(resumed.outcome, "accepted");
          assert.strictEqual(resumed.progress?.status, "done");
          assert.isNull((yield* store.get("job-1"))!.approvedBy);
        } else {
          assert.isFalse(stopped.progress.retryableApproval);
          assert.include(
            stopped.progress.detail!,
            failure === "files" ? "files changed" : "branch changed",
          );
          assert.include(stopped.progress.detail!, "Cancel");
          yield* Ref.set(h.workspaceTree, "prepared-tree");
          yield* Ref.set(h.head, "base-sha");
          yield* Ref.set(h.headAfterCapture, null);
          yield* Ref.set(h.captureGate, null);
          const refused = yield* runner.handle(approve(stopped.progress));
          assert.strictEqual(refused.outcome, "conflict");
          assert.strictEqual(refused.progress?.revision, stopped.progress.revision);
          assert.strictEqual(yield* Ref.get(h.captureCount), 1);
        }
      }),
    ),
);

it.effect(
  "automatic completion waits for background setup cleanup and releases live thread ownership",
  () =>
    test(
      Effect.gen(function* () {
        const h = yield* harness;
        const runner = yield* h.newRunner;
        yield* runner.handle({
          ...request(),
          control: {
            ...request().control,
            operation: "start",
            workflow: {
              ...workflow,
              definition: { ...workflow.definition, steps: [workflow.definition.steps[0]!] },
            },
          },
        });
        yield* h.completeCurrent;
        yield* withBackground(h);
        const finishing = (yield* runner.handle(control("status"))).progress!;
        assert.strictEqual(finishing.status, "finishing");
        assert.isTrue(finishing.approvalPending);
        yield* Queue.take(h.cleanups);
        yield* Queue.offer(h.cleanupOutcomes, null);
        const done = yield* h.awaitRun((run) => run.progress.status === "done");
        assert.isNull(done.approvedBy);
        assert.isFalse(done.executionReserved);
        // The command receipt is appended after the state write; a status read drains the runner's mutex.
        yield* runner.handle(control("status"));
        const activities = (yield* Ref.get(h.commands)).filter(
          (command) => command.type === "thread.activity.append",
        );
        assert.isTrue(
          activities.some(
            (command) =>
              command.type === "thread.activity.append" &&
              command.activity.summary === "Workflow done",
          ),
        );
      }),
    ),
);

it.effect.each(["before", "after"] as const)(
  "recovers a later Agent prompt %s acceptance with its same turn identity and worktree",
  (outage) =>
    test(
      Effect.gen(function* () {
        const h = yield* harness;
        const scope = yield* Scope.make();
        const runner = yield* h.newRunner.pipe(Effect.provideService(Scope.Scope, scope));
        const input = (yield* runner.handle(multiRequest())).progress!;
        yield* runner.handle(checkpointResponse(input, "input", "goal"));
        yield* h.completeCurrent;
        const review = (yield* runner.handle(control("status"))).progress!;
        const details = (yield* settleResponse(h, runner, approve(review))).progress!;
        yield* Ref.set(h.promptOutage, outage);
        assert.strictEqual(
          (yield* Effect.flip(
            runner.handle(checkpointResponse(details, "input", "Later instructions")),
          ))._tag,
          "WorkflowRunnerError",
        );
        const accepted = (yield* (yield* Store.WorkflowRunStore).get("job-1"))!;
        assert.strictEqual(accepted.sequence!.cursor, 4);
        assert.isFalse(accepted.promptDispatched);
        yield* Scope.close(scope, Exit.void);
        const recovered = yield* h.newRunner;
        yield* recovered.handle(control("status"));
        const starts = yield* h.starts;
        assert.lengthOf(starts, 2);
        assert.isUndefined(starts[1]!.bootstrap);
        assert.strictEqual(starts[1]!.threadId, starts[0]!.threadId);
        assert.include(starts[1]!.message.text, "Later instructions");
        assert.isTrue((yield* (yield* Store.WorkflowRunStore).get("job-1"))!.promptDispatched);
      }),
    ),
);

it.effect(
  "reworks a job with a pinned provider identity but no saved sequence without replaying setup",
  () =>
    test(
      Effect.gen(function* () {
        const h = yield* harness;
        const runner = yield* h.newRunner;
        yield* runner.handle(request());
        yield* h.complete;
        const review = (yield* runner.handle(control("status"))).progress!;
        const store = yield* Store.WorkflowRunStore;
        const run = (yield* store.get("job-1"))!;
        yield* store.save({ ...run, sequence: undefined, promptDispatched: true, workflow });
        const rework = yield* runner.handle(
          checkpointResponse(review, "request_changes", "Revise this older result"),
        );
        assert.strictEqual(rework.outcome, "accepted");
        assert.strictEqual(rework.progress!.generation, 1);
        const starts = yield* h.starts;
        assert.lengthOf(starts, 2);
        assert.isUndefined(starts[1]!.bootstrap);
        assert.strictEqual(starts[1]!.threadId, starts[0]!.threadId);
      }),
    ),
);

it.effect.each(["driver", "account", "model", "instance-model-rule"] as const)(
  "rejects incompatible workflow providers before acceptance and Git: %s",
  (kind) =>
    test(
      Effect.gen(function* () {
        const h = yield* harness;
        const first = (yield* Ref.get(h.providers))[0]!;
        const nextId = ProviderInstanceId.make("second-provider");
        const next = {
          ...first,
          instanceId: nextId,
          driver: ProviderDriverKind.make(kind === "driver" ? "claudeAgent" : "codex"),
          continuation: {
            groupKey:
              kind === "account" || kind === "driver"
                ? "different-home"
                : first.continuation!.groupKey,
          },
          ...(kind === "instance-model-rule" ? { requiresNewThreadForModelChange: true } : {}),
        };
        yield* Ref.set(h.providers, [
          { ...first, ...(kind === "model" ? { requiresNewThreadForModelChange: true } : {}) },
          next,
        ]);
        const runner = yield* h.newRunner;
        const reply = yield* runner.handle({
          ...request(),
          control: {
            ...request().control,
            operation: "start",
            workflow: {
              ...workflow,
              definition: {
                ...workflow.definition,
                steps: [
                  ...workflow.definition.steps,
                  {
                    id: "next",
                    kind: "agent",
                    title: "Next",
                    instruction: "Continue",
                    modelSelection: {
                      instanceId: kind === "model" ? MODEL.instanceId : nextId,
                      model: kind === "model" ? "different-model" : MODEL.model,
                    },
                  },
                ],
              },
            },
          },
        });
        assert.strictEqual(reply.outcome, "unavailable");
        assert.include(reply.detail!, "Next");
        assert.isNull(yield* (yield* Store.WorkflowRunStore).get("job-1"));
        assert.strictEqual(yield* Ref.get(h.fetches), 0);
        assert.lengthOf(yield* h.starts, 0);
      }),
    ),
);
it.effect(
  "freezes inherited defaults and allows compatible instance/model changes and rework",
  () =>
    test(
      Effect.gen(function* () {
        const h = yield* harness;
        const first = (yield* Ref.get(h.providers))[0]!;
        const secondModel = {
          instanceId: ProviderInstanceId.make("codex-work"),
          model: "different-model",
        };
        yield* Ref.set(h.providers, [first, { ...first, instanceId: secondModel.instanceId }]);
        const configured = {
          ...multiWorkflow,
          definition: {
            ...multiWorkflow.definition,
            steps: multiWorkflow.definition.steps.map((step) =>
              step.id === "verify" && step.kind === "agent"
                ? { ...step, modelSelection: secondModel }
                : step,
            ),
          },
        };
        const runner = yield* h.newRunner;
        const input = (yield* runner.handle({
          ...request(),
          control: { ...request().control, operation: "start", workflow: configured },
        })).progress!;
        yield* Ref.update(h.projectState, (project) => ({
          ...project,
          defaultModelSelection: { ...MODEL, model: "edited-default" },
        }));
        yield* runner.handle(checkpointResponse(input, "input", "goal"));
        assert.deepStrictEqual((yield* h.starts)[0]!.modelSelection, MODEL);
        yield* h.completeCurrent;
        const review = (yield* runner.handle(control("status"))).progress!;
        const details = (yield* settleResponse(h, runner, approve(review))).progress!;
        yield* runner.handle(checkpointResponse(details, "input", "requirements"));
        assert.deepStrictEqual((yield* h.starts)[1]!.modelSelection, secondModel);
        yield* h.completeCurrent;
        const final = (yield* runner.handle(control("status"))).progress!;
        yield* runner.handle(checkpointResponse(final, "request_changes", "revise"));
        assert.deepStrictEqual((yield* h.starts)[2]!.modelSelection, MODEL);
      }),
    ),
);
it.effect.each(["first-agent", "next-agent", "rework", "restart", "legacy"] as const)(
  "pins provider resume identity across continuation: %s",
  (kind) =>
    test(
      Effect.gen(function* () {
        const h = yield* harness;
        const scope = yield* Scope.make();
        let runner = yield* h.newRunner.pipe(Effect.provideService(Scope.Scope, scope));
        const input = (yield* runner.handle(multiRequest())).progress!;
        let pending = input;
        if (kind !== "first-agent") {
          yield* runner.handle(checkpointResponse(input, "input", "goal"));
          yield* h.completeCurrent;
          const review = (yield* runner.handle(control("status"))).progress!;
          pending =
            kind === "rework"
              ? review
              : (yield* settleResponse(h, runner, approve(review))).progress!;
        }
        const store = yield* Store.WorkflowRunStore;
        const original = (yield* store.get("job-1"))!;
        if (kind === "legacy") yield* store.save({ ...original, providerContinuation: undefined });
        else
          yield* Ref.update(h.providers, (entries) =>
            entries.map((provider) => ({
              ...provider,
              continuation: { groupKey: "codex:changed-home" },
            })),
          );
        if (kind === "restart") {
          yield* Scope.close(scope, Exit.void);
          runner = yield* h.newRunner;
          pending = (yield* runner.handle(control("status"))).progress!;
        }
        const before = (yield* h.starts).length;
        const paused = (yield* runner.handle(
          checkpointResponse(pending, kind === "rework" ? "request_changes" : "input", "continue"),
        )).progress!;
        assert.strictEqual(paused.status, "paused");
        assert.isFalse(paused.retryablePreparation);
        assert.include(paused.detail!, "Cancel this job");
        assert.lengthOf(yield* h.starts, before);
        assert.deepStrictEqual(
          (yield* store.get("job-1"))!.providerContinuation,
          kind === "legacy" ? undefined : original.providerContinuation,
        );
        assert.isNotNull((yield* runner.handle(control("status"))).progress);
        const cancellation = (yield* runner.handle(control("cancel"))).progress!;
        if (before > 0) {
          assert.strictEqual(cancellation.status, "cancelling");
          yield* Ref.update(h.currentThread, (current) => ({
            ...current!,
            session: null,
            promptQueue: {
              ...current!.promptQueue!,
              preparation: {
                ...current!.promptQueue!.preparation!,
                state: "failed" as const,
                settled: true,
              },
            },
          }));
          assert.strictEqual(
            (yield* runner.handle(control("status"))).progress!.status,
            "cancelled",
          );
        } else assert.strictEqual(cancellation.status, "cancelled");
      }),
    ),
);
it.effect(
  "surfaces a durable enqueue rejection without retrying or releasing its reservation",
  () =>
    test(
      Effect.gen(function* () {
        const h = yield* harness;
        yield* Ref.set(h.promptOutage, "reject");
        const runner = yield* h.newRunner;
        const reply = (yield* runner.handle(request())).progress!;
        assert.strictEqual(reply.status, "paused");
        assert.include(reply.detail!, "durable enqueue rejection");
        assert.isFalse(reply.retryablePreparation);
        yield* runner.handle(control("status"));
        assert.lengthOf(yield* h.starts, 0);
        assert.isTrue(yield* (yield* Store.WorkflowRunStore).isExecuting());
        assert.strictEqual((yield* runner.handle(control("cancel"))).progress!.status, "cancelled");
      }),
    ),
);
it.effect.each(["success", "failed", "waiter-cancelled"] as const)(
  "cleanup completion wakes capacity without another status request: %s",
  (mode) =>
    test(
      Effect.gen(function* () {
        const h = yield* harness;
        const runner = yield* h.newRunner;
        const input = (yield* runner.handle(multiRequest())).progress!;
        yield* runner.handle(request("executing"));
        assert.strictEqual((yield* h.awaitPrompt).threadId, "workflow:executing:agent");
        const waiting = (yield* runner.handle(
          checkpointResponse(input, "input", "continue when free"),
        )).progress!;
        assert.strictEqual(waiting.status, "waiting_capacity");
        yield* Ref.update(h.currentThread, (current) => ({
          ...completed(current!),
          promptQueue: {
            ...completed(current!).promptQueue!,
            preparation: {
              ...completed(current!).promptQueue!.preparation!,
              script: backgroundScript,
              settled: false,
            },
          },
        }));
        yield* runner.handle(control("cancel", "executing"));
        yield* Queue.take(h.cleanups);
        yield* Ref.update(h.currentThread, (current) => ({
          ...current!,
          session: null,
          promptQueue: {
            ...current!.promptQueue!,
            preparation: {
              ...current!.promptQueue!.preparation!,
              state: "failed" as const,
              settled: true,
            },
          },
        }));
        if (mode === "waiter-cancelled") yield* runner.handle(control("cancel"));
        yield* Queue.offer(
          h.cleanupOutcomes,
          mode === "failed" ? "cleanup ownership uncertain" : null,
        );
        if (mode === "success") {
          assert.strictEqual((yield* h.awaitPrompt).threadId, "workflow:job-1:agent");
          assert.lengthOf(yield* h.starts, 2);
          const now = yield* Store.WorkflowRunStore;
          assert.isNull(yield* now.getByThread("workflow:executing:agent"));
          // A stale terminal event cannot dispatch an already-admitted successor again.
          yield* h.emit({
            sequence: 1,
            eventId: EventId.make("late-cleanup-event"),
            aggregateKind: "thread",
            aggregateId: ThreadId.make("workflow:executing:agent"),
            occurredAt: NOW,
            commandId: CommandId.make("late-cleanup-command"),
            causationEventId: null,
            correlationId: null,
            metadata: {},
            type: "thread.activity-appended",
            payload: {
              threadId: ThreadId.make("workflow:executing:agent"),
              activity: {
                id: EventId.make("late-cleanup-activity"),
                kind: "workflow.progress",
                tone: "info",
                summary: "Cancelled",
                payload: {},
                turnId: null,
                createdAt: NOW,
              },
            },
          });
          yield* runner.handle(control("status"));
          assert.lengthOf(yield* h.starts, 2);
        } else {
          yield* h.awaitRun(
            (run) =>
              run.jobId === "executing" &&
              (mode === "failed"
                ? !!run.progress.retryableCancellation
                : run.progress.status === "cancelled"),
          );
          assert.lengthOf(yield* h.starts, 1);
          if (mode === "failed")
            assert.isTrue(yield* (yield* Store.WorkflowRunStore).isExecuting());
        }
      }),
    ),
);

it.effect(
  "pauses legacy rework without a historical provider identity and retains its saved files and thread results",
  () =>
    test(
      Effect.gen(function* () {
        const h = yield* harness;
        const runner = yield* h.newRunner;
        yield* runner.handle(request());
        yield* h.complete;
        const review = (yield* runner.handle(control("status"))).progress!;
        const store = yield* Store.WorkflowRunStore;
        const saved = (yield* store.get("job-1"))!;
        const checkpoints = (yield* Ref.get(h.currentThread))!.checkpoints;
        yield* store.save({
          ...saved,
          sequence: undefined,
          providerContinuation: undefined,
          promptDispatched: true,
          workflow,
        });
        const rework = (yield* runner.handle(
          checkpointResponse(review, "request_changes", "Revise the legacy result"),
        )).progress!;
        assert.strictEqual(rework.status, "paused");
        assert.include(rework.detail!, "original provider compatibility is unavailable");
        assert.strictEqual((yield* store.get("job-1"))!.preparedHead, saved.preparedHead);
        assert.deepStrictEqual((yield* Ref.get(h.currentThread))!.checkpoints, checkpoints);
        assert.lengthOf(yield* h.starts, 1);
        assert.strictEqual(
          (yield* runner.handle(control("cancel"))).progress!.status,
          "cancelling",
        );
        yield* Ref.update(h.currentThread, (current) => ({
          ...current!,
          session: null,
          promptQueue: {
            ...current!.promptQueue!,
            preparation: {
              ...current!.promptQueue!.preparation!,
              state: "failed" as const,
              settled: true,
            },
          },
        }));
        assert.strictEqual((yield* runner.handle(control("status"))).progress!.status, "cancelled");
      }),
    ),
);

it.effect("retains capacity when stopped projection lacks provider proof", () =>
  Effect.gen(function* () {
    const h = yield* harness;
    yield* Ref.set(h.providerProof, false);
    const runner = yield* h.newRunner;
    yield* runner.handle(request());
    yield* h.awaitPrompt;
    yield* Ref.update(h.currentThread, (current) => ({
      ...current!,
      session: {
        threadId: current!.id,
        status: "stopped" as const,
        providerName: "codex",
        runtimeMode: "approval-required" as const,
        activeTurnId: null,
        lastError: null,
        updatedAt: NOW,
      },
      promptQueue: { ...current!.promptQueue!, preparation: undefined },
    }));
    const pending = (yield* runner.handle(control("cancel"))).progress!;
    assert.strictEqual(pending.status, "cancelling");
    assert.strictEqual(
      (yield* (yield* Store.WorkflowRunStore).get("job-1"))!.executionReserved,
      true,
    );
    yield* Ref.set(h.providerProof, true);
    assert.strictEqual((yield* runner.handle(control("status"))).progress?.status, "cancelled");
  }).pipe(Effect.provide(persistence)),
);

function manualRequest(
  progress: NonNullable<import("@t3tools/contracts/workflows").WorkflowControlResult["progress"]>,
  operation: "pause" | "resume",
  controlId = `${operation}-${progress.revision}`,
): WorkflowRequest {
  return {
    ...request(),
    control: {
      ...control("status").control,
      operation,
      controlId,
      expectedRevision: progress.revision,
    },
  };
}

it.effect("manual Pause preserves Input and Review checkpoints, previews and responses", () =>
  test(
    Effect.gen(function* () {
      const h = yield* harness;
      const runner = yield* h.newRunner;
      const input = (yield* runner.handle(multiRequest())).progress!;
      const paused = (yield* runner.handle(manualRequest(input, "pause"))).progress!;
      assert.strictEqual(paused.status, "paused");
      assert.strictEqual(paused.underlyingStatus, "awaiting_input");
      assert.strictEqual(paused.checkpoint!.checkpointId, input.checkpoint!.checkpointId);
      assert.isFalse(paused.hasThread);
      assert.lengthOf(yield* h.starts, 0);
      assert.strictEqual(
        (yield* runner.handle(checkpointResponse(paused, "input", "keep draft"))).outcome,
        "conflict",
      );
      const resumed = (yield* runner.handle(manualRequest(paused, "resume"))).progress!;
      assert.strictEqual(resumed.status, "awaiting_input");
      yield* runner.handle(checkpointResponse(resumed, "input", "keep answer"));
      yield* h.completeCurrent;
      yield* withBackground(h);
      const review = (yield* runner.handle(control("status"))).progress!;
      const reviewPaused = (yield* runner.handle(manualRequest(review, "pause"))).progress!;
      assert.strictEqual((yield* runner.handle(approve(reviewPaused))).outcome, "conflict");
      assert.strictEqual(yield* Queue.size(h.cleanups), 0);
      const restored = (yield* runner.handle(manualRequest(reviewPaused, "resume"))).progress!;
      assert.strictEqual(restored.checkpoint!.checkpointId, review.checkpoint!.checkpointId);
      assert.deepStrictEqual(restored.responses, review.responses);
      assert.strictEqual(restored.status, "awaiting_review");

      const progressUpdates = (yield* Ref.get(h.commands)).flatMap((command) =>
        command.type === "thread.activity.append" && command.activity.kind === "workflow.progress"
          ? [command.activity.payload]
          : [],
      );
      assert.deepEqual(progressUpdates.slice(-2), [
        { jobId: "job-1", repositoryId: "repo-1", status: "paused" },
        { jobId: "job-1", repositoryId: "repo-1", status: "awaiting_review" },
      ]);
    }),
  ),
);

it.effect(
  "manual Pause finishes one reserved Agent and blocks its automatic successor across restart",
  () =>
    test(
      Effect.gen(function* () {
        const h = yield* harness;
        const scope = yield* Scope.make();
        let runner = yield* h.newRunner.pipe(Effect.provideService(Scope.Scope, scope));
        const started = (yield* runner.handle({
          ...request(),
          control: {
            ...request().control,
            operation: "start",
            workflow: {
              ...workflow,
              definition: {
                ...workflow.definition,
                steps: [
                  workflow.definition.steps[0]!,
                  {
                    ...workflow.definition.steps[0]!,
                    id: "second-agent",
                  },
                  workflow.definition.steps[1]!,
                ],
              },
            },
          },
        })).progress!;
        const requested = (yield* runner.handle(manualRequest(started, "pause"))).progress!;
        assert.strictEqual(requested.manualPause?.state, "requested");
        assert.notEqual(requested.status, "paused");
        assert.lengthOf(yield* h.starts, 1);
        yield* h.completeCurrent;
        const paused = (yield* runner.handle(control("status"))).progress!;
        assert.strictEqual(paused.manualPause?.state, "paused");
        assert.strictEqual(paused.underlyingStatus, "waiting_capacity");
        assert.lengthOf(yield* h.starts, 1);
        const store = yield* Store.WorkflowRunStore;
        assert.isFalse((yield* store.get("job-1"))!.executionReserved);
        yield* Scope.close(scope, Exit.void);
        runner = yield* h.newRunner;
        const recovered = (yield* runner.handle(control("status"))).progress!;
        assert.strictEqual(recovered.status, "paused");
        assert.lengthOf(yield* h.starts, 1);
        yield* runner.handle(manualRequest(recovered, "resume"));
        const starts = yield* h.starts;
        assert.lengthOf(starts, 2);
        assert.isUndefined(starts[1]!.bootstrap);
        assert.strictEqual(starts[1]!.threadId, starts[0]!.threadId);
      }),
    ),
);

it.effect("manual Pause at the last Agent blocks final completion and setup cleanup", () =>
  test(
    Effect.gen(function* () {
      const h = yield* harness;
      const runner = yield* h.newRunner;
      const started = (yield* runner.handle({
        ...request(),
        control: {
          ...request().control,
          operation: "start",
          workflow: {
            ...workflow,
            definition: { ...workflow.definition, steps: [workflow.definition.steps[0]!] },
          },
        },
      })).progress!;
      yield* runner.handle(manualRequest(started, "pause"));
      yield* h.completeCurrent;
      yield* withBackground(h);
      const paused = (yield* runner.handle(control("status"))).progress!;
      assert.strictEqual(paused.status, "paused");
      assert.strictEqual(paused.underlyingStatus, "finishing");
      assert.strictEqual(yield* Queue.size(h.cleanups), 0);
      const store = yield* Store.WorkflowRunStore;
      assert.isUndefined((yield* store.get("job-1"))!.approvalAttempt);
      yield* runner.handle(manualRequest(paused, "resume"));
      yield* Queue.take(h.cleanups);
      yield* Queue.offer(h.cleanupOutcomes, null);
      assert.strictEqual(
        (yield* h.awaitRun((run) => run.progress.status === "done")).progress.status,
        "done",
      );
      assert.lengthOf(yield* h.starts, 1);
    }),
  ),
);

it.effect(
  "manual control retries are idempotent and an old Pause cannot reapply after Resume",
  () =>
    test(
      Effect.gen(function* () {
        const h = yield* harness;
        const runner = yield* h.newRunner;
        const input = (yield* runner.handle(multiRequest())).progress!;
        const pause = manualRequest(input, "pause", "stable-pause");
        const paused = (yield* runner.handle(pause)).progress!;
        const replay = (yield* runner.handle(pause)).progress!;
        assert.strictEqual(replay.revision, paused.revision);
        const collision = manualRequest(input, "resume", "stable-pause");
        assert.strictEqual((yield* runner.handle(collision)).outcome, "conflict");
        const resume = manualRequest(paused, "resume", "stable-resume");
        const resumed = (yield* runner.handle(resume)).progress!;
        assert.strictEqual((yield* runner.handle(resume)).progress?.revision, resumed.revision);
        assert.strictEqual((yield* runner.handle(pause)).outcome, "conflict");
        assert.isNull((yield* runner.handle(control("status"))).progress!.manualPause);
        yield* runner.handle(control("cancel"));
        assert.strictEqual((yield* runner.handle(resume)).outcome, "conflict");
        assert.lengthOf(yield* h.starts, 0);
      }),
    ),
);

it.effect("Resume removes only the manual hold and does not retry failed preparation", () =>
  test(
    Effect.gen(function* () {
      const h = yield* harness;
      const runner = yield* h.newRunner;
      const started = (yield* runner.handle(request())).progress!;
      yield* runner.handle(manualRequest(started, "pause"));
      yield* h.failPreparation;
      const failed = (yield* runner.handle(control("status"))).progress!;
      assert.strictEqual(failed.underlyingStatus, "paused");
      assert.strictEqual(failed.manualPause?.state, "requested");
      assert.strictEqual((yield* runner.handle(retryRequest(failed.revision))).outcome, "conflict");
      const resumed = (yield* runner.handle(manualRequest(failed, "resume"))).progress!;
      assert.strictEqual(resumed.status, "paused");
      assert.isNull(resumed.manualPause);
      assert.isTrue(resumed.retryablePreparation);
      assert.lengthOf(
        (yield* Ref.get(h.commands)).filter(
          (command) => command.type === "thread.preparation.retry",
        ),
        0,
      );
      assert.isTrue((yield* (yield* Store.WorkflowRunStore).get("job-1"))!.executionReserved);
    }),
  ),
);

it.effect("manual Pause survives unknown delivery and Resume never redelivers it", () =>
  test(
    Effect.gen(function* () {
      const h = yield* harness;
      const runner = yield* h.newRunner;
      const started = (yield* runner.handle(request())).progress!;
      yield* runner.handle(manualRequest(started, "pause"));
      let current = (yield* Ref.get(h.currentThread))!;
      current = {
        ...current,
        promptQueue: {
          ...current.promptQueue!,
          preparation: {
            ...current.promptQueue!.preparation!,
            state: "ready",
            settled: true,
          },
        },
      };
      const apply = Effect.fn(function* (command: Parameters<typeof decidePromptQueueCommand>[1]) {
        const events = yield* decidePromptQueueCommand(current, command, false);
        let state: OrchestrationReadModel = { ...createEmptyReadModel(NOW), threads: [current] };
        for (const event of events)
          state = yield* projectEvent(state, { ...event, sequence: state.snapshotSequence + 1 });
        current = state.threads[0]!;
      });
      yield* apply({
        type: "thread.prompt.enqueue",
        commandId: CommandId.make("pause-enqueue"),
        threadId: current.id,
        message: {
          messageId: MessageId.make("workflow:job-1:prompt"),
          text: "work",
          attachments: [],
        },
        runtimeMode: "approval-required",
        interactionMode: "default",
        createdAt: NOW,
      });
      yield* apply({
        type: "thread.prompt.claim",
        commandId: CommandId.make("pause-claim"),
        threadId: current.id,
        messageId: MessageId.make("workflow:job-1:prompt"),
        expectedRevision: current.promptQueue!.entries[0]!.revision,
        expectedControlRevision: current.promptQueue!.revision,
        createdAt: NOW,
      });
      yield* apply({
        type: "thread.prompt.unknown",
        commandId: CommandId.make("pause-unknown"),
        threadId: current.id,
        attemptId: CommandId.make("pause-claim"),
        detail: "Lost delivery acknowledgement",
        createdAt: NOW,
      });
      yield* Ref.set(h.currentThread, current);
      const uncertain = (yield* runner.handle(control("status"))).progress!;
      assert.strictEqual(uncertain.underlyingStatus, "paused");
      assert.isFalse(uncertain.retryablePreparation);
      yield* runner.handle(manualRequest(uncertain, "resume"));
      assert.lengthOf(yield* h.starts, 1);
      assert.isTrue((yield* (yield* Store.WorkflowRunStore).get("job-1"))!.executionReserved);
    }),
  ),
);

it.effect("manual Pause rejects unaccepted and legacy jobs without changing their ownership", () =>
  test(
    Effect.gen(function* () {
      const h = yield* harness;
      const runner = yield* h.newRunner;
      assert.strictEqual(
        (yield* runner.handle({
          ...request(),
          control: {
            ...control("status").control,
            operation: "pause",
            controlId: "no-job",
            expectedRevision: 0,
          },
        })).outcome,
        "conflict",
      );
      const started = (yield* runner.handle(request())).progress!;
      const store = yield* Store.WorkflowRunStore;
      const run = (yield* store.get("job-1"))!;
      yield* store.save({ ...run, sequence: undefined });
      assert.strictEqual(
        (yield* runner.handle(manualRequest(started, "pause"))).outcome,
        "unavailable",
      );
      assert.isTrue((yield* store.get("job-1"))!.executionReserved);
      assert.lengthOf(yield* h.starts, 1);
    }),
  ),
);

it.effect.each(["event", "restart", "lost-enqueue-reply"] as const)(
  "a requested Pause recovers the current step without duplicate delivery: %s",
  (mode) =>
    test(
      Effect.gen(function* () {
        const h = yield* harness;
        const scope = yield* Scope.make();
        let runner = yield* h.newRunner.pipe(Effect.provideService(Scope.Scope, scope));
        if (mode === "lost-enqueue-reply") {
          yield* Ref.set(h.promptOutage, "after");
          yield* runner.handle(request()).pipe(Effect.flip);
        } else yield* runner.handle(request());
        const store = yield* Store.WorkflowRunStore;
        const saved = (yield* store.get("job-1"))!;
        yield* runner.handle(manualRequest(saved.progress, "pause"));
        assert.lengthOf(yield* h.starts, 1);
        yield* h.completeCurrent;
        if (mode === "event") {
          const threadId = ThreadId.make("workflow:job-1:agent");
          yield* h.emit({
            sequence: 1,
            eventId: EventId.make("pause-completion"),
            aggregateKind: "thread",
            aggregateId: threadId,
            occurredAt: NOW,
            commandId: CommandId.make("pause-completion"),
            causationEventId: null,
            correlationId: null,
            metadata: {},
            type: "thread.activity-appended",
            payload: {
              threadId,
              activity: {
                id: EventId.make("pause-completion"),
                kind: "workflow.progress",
                tone: "info",
                summary: "Completed",
                payload: {},
                turnId: null,
                createdAt: NOW,
              },
            },
          });
          yield* h.awaitRun((run) => run.manualPause?.state === "paused");
        } else {
          yield* Scope.close(scope, Exit.void);
          runner = yield* h.newRunner;
        }
        const paused = (yield* runner.handle(control("status"))).progress!;
        assert.strictEqual(paused.manualPause?.state, "paused");
        assert.strictEqual(paused.underlyingStatus, "awaiting_review");
        assert.lengthOf(yield* h.starts, 1);
      }),
    ),
);

it.effect(
  "a paused capacity waiter stays held while other jobs run and Resume waits for its slot",
  () =>
    test(
      Effect.gen(function* () {
        const h = yield* harness;
        const runner = yield* h.newRunner;
        const input = (yield* runner.handle(multiRequest())).progress!;
        yield* runner.handle(request("other-job"));
        const waiting = (yield* runner.handle(
          checkpointResponse(input, "input", "wait for the slot"),
        )).progress!;
        assert.strictEqual(waiting.status, "waiting_capacity");
        const paused = (yield* runner.handle(manualRequest(waiting, "pause"))).progress!;
        assert.strictEqual(paused.manualPause?.state, "paused");
        assert.lengthOf(yield* h.starts, 1);
        const resumed = (yield* runner.handle(manualRequest(paused, "resume"))).progress!;
        assert.strictEqual(resumed.status, "waiting_capacity");
        assert.lengthOf(yield* h.starts, 1);
        const store = yield* Store.WorkflowRunStore;
        assert.isFalse((yield* store.get("job-1"))!.executionReserved);
        assert.isTrue((yield* store.get("other-job"))!.executionReserved);
      }),
    ),
);

it.effect("publishing runs outside the control mutex and keeps Pause at the action boundary", () =>
  test(
    Effect.gen(function* () {
      const h = yield* harness;
      const started = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const actionService = WorkflowActions.of({
        available: Effect.succeed(true),
        recover: () => Effect.succeed(true),
        execute: (id, io) =>
          Effect.gen(function* () {
            yield* Deferred.succeed(started, undefined);
            yield* Deferred.await(release);
            yield* Ref.set(h.head, "published-sha");
            yield* io.update((run) => ({
              ...changeWorkflowAction(run, id, (action) => ({
                ...action,
                state: "completed",
                phase: "done",
                commitSha: "published-sha",
              })),
              preparedHead: "published-sha",
            }));
          }),
      });
      const runner = yield* h.newRunner.pipe(Effect.provideService(WorkflowActions, actionService));
      const original = request();
      const start: WorkflowRequest = {
        ...original,
        control: {
          ...original.control,
          operation: "start",
          workflow: {
            ...workflow,
            definition: {
              ...workflow.definition,
              steps: [
                ...workflow.definition.steps,
                { id: "push", kind: "action", title: "Push branch", action: "push" },
              ],
            },
          },
        },
      };
      assert.equal((yield* runner.handle(start)).protocol, 9);
      yield* h.complete;
      const review = (yield* runner.handle(control("status"))).progress!;
      yield* runner.handle(approve(review));
      yield* Deferred.await(started);
      const running = (yield* runner.handle(control("status"))).progress!;
      const paused = yield* runner.handle({
        ...control("status"),
        control: {
          ...control("status").control,
          operation: "pause",
          controlId: "hold-push",
          expectedRevision: running.revision,
        },
      });
      assert.equal(paused.progress?.manualPause?.state, "requested");
      yield* Deferred.succeed(release, undefined);
      yield* h.awaitRun((run) => run.manualPause?.state === "paused");
      const held = (yield* runner.handle(control("status"))).progress!;
      assert.equal(held.manualPause?.state, "paused");
      assert.equal(held.actions?.[0]?.state, "completed");
      yield* runner.handle({
        ...control("status"),
        control: {
          ...control("status").control,
          operation: "resume",
          controlId: "resume-push",
          expectedRevision: held.revision,
        },
      });
      const done = (yield* settleResponse(h, runner, control("status"))).progress!;
      assert.equal(done.status, "done");
      assert.equal(
        (yield* (yield* Store.WorkflowRunStore).get("job-1"))?.preparedHead,
        "published-sha",
      );
      assert.equal((yield* h.starts).length, 1);
    }),
  ),
);

it.effect(
  "Cancel interrupts publishing and keeps controls responsive while native cleanup is uncertain",
  () =>
    test(
      Effect.gen(function* () {
        const h = yield* harness;
        const started = yield* Deferred.make<void>();
        const interrupted = yield* Deferred.make<void>();
        const recoveries = yield* Queue.unbounded<void>();
        const outcomes = yield* Queue.unbounded<boolean>();
        const service = WorkflowActions.of({
          available: Effect.succeed(true),
          execute: (id, io) =>
            Effect.gen(function* () {
              yield* io.update((run) =>
                changeWorkflowAction(run, id, (action) => ({
                  ...action,
                  commands: [
                    {
                      id: "command",
                      phase: "push",
                      pid: 42,
                      identity: "birth",
                      boot: { host: "host", session: "boot" },
                      stopped: false,
                      code: null,
                    },
                  ],
                })),
              );
              yield* Deferred.succeed(started, undefined);
              return yield* Effect.never;
            }).pipe(Effect.onInterrupt(() => Deferred.succeed(interrupted, undefined))),
          recover: (io) =>
            Effect.gen(function* () {
              yield* Queue.offer(recoveries, undefined);
              const stopped = yield* Queue.take(outcomes);
              if (stopped)
                yield* io.update((run) => ({
                  ...run,
                  actions: run.actions?.map((action) => ({
                    ...action,
                    commands: action.commands.map((command) => ({ ...command, stopped: true })),
                  })),
                }));
              return stopped;
            }),
        });
        const runner = yield* h.newRunner.pipe(Effect.provideService(WorkflowActions, service));
        const original = request();
        yield* runner.handle({
          ...original,
          control: {
            ...original.control,
            operation: "start",
            workflow: {
              ...workflow,
              definition: {
                ...workflow.definition,
                steps: [
                  ...workflow.definition.steps,
                  { id: "push", title: "Push branch", kind: "action", action: "push" },
                ],
              },
            },
          },
        });
        yield* h.complete;
        const review = (yield* runner.handle(control("status"))).progress!;
        yield* runner.handle(approve(review));
        yield* Deferred.await(started);
        assert.equal((yield* runner.handle(control("cancel"))).progress?.status, "cancelling");
        yield* Deferred.await(interrupted);
        yield* Queue.take(recoveries);
        assert.equal((yield* runner.handle(control("status"))).progress?.status, "cancelling");
        assert.isTrue(yield* (yield* Store.WorkflowRunStore).isExecuting());
        yield* Queue.offer(outcomes, false);
        const blocked = yield* h.awaitRun((run) => run.progress.retryableCancellation === true);
        assert.isTrue(blocked.executionReserved);
        assert.equal(blocked.actions?.[0]?.commands[0]?.stopped, false);
        yield* Ref.update(h.currentThread, (thread) => ({
          ...thread!,
          session: { ...thread!.session!, status: "stopped" as const },
        }));
        yield* Ref.set(h.providerProof, true);
        const retry = control("status");
        yield* runner.handle({
          ...retry,
          control: {
            ...retry.control,
            operation: "retry_cancellation",
            expectedRevision: blocked.progress.revision,
          },
        });
        yield* Queue.take(recoveries);
        yield* Queue.offer(outcomes, true);
        const cancelled = yield* h.awaitRun((run) => run.progress.status === "cancelled");
        assert.isFalse(cancelled.executionReserved);
        assert.isTrue(cancelled.actions![0]!.commands[0]!.stopped);
        assert.equal((yield* h.starts).length, 1);
      }),
    ),
);

/** Persist the state a crash leaves; gracefully stopping a worker would mark it uncertain. */
const seedPublishingRecovery = Effect.fn(function* (
  h: Effect.Success<typeof harness>,
  operation: Store.WorkflowActionRecord["operation"] = "push",
  successor = false,
) {
  const bootstrap = yield* h.newRunner;
  yield* bootstrap.handle(request());
  yield* h.complete;
  yield* bootstrap.handle(control("status"));
  const store = yield* Store.WorkflowRunStore;
  const saved = (yield* store.get("job-1"))!;
  const checkpoint = saved.progress.checkpoint;
  if (!checkpoint || checkpoint.kind === "input")
    return yield* Effect.die("Publishing recovery needs the saved Agent checkpoint.");
  const stepId = operation === "push" ? "push" : "pr";
  const action: Store.WorkflowActionRecord = {
    actionId: `workflow:job-1:action:${stepId}:0`,
    stepId,
    generation: 0,
    operation,
    state: "running",
    phase: operation === "push" ? "push" : "pull_request",
    parent: "base-sha",
    tree: "prepared-tree",
    checkpointRef: checkpoint.checkpointRef,
    commitMessage: "Implement",
    commitSha: operation === "push" ? "published-sha" : null,
    oldRemoteSha: null,
    prTitle: operation === "push" ? null : "Implement",
    prBody: operation === "push" ? null : "Saved body <!-- launchpad-workflow-job:job-1 -->",
    pullRequestUrl: null,
    detail: null,
    commands: [
      {
        id: "saved-command",
        phase: operation === "push" ? "push" : "pull_request",
        pid: 42,
        identity: "saved-birth",
        boot: { host: "host", session: "boot" },
        stopped: false,
        code: 0,
      },
    ],
  };
  const run: Store.WorkflowRun = {
    ...saved,
    workflow: {
      ...saved.workflow,
      definition: {
        ...saved.workflow.definition,
        steps: [
          ...saved.workflow.definition.steps,
          { id: "push", kind: "action", title: "Push", action: "push" },
          ...(operation === "open_pull_request" || successor
            ? [
                {
                  id: "pr",
                  kind: "action" as const,
                  title: "Open PR",
                  action: "open_pull_request" as const,
                },
              ]
            : []),
        ],
      },
    },
    sequence: {
      ...saved.sequence!,
      cursor: operation === "push" ? 2 : 3,
      completed: [
        ...saved.sequence!.completed,
        { stepId: "review", generation: 0, checkpoint: null, head: null },
        ...(operation === "open_pull_request"
          ? [{ stepId: "push", generation: 0, checkpoint: null, head: "published-sha" }]
          : []),
      ],
    },
    preparedHead: "published-sha",
    publication: {
      remoteName: "origin",
      remoteUrl: "https://github.com/acme/repo.git",
      publishedHead: operation === "open_pull_request" ? "published-sha" : null,
      pullRequestUrl: null,
    },
    manualPause: { state: "requested", promptId: `workflow:job-1:step:${stepId}:0:prompt` },
    lastManualControl: {
      operation: "pause",
      controlId: "saved-pause",
      expectedRevision: saved.progress.revision,
    },
    executionReserved: true,
    progress: { ...saved.progress, status: "running", checkpoint: null, stepId },
    actions: [
      ...(operation === "open_pull_request"
        ? [
            {
              ...action,
              actionId: "workflow:job-1:action:push:0",
              stepId: "push",
              operation: "push" as const,
              state: "completed" as const,
              phase: "done" as const,
              commitSha: "published-sha",
              commands: [],
            },
          ]
        : []),
      action,
    ],
  };
  yield* Ref.set(h.head, "published-sha");
  return yield* store.save(run);
});

for (const status of ["done", "cancelled", "failed"] as const)
  for (const completedAction of [false, true])
    it.effect(
      `terminal ${status} never restarts publishing with ${completedAction ? "completed" : "absent"} intent`,
      () =>
        test(
          Effect.gen(function* () {
            const h = yield* harness;
            const seed = yield* seedPublishingRecovery(h);
            const store = yield* Store.WorkflowRunStore;
            const terminal = yield* store.save({
              ...seed,
              manualPause: null,
              executionReserved: false,
              progress: { ...seed.progress, status },
              actions: completedAction
                ? seed.actions!.map((action) => ({
                    ...action,
                    state: "completed",
                    phase: "done",
                    commands: [],
                  }))
                : [],
            });
            let executions = 0;
            let recoveries = 0;
            const runner = yield* h.newRunner.pipe(
              Effect.provideService(
                WorkflowActions,
                WorkflowActions.of({
                  available: Effect.succeed(true),
                  execute: () =>
                    Effect.sync(() => {
                      executions++;
                    }).pipe(Effect.andThen(Effect.never)),
                  recover: () =>
                    Effect.sync(() => {
                      recoveries++;
                      return true;
                    }),
                }),
              ),
            );
            for (let index = 0; index < 2; index++)
              assert.equal((yield* runner.handle(control("status"))).progress?.status, status);
            yield* runner.handle(control("cancel"));
            yield* runner.handle({
              ...control("status"),
              control: {
                ...control("status").control,
                operation: "retry_action",
                actionId: "workflow:job-1:action:push:0",
                expectedRevision: terminal.progress.revision,
              },
            });
            assert.deepEqual(yield* store.get("job-1"), terminal);
            assert.equal(executions, 0);
            assert.equal(recoveries, 0);
            assert.lengthOf(yield* h.starts, 1);
            assert.isFalse(yield* store.isExecuting());
          }),
        ),
    );

for (const operation of ["push", "open_pull_request"] as const)
  it.effect(
    `requested Pause recovers reserved ${operation} once and blocks its next boundary`,
    () =>
      test(
        Effect.gen(function* () {
          const h = yield* harness;
          const seed = yield* seedPublishingRecovery(h, operation, operation === "push");
          const store = yield* Store.WorkflowRunStore;
          yield* store.save({
            ...seed,
            jobId: "other-job",
            manualPause: null,
            lastManualControl: undefined,
            workflow: {
              ...seed.workflow,
              definition: { ...seed.workflow.definition, steps: workflow.definition.steps },
            },
            worktreePath: null,
            preparedHead: null,
            promptDispatched: false,
            executionReserved: false,
            publication: undefined,
            actions: [],
            sequence: {
              ...seed.sequence!,
              cursor: 0,
              started: false,
              completed: [],
              responses: [],
            },
            progress: {
              ...seed.progress,
              threadId: ThreadId.make("workflow:other-job:agent"),
              status: "waiting_capacity",
              stepId: "agent",
              checkpoint: null,
            },
          });
          const started = yield* Deferred.make<void>();
          const stopped = yield* Deferred.make<void>();
          const ids: string[] = [];
          const recover = (io: WorkflowActionIO) =>
            Deferred.await(stopped).pipe(
              Effect.andThen(
                io.update((run) => ({
                  ...run,
                  actions: run.actions?.map((action) => ({
                    ...action,
                    commands: action.commands.map((command) => ({ ...command, stopped: true })),
                  })),
                })),
              ),
              Effect.as(true),
            );
          const runner = yield* h.newRunner.pipe(
            Effect.provideService(
              WorkflowActions,
              WorkflowActions.of({
                available: Effect.succeed(true),
                recover,
                execute: (id, io) =>
                  Effect.gen(function* () {
                    ids.push(id);
                    yield* Deferred.succeed(started, undefined);
                    yield* recover(io);
                    yield* io.update((run) => ({
                      ...changeWorkflowAction(run, id, (action) => ({
                        ...action,
                        state: "completed",
                        phase: "done",
                        commitSha: "published-sha",
                      })),
                      publication: {
                        ...run.publication!,
                        publishedHead: "published-sha",
                        pullRequestUrl:
                          operation === "open_pull_request"
                            ? "https://github.com/acme/repo/pull/17"
                            : null,
                      },
                    }));
                  }),
              }),
            ),
          );
          yield* Deferred.await(started);
          for (let index = 0; index < 2; index++) {
            const active = (yield* runner.handle(control("status"))).progress!;
            assert.equal(active.manualPause?.state, "requested");
            assert.equal(active.status, "running");
          }
          assert.isTrue(yield* store.isExecuting());
          assert.isFalse((yield* store.get("other-job"))!.executionReserved);
          assert.deepEqual(ids, [seed.actions!.at(-1)!.actionId]);
          yield* Deferred.succeed(stopped, undefined);
          const paused = yield* h.awaitRun((run) => run.manualPause?.state === "paused");
          assert.isFalse(paused.executionReserved);
          assert.equal(paused.sequence!.cursor, seed.sequence!.cursor + 1);
          assert.equal(
            paused.progress.status,
            operation === "push" ? "waiting_capacity" : "finishing",
          );
          assert.deepEqual(paused.lastManualControl, seed.lastManualControl);
          assert.deepEqual(
            paused.actions!.at(-1)!.commands,
            seed.actions!.at(-1)!.commands.map((command) => ({ ...command, stopped: true })),
          );
          assert.equal(paused.actions!.at(-1)!.prBody, seed.actions!.at(-1)!.prBody);
          assert.lengthOf(
            (yield* h.starts).filter((command) => command.threadId === seed.progress.threadId),
            1,
          );
          assert.isUndefined(paused.approvalAttempt);
          assert.equal(yield* Queue.size(h.cleanups), 0);
          yield* runner.handle(control("status"));
          assert.lengthOf(ids, 1);
          yield* h.awaitRun((run) => run.jobId === "other-job" && run.executionReserved);
          assert.isTrue((yield* store.get("other-job"))!.executionReserved);
          assert.equal((yield* store.get("job-1"))!.manualPause?.state, "paused");
        }),
      ),
  );

for (const excluded of ["uncertain", "failed", "paused", "unreserved", "missing-intent"] as const)
  it.effect(`requested-hold recovery does not admit ${excluded} actions`, () =>
    test(
      Effect.gen(function* () {
        const h = yield* harness;
        const seed = yield* seedPublishingRecovery(h);
        const store = yield* Store.WorkflowRunStore;
        yield* store.save({
          ...seed,
          executionReserved: excluded !== "unreserved" && excluded !== "paused",
          manualPause: { state: excluded === "paused" ? "paused" : "requested", promptId: "saved" },
          actions:
            excluded === "missing-intent"
              ? []
              : seed.actions!.map((action) => ({
                  ...action,
                  state: excluded === "uncertain" || excluded === "failed" ? excluded : "running",
                })),
        });
        let executions = 0;
        const runner = yield* h.newRunner.pipe(
          Effect.provideService(
            WorkflowActions,
            WorkflowActions.of({
              available: Effect.succeed(true),
              recover: () => Effect.succeed(true),
              execute: () =>
                Effect.sync(() => {
                  executions++;
                }).pipe(Effect.andThen(Effect.never)),
            }),
          ),
        );
        yield* runner.handle(control("status"));
        assert.equal(executions, 0);
        assert.equal((yield* store.get("job-1"))!.sequence!.cursor, seed.sequence!.cursor);
        assert.lengthOf(yield* h.starts, 1);

        if (excluded === "unreserved") {
          assert.isTrue(
            (yield* Ref.get(h.commands)).some(
              (command) =>
                command.type === "thread.activity.append" &&
                command.activity.kind === "workflow.progress" &&
                command.activity.summary === "Workflow manually paused",
            ),
          );
        }
      }),
    ),
  );

it.effect("requested-hold recovery keeps ownership when stopping cannot be proven", () =>
  test(
    Effect.gen(function* () {
      const h = yield* harness;
      yield* seedPublishingRecovery(h);
      const recover = () => Effect.succeed(false);
      const runner = yield* h.newRunner.pipe(
        Effect.provideService(
          WorkflowActions,
          WorkflowActions.of({
            available: Effect.succeed(true),
            recover,
            execute: () =>
              recover().pipe(
                Effect.andThen(
                  Effect.fail(new WorkflowActionError({ message: "Cleanup unconfirmed" })),
                ),
              ),
          }),
        ),
      );
      yield* runner.handle(control("status"));
      const failed = yield* h.awaitRun((run) => run.actions?.at(-1)?.state === "uncertain");
      assert.isTrue(failed.executionReserved);
      assert.equal(failed.manualPause?.state, "requested");
      assert.include(failed.progress.detail!, "Cleanup unconfirmed");
      assert.isFalse(failed.actions!.at(-1)!.commands[0]!.stopped);
    }),
  ),
);

it.effect("Resume during reserved-action recovery does not launch a second worker", () =>
  test(
    Effect.gen(function* () {
      const h = yield* harness;
      yield* seedPublishingRecovery(h);
      const started = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      let executions = 0;
      const runner = yield* h.newRunner.pipe(
        Effect.provideService(
          WorkflowActions,
          WorkflowActions.of({
            available: Effect.succeed(true),
            recover: () => Effect.succeed(true),
            execute: (id, io) =>
              Effect.gen(function* () {
                executions++;
                yield* Deferred.succeed(started, undefined);
                yield* Deferred.await(release);
                yield* io.update((run) => ({
                  ...changeWorkflowAction(run, id, (action) => ({
                    ...action,
                    state: "completed",
                    phase: "done",
                    commitSha: "published-sha",
                    commands: action.commands.map((command) => ({ ...command, stopped: true })),
                  })),
                }));
              }),
          }),
        ),
      );
      yield* Deferred.await(started);
      const active = (yield* runner.handle(control("status"))).progress!;
      yield* runner.handle(manualRequest(active, "resume"));
      yield* runner.handle(control("status"));
      assert.equal(executions, 1);
      yield* Deferred.succeed(release, undefined);
      yield* h.awaitRun((run) => run.progress.status === "done");
      assert.equal(executions, 1);
    }),
  ),
);

it.effect("Cancel during held recovery retains a late completed action without advancing it", () =>
  test(
    Effect.gen(function* () {
      const h = yield* harness;
      const seed = yield* seedPublishingRecovery(h, "push", true);
      const savedReceipt = yield* Deferred.make<void>();
      const runner = yield* h.newRunner.pipe(
        Effect.provideService(
          WorkflowActions,
          WorkflowActions.of({
            available: Effect.succeed(true),
            recover: () => Effect.succeed(true),
            execute: (id, io) =>
              Effect.gen(function* () {
                yield* io.update((run) =>
                  changeWorkflowAction(run, id, (action) => ({
                    ...action,
                    state: "completed",
                    phase: "done",
                    commands: action.commands.map((command) => ({ ...command, stopped: true })),
                  })),
                );
                yield* Deferred.succeed(savedReceipt, undefined);
                return yield* Effect.never;
              }),
          }),
        ),
      );
      yield* Deferred.await(savedReceipt);
      yield* Ref.set(h.providerProof, true);
      yield* Ref.update(h.currentThread, (thread) => ({ ...thread!, session: null }));
      yield* runner.handle(control("cancel"));
      const cancelled = yield* h.awaitRun((run) => run.progress.status === "cancelled");
      assert.equal(cancelled.actions!.at(-1)!.state, "completed");
      assert.equal(cancelled.sequence!.cursor, seed.sequence!.cursor);
      assert.isFalse(cancelled.executionReserved);
      assert.equal((yield* runner.handle(control("status"))).progress?.status, "cancelled");
      assert.lengthOf(yield* h.starts, 1);
    }),
  ),
);

const automationOrigin: WorkflowOrigin = {
  kind: "automation",
  organizationId: "org-1",
  repositoryId: "repo-1",
  workflowId: "workflow-1",
  source: {
    provider: "linear",
    applicationId: "app",
    workspaceId: "workspace",
    connectionId: "connection",
    grantId: "grant",
  },
  occurrenceId: "event-1",
};
const automated = <T extends WorkflowRequest>(input: T) => {
  const { userId: _userId, ...rest } = input;
  return { ...rest, origin: automationOrigin };
};
const linearStatusAutomation = {
  enabled: true,
  trigger: {
    provider: "linear",
    event: "entered_status",
    connectionId: automationOrigin.source.connectionId,
    grantId: automationOrigin.source.grantId,
    teamId: "team",
    labelIds: [],
    stateId: "todo",
  },
  statusUpdates: { inProgressStateId: "started", readyForReviewStateId: "reviewing" },
} satisfies NonNullable<RepositoryWorkflow["automation"]>;

it.effect("reports Linear progress only when the Agent is admitted and Review is ready", () =>
  test(
    Effect.gen(function* () {
      const h = yield* harness;
      const scope = yield* Scope.make();
      const { access } = yield* workflowAccess(h);
      const runner = yield* h.newRunner.pipe(
        Effect.provideService(RepositoryAccess, access),
        Effect.provideService(Scope.Scope, scope),
      );
      const start = request();
      const status = automated(control("status"));
      const launched = yield* runner.handle(
        automated({
          ...start,
          control: {
            ...start.control,
            workflow: { ...workflow, automation: linearStatusAutomation },
          },
        }),
      );
      assert.equal(launched.outcome, "accepted");
      assert.isUndefined(launched.progress?.linearStatus);
      yield* h.awaitPrompt;
      const admitCurrent = Effect.gen(function* () {
        const messageId = (yield* h.starts).at(-1)!.message.messageId;
        yield* Ref.update(h.currentThread, (current) => ({
          ...current!,
          promptQueue: {
            ...current!.promptQueue!,
            admissions: completed(current!, messageId).promptQueue!.admissions,
          },
        }));
        return (yield* runner.handle(status)).progress!;
      });
      assert.isUndefined((yield* runner.handle(status)).progress?.linearStatus);
      const working = yield* admitCurrent;
      assert.equal(working.linearStatus?.phase, "in_progress");
      yield* h.completeCurrent;
      const review = (yield* runner.handle(status)).progress!;
      assert.equal(review.linearStatus?.phase, "ready_for_review");
      assert.isAbove(review.linearStatus!.revision, working.linearStatus!.revision);

      const waitingForRework = yield* runner.handle({
        ...automated(checkpointResponse(review, "request_changes", "Revise this result")),
        requestedBy: "bob",
      });
      assert.equal(waitingForRework.outcome, "accepted");
      assert.deepEqual(waitingForRework.progress?.linearStatus, review.linearStatus);
      yield* h.awaitPrompt;
      const reworking = yield* admitCurrent;
      assert.equal(reworking.linearStatus?.phase, "in_progress");
      assert.isAbove(reworking.linearStatus!.revision, review.linearStatus!.revision);
      yield* h.completeCurrent;
      const newReview = (yield* runner.handle(status)).progress!;
      assert.equal(newReview.linearStatus?.phase, "ready_for_review");
      assert.isAbove(newReview.linearStatus!.revision, reworking.linearStatus!.revision);
      yield* Scope.close(scope, Exit.void);
      const restarted = yield* h.newRunner.pipe(Effect.provideService(RepositoryAccess, access));
      assert.deepEqual(
        (yield* restarted.handle(status)).progress?.linearStatus,
        newReview.linearStatus,
      );
    }),
  ),
);

it.effect("keeps a manual starter when legacy proofs come from another reviewer", () =>
  test(
    Effect.gen(function* () {
      const h = yield* harness;
      const runner = yield* h.newRunner;
      yield* runner.handle(request());
      yield* h.complete;
      const review = (yield* runner.handle({ ...control("status"), userId: "bob" })).progress!;
      yield* runner.handle({
        ...checkpointResponse(review, "request_changes", "Please revise"),
        userId: "bob",
      });
      const saved = (yield* (yield* Store.WorkflowRunStore).get("job-1"))!;
      assert.deepStrictEqual(saved.origin, { kind: "manual", userId: "user-1" });
      assert.equal(saved.sequence?.responses[0]?.userId, "bob");
      assert.equal((yield* h.starts).at(-1)?.author?.userId, "user-1");
    }),
  ),
);
it.effect(
  "automation retains its origin through human rework and restart, and rejects takeover",
  () =>
    test(
      Effect.gen(function* () {
        const h = yield* harness;
        const baseAccess = yield* RepositoryAccess;
        const permitted = yield* Ref.make(true);
        const access = {
          ...baseAccess,
          requireWorkflowProject: () =>
            Ref.get(permitted).pipe(
              Effect.flatMap((allowed) =>
                allowed
                  ? Effect.void
                  : Effect.fail(
                      new EnvironmentAuthorizationError({
                        message: "removed",
                        requiredScope: "orchestration:read",
                      }),
                    ),
              ),
            ),
        };
        // The fixture checks policy failure through the same typed authorization channel.
        const scoped = yield* Scope.make();
        let runner = yield* h.newRunner.pipe(
          Effect.provideService(RepositoryAccess, access),
          Effect.provideService(Scope.Scope, scoped),
        );
        const start = automated(request());
        assert.equal((yield* runner.handle(start)).protocol, 9);
        assert.equal((yield* runner.handle(start)).protocol, 9);
        assert.lengthOf(yield* h.starts, 1);
        const first = (yield* h.starts)[0]!;
        assert.isUndefined(first.author);
        assert.deepStrictEqual(first.workflowOrigin, {
          kind: "automation",
          jobId: "job-1",
          workflowId: "workflow-1",
          workflowName: workflow.definition.name,
        });
        yield* h.complete;
        const review = (yield* runner.handle(automated(control("status")))).progress!;
        assert.equal(
          (yield* runner.handle(automated(checkpointResponse(review, "request_changes", "revise"))))
            .outcome,
          "conflict",
        );
        yield* runner.handle({
          ...automated(checkpointResponse(review, "request_changes", "revise")),
          requestedBy: "bob",
        });
        const store = yield* Store.WorkflowRunStore;
        assert.equal((yield* store.get("job-1"))?.sequence?.responses[0]?.userId, "bob");
        assert.isUndefined((yield* h.starts).at(-1)?.author);
        const count = (yield* h.starts).length;
        const altered = { ...automationOrigin, occurrenceId: "other" };
        assert.equal(
          (yield* runner.handle({ ...automated(control("status")), origin: altered })).outcome,
          "conflict",
        );
        assert.equal((yield* runner.handle(control("status"))).outcome, "conflict");
        assert.lengthOf(yield* h.starts, count);
        yield* Scope.close(scoped, Exit.void);
        runner = yield* h.newRunner.pipe(Effect.provideService(RepositoryAccess, access));
        assert.deepStrictEqual((yield* store.get("job-1"))?.origin, automationOrigin);
        yield* Ref.set(permitted, false);
        assert.include(
          (yield* runner.handle(automated(control("status")))).progress!.detail!,
          "Repository access",
        );
        assert.lengthOf(yield* h.starts, count);
        const cancelled = yield* runner.handle({
          ...automated(control("cancel")),
          requestedBy: "bob",
        });
        assert.equal(cancelled.progress?.status, "cancelling");
        assert.deepStrictEqual((yield* store.get("job-1"))?.origin, automationOrigin);
      }),
    ),
);

it.effect(
  "legacy cancellation before acceptance remains target-bound across different humans",
  () =>
    test(
      Effect.gen(function* () {
        const h = yield* harness;
        const runner = yield* h.newRunner;
        assert.equal(
          (yield* runner.handle({ ...control("cancel"), userId: "bob" })).outcome,
          "cancelled",
        );
        assert.equal((yield* runner.handle(request())).outcome, "cancelled");
        assert.lengthOf(yield* h.starts, 0);
        assert.isUndefined(
          (yield* (yield* Store.WorkflowRunStore).getCancellation("job-1"))?.origin,
        );
      }),
    ),
);
it.effect(
  "automatic cancellation tombstones bind the full origin and remain readable after access removal",
  () =>
    test(
      Effect.gen(function* () {
        const h = yield* harness;
        const baseAccess = yield* RepositoryAccess;
        const allowed = yield* Ref.make(true);
        const access = {
          ...baseAccess,
          requireWorkflowProject: () =>
            Ref.get(allowed).pipe(
              Effect.flatMap((ready) =>
                ready
                  ? Effect.void
                  : Effect.fail(
                      new EnvironmentAuthorizationError({
                        message: "removed",
                        requiredScope: "orchestration:read",
                      }),
                    ),
              ),
            ),
        };
        const runner = yield* h.newRunner.pipe(Effect.provideService(RepositoryAccess, access));
        assert.equal(
          (yield* runner.handle({ ...automated(control("cancel")), requestedBy: "bob" })).outcome,
          "cancelled",
        );
        yield* Ref.set(allowed, false);
        assert.equal((yield* runner.handle(automated(control("status")))).outcome, "cancelled");
        assert.equal(
          (yield* runner.handle({
            ...automated(request()),
            origin: { ...automationOrigin, occurrenceId: "other" },
          })).outcome,
          "conflict",
        );
        assert.equal((yield* runner.handle(request())).outcome, "conflict");
        assert.lengthOf(yield* h.starts, 0);
      }),
    ),
);

const decodeWorkflowResult = Schema.decodeUnknownSync(WorkflowControlResult);
const automationAccess = Effect.gen(function* () {
  const base = yield* RepositoryAccess;
  const allowed = yield* Ref.make(true);
  return {
    allowed,
    service: {
      ...base,
      requireWorkflowProject: () =>
        Ref.get(allowed).pipe(
          Effect.flatMap((ok) =>
            ok
              ? Effect.void
              : Effect.fail(
                  new EnvironmentAuthorizationError({
                    message: "removed",
                    requiredScope: "orchestration:read",
                  }),
                ),
          ),
        ),
    },
  };
});
it.effect("releases capacity after automation completion despite repository access removal", () =>
  test(
    Effect.gen(function* () {
      const h = yield* harness;
      const access = yield* automationAccess;
      const runner = yield* h.newRunner.pipe(
        Effect.provideService(RepositoryAccess, access.service),
      );
      yield* runner.handle(automated(request()));
      yield* Ref.set(access.allowed, false);
      yield* h.complete;
      const review = (yield* runner.handle(automated(control("status")))).progress!;
      const store = yield* Store.WorkflowRunStore;
      assert.equal(review.status, "awaiting_review");
      assert.isNotNull(review.checkpoint);
      assert.isFalse(yield* store.isExecuting());
      const revision = review.revision;
      assert.equal(
        (yield* runner.handle(automated(control("status")))).progress?.revision,
        revision,
      );
      assert.equal((yield* runner.handle(request("other-job"))).outcome, "accepted");
      assert.lengthOf(yield* h.starts, 2);
    }),
  ),
);
it.effect.each([false, true])(
  "current manual responses use the signed workflow protocol with publishing=%s",
  (publishing) =>
    test(
      Effect.gen(function* () {
        const h = yield* harness;
        const runner = yield* h.newRunner.pipe(
          Effect.provideService(WorkflowActions, {
            available: Effect.succeed(publishing),
            recover: () => Effect.succeed(true),
            execute: () => Effect.void,
          }),
        );
        const check = (response: WorkflowControlResult) =>
          assert.equal(decodeWorkflowResult(response).protocol, 9);
        check(yield* runner.handle(control("status")));
        check(yield* runner.handle(request()));
        yield* h.complete;
        const review = yield* runner.handle({ ...control("status"), userId: "bob" });
        check(review);
        check(
          yield* runner.handle({
            ...checkpointResponse(review.progress!, "request_changes", "revise"),
            userId: "bob",
          }),
        );
        assert.equal(
          (yield* runner.handle({
            ...control("status"),
            origin: { kind: "manual", userId: "user-1" },
          })).protocol,
          9,
        );
        check(yield* runner.handle(control("cancel")));
      }),
    ),
);
it.effect("cancels an unaccepted automation after access removal and fences a delayed Start", () =>
  test(
    Effect.gen(function* () {
      const h = yield* harness;
      const access = yield* automationAccess;
      yield* Ref.set(access.allowed, false);
      const scope = yield* Scope.make();
      let runner = yield* h.newRunner.pipe(
        Effect.provideService(RepositoryAccess, access.service),
        Effect.provideService(Scope.Scope, scope),
      );
      const cancel = { ...automated(control("cancel")), requestedBy: "bob" };
      assert.equal((yield* runner.handle(cancel)).outcome, "cancelled");
      assert.equal((yield* runner.handle(automated(control("status")))).outcome, "cancelled");
      yield* Scope.close(scope, Exit.void);
      runner = yield* h.newRunner.pipe(Effect.provideService(RepositoryAccess, access.service));
      assert.equal((yield* runner.handle(cancel)).outcome, "cancelled");
      yield* Ref.set(access.allowed, true);
      assert.equal((yield* runner.handle(automated(request()))).outcome, "cancelled");
      const store = yield* Store.WorkflowRunStore;
      assert.deepEqual((yield* store.getCancellation("job-1"))?.origin, automationOrigin);
      assert.isFalse(yield* store.isExecuting());
      assert.lengthOf(yield* h.starts, 0);
    }),
  ),
);

const completionEvent = (threadId: ThreadId): OrchestrationEvent => ({
  sequence: 1,
  eventId: EventId.make("completion-event"),
  aggregateKind: "thread",
  aggregateId: threadId,
  occurredAt: NOW,
  commandId: null,
  causationEventId: null,
  correlationId: null,
  metadata: {},
  type: "thread.activity-appended",
  payload: {
    threadId,
    activity: {
      id: EventId.make("completion-evidence"),
      kind: "workflow.progress",
      tone: "info",
      summary: "Completed",
      payload: {},
      turnId: null,
      createdAt: NOW,
    },
  },
});
it.effect.each(["status", "event", "restart"] as const)(
  "reconciles automation evidence and resumes a blocked successor via %s",
  (mode) =>
    test(
      Effect.gen(function* () {
        const h = yield* harness;
        const access = yield* automationAccess;
        const scope = yield* Scope.make();
        let runner = yield* h.newRunner.pipe(
          Effect.provideService(RepositoryAccess, access.service),
          Effect.provideService(Scope.Scope, scope),
        );
        const original = automated(request());
        yield* runner.handle({
          ...original,
          control: {
            ...original.control,
            operation: "start",
            workflow: {
              ...workflow,
              definition: {
                ...workflow.definition,
                steps: [
                  workflow.definition.steps[0]!,
                  { ...workflow.definition.steps[0]!, id: "next-agent" },
                  workflow.definition.steps[1]!,
                ],
              },
            },
          },
        });
        yield* Ref.set(access.allowed, false);
        yield* h.complete;
        if (mode === "event") {
          yield* h.emit(completionEvent(ThreadId.make("workflow:job-1:agent")));
          yield* h.awaitRun((run) => run.sequence?.cursor === 1 && !run.executionReserved);
        } else if (mode === "restart") {
          yield* Scope.close(scope, Exit.void);
          runner = yield* h.newRunner.pipe(Effect.provideService(RepositoryAccess, access.service));
        }
        const waiting = (yield* runner.handle(automated(control("status")))).progress!;
        const store = yield* Store.WorkflowRunStore;
        assert.equal(waiting.status, "waiting_capacity");
        assert.include(waiting.detail!, "Repository access");
        assert.isFalse((yield* store.get("job-1"))!.executionReserved);
        assert.lengthOf(yield* h.starts, 1);
        assert.equal(
          (yield* runner.handle(automated(control("status")))).progress?.revision,
          waiting.revision,
        );
        yield* Ref.set(access.allowed, true);
        yield* runner.handle(automated(control("status")));
        yield* runner.handle(automated(control("status")));
        assert.lengthOf(yield* h.starts, 2);
        assert.deepEqual((yield* store.get("job-1"))?.origin, automationOrigin);
        assert.equal((yield* store.get("job-1"))?.sequence?.generation, 0);
        assert.isNull((yield* store.get("job-1"))?.progress.detail);
      }),
    ),
);
it.effect("access loss retains incomplete prompt ownership and actionable failures", () =>
  test(
    Effect.gen(function* () {
      const h = yield* harness;
      const access = yield* automationAccess;
      const runner = yield* h.newRunner.pipe(
        Effect.provideService(RepositoryAccess, access.service),
      );
      yield* runner.handle(automated(request()));
      yield* Ref.set(access.allowed, false);
      yield* runner.handle(automated(control("status")));
      const store = yield* Store.WorkflowRunStore;
      assert.isTrue(yield* store.isExecuting());
      yield* store.save({
        ...(yield* store.get("job-1"))!,
        progress: {
          ...(yield* store.get("job-1"))!.progress,
          status: "paused",
          detail: "Original provider failure",
        },
      });
      assert.equal(
        (yield* runner.handle(automated(control("status")))).progress?.detail,
        "Original provider failure",
      );
      yield* Ref.set(access.allowed, true);
      assert.equal(
        (yield* runner.handle(automated(control("status")))).progress?.detail,
        "Original provider failure",
      );
      assert.isTrue(yield* store.isExecuting());
    }),
  ),
);
it.effect("settles recorded approval cleanup after repository access removal", () =>
  test(
    Effect.gen(function* () {
      const h = yield* harness;
      const access = yield* automationAccess;
      const runner = yield* h.newRunner.pipe(
        Effect.provideService(RepositoryAccess, access.service),
      );
      yield* runner.handle(automated(request()));
      yield* h.complete;
      yield* withBackground(h);
      const review = (yield* runner.handle(automated(control("status")))).progress!;
      yield* runner.handle({ ...automated(approve(review)), requestedBy: "bob" });
      yield* Queue.take(h.cleanups);
      yield* Ref.set(access.allowed, false);
      yield* Queue.offer(h.cleanupOutcomes, null);
      const done = yield* h.awaitRun((run) => run.progress.status === "done");
      assert.equal(done.approvedBy, "bob");
      assert.isFalse(done.executionReserved);
      assert.isNull(done.approvalAttempt);
      assert.lengthOf(yield* h.starts, 1);
      assert.equal(yield* Queue.size(h.cleanups), 0);
    }),
  ),
);
it.effect("completed publishing releases capacity while access blocks its successor", () =>
  test(
    Effect.gen(function* () {
      const h = yield* harness;
      const access = yield* automationAccess;
      const began = yield* Deferred.make<void>();
      const finish = yield* Deferred.make<void>();
      const ids: string[] = [];
      const actions = {
        available: Effect.succeed(true),
        recover: () => Effect.succeed(true),
        execute: (id: string, io: WorkflowActionIO) =>
          Effect.gen(function* () {
            ids.push(id);
            yield* Deferred.succeed(began, undefined);
            yield* Deferred.await(finish);
            yield* io.update((run) => ({
              ...changeWorkflowAction(run, id, (action) => ({
                ...action,
                state: "completed",
                phase: "done",
                commitSha: "published-sha",
              })),
              preparedHead: "published-sha",
            }));
          }),
      };
      const runner = yield* h.newRunner.pipe(
        Effect.provideService(RepositoryAccess, access.service),
        Effect.provideService(WorkflowActions, actions),
      );
      const original = automated(request());
      yield* runner.handle({
        ...original,
        control: {
          ...original.control,
          operation: "start",
          workflow: {
            ...workflow,
            definition: {
              ...workflow.definition,
              steps: [
                ...workflow.definition.steps,
                { id: "push", kind: "action", title: "Push", action: "push" },
                { ...workflow.definition.steps[0]!, id: "last-agent" },
              ],
            },
          },
        },
      });
      yield* h.complete;
      const review = (yield* runner.handle(automated(control("status")))).progress!;
      yield* runner.handle({ ...automated(approve(review)), requestedBy: "bob" });
      yield* Deferred.await(began);
      yield* Ref.set(access.allowed, false);
      yield* Deferred.succeed(finish, undefined);
      const waiting = yield* h.awaitRun(
        (run) => run.sequence?.cursor === 3 && !run.executionReserved,
      );
      assert.equal(waiting.actions?.[0]?.state, "completed");
      assert.lengthOf(ids, 1);
      assert.lengthOf(yield* h.starts, 1);
      assert.isFalse(yield* (yield* Store.WorkflowRunStore).isExecuting());
      yield* Ref.set(access.allowed, true);
      yield* runner.handle(automated(control("status")));
      assert.lengthOf(ids, 1);
      assert.lengthOf(yield* h.starts, 2);
    }),
  ),
);
it.effect.each([
  "origin",
  "source",
  "grant",
  "workflow",
  "organization",
  "repository",
  "project",
  "canonical",
] as const)("automation tombstone rejects changed %s", (changed) =>
  test(
    Effect.gen(function* () {
      const h = yield* harness;
      const access = yield* automationAccess;
      yield* Ref.set(access.allowed, false);
      const runner = yield* h.newRunner.pipe(
        Effect.provideService(RepositoryAccess, access.service),
      );
      const cancel = { ...automated(control("cancel")), requestedBy: "bob" };
      assert.equal((yield* runner.handle(cancel)).outcome, "cancelled");
      const altered: WorkflowRequest = {
        ...cancel,
        origin:
          changed === "origin"
            ? { ...automationOrigin, occurrenceId: "different" }
            : changed === "source"
              ? {
                  ...automationOrigin,
                  source: { ...automationOrigin.source, connectionId: "different" },
                }
              : changed === "grant"
                ? {
                    ...automationOrigin,
                    source: { ...automationOrigin.source, grantId: "different" },
                  }
                : changed === "workflow"
                  ? { ...automationOrigin, workflowId: "different" }
                  : automationOrigin,
        repositoryCanonicalKey:
          changed === "canonical" ? "github.com/other/repo" : cancel.repositoryCanonicalKey,
        control: {
          ...cancel.control,
          ...(changed === "organization" ? { organizationId: "other" } : {}),
          ...(changed === "repository" ? { repositoryId: "other" } : {}),
          ...(changed === "project" ? { projectId: (PROJECT + "-other") as typeof PROJECT } : {}),
        },
      };
      assert.equal((yield* runner.handle(altered)).outcome, "conflict");
      assert.deepEqual(
        (yield* (yield* Store.WorkflowRunStore).getCancellation("job-1"))?.origin,
        automationOrigin,
      );
      assert.lengthOf(yield* h.starts, 0);
    }),
  ),
);

it.effect(
  "waits for each saved VM result before a second Agent and Review, while Cancel remains responsive",
  () =>
    test(
      Effect.gen(function* () {
        const h = yield* harness;
        const { fence, binding, workflowVm, start } = yield* prepareVmWorkflow(h);
        yield* fence.activate(binding);
        const runner = yield* h.newRunner;
        const first = workflow.definition.steps[0]!;
        const reviewStep = workflow.definition.steps[1]!;
        yield* runner.handle(
          automated({
            ...start,
            control: {
              ...start.control,
              operation: "start",
              runtime: { kind: "vm", threadId: binding.threadId },
              workflow: {
                ...workflow,
                automation: linearStatusAutomation,
                definition: {
                  ...workflow.definition,
                  target: { kind: "vm", baseBranch: null },
                  steps: [first, { ...first, id: "agent-2" }, reviewStep],
                },
              },
            },
          }),
        );
        yield* h.awaitPrompt;
        const store = yield* Store.WorkflowRunStore;
        const sql = yield* SqlClient.SqlClient;
        yield* store.saveCheckpointPin(
          binding,
          "",
          0,
          {
            checkpointRef: CheckpointRef.make("refs/t3/checkpoints/workflow-base"),
            commitId: "baseline",
            treeId: "baseline-tree",
            baselineCommitId: "baseline",
          },
          null,
          undefined,
          new Uint8Array(),
        );
        const status = automated({ ...control("status"), workflowVm });
        for (let n = 1; n <= 2; n++) {
          yield* h.completeCurrent;
          const point = (yield* Ref.get(h.currentThread))!.checkpoints.at(-1)!;
          yield* store.saveCheckpointPin(binding, point.turnId, point.checkpointTurnCount, {
            checkpointRef: point.checkpointRef,
            commitId: `commit-${n}`,
            treeId: "prepared-tree",
            baselineCommitId: n === 1 ? "baseline" : "commit-1",
          });
          const saving = yield* runner.handle(status);
          assert.equal(saving.progress?.resultSaving?.state, "saving");
          assert.equal(saving.progress?.linearStatus?.phase, "in_progress");
          assert.lengthOf(yield* h.starts, n);
          const queued = yield* store.getSaveResult(binding.jobId, point.turnId);
          assert.isNotNull(queued);
          const [intent] = yield* sql<{
            recordJson: string;
          }>`SELECT record_json AS "recordJson" FROM workflow_result_outbox WHERE publication_id=${queued!.publicationId}`;
          const recovery = yield* decodeRecovery(intent!.recordJson);
          assert.equal(recovery.run.jobId, binding.jobId);
          assert.deepEqual(recovery.run.progress.linearStatus, saving.progress?.linearStatus);
          assert.equal(recovery.frozenConfiguration.jobId, binding.jobId);
          assert.equal(recovery.workflowIgnoreRulesBase64, "");
          assert.deepEqual(
            recovery.checkpointPins.map((pin) => pin.commitId),
            ["baseline", `commit-${n}`],
          );
          yield* runner.handle(status);
          assert.lengthOf(yield* h.starts, n);
          yield* sql`UPDATE workflow_result_outbox SET status='acknowledged' WHERE job_id=${binding.jobId}`;
          const next = yield* runner.handle(status);
          if (n === 1) {
            yield* h.awaitPrompt;
            assert.lengthOf(yield* h.starts, 2);
          } else {
            assert.equal(next.progress?.status, "awaiting_review");
            assert.equal(next.progress?.checkpoint?.stepId, reviewStep.id);
            assert.equal(next.progress?.linearStatus?.phase, "ready_for_review");
          }
        }
        const cancelled = yield* runner.handle({
          ...automated({ ...control("cancel"), workflowVm }),
          requestedBy: "bob",
        });
        assert.oneOf(cancelled.progress?.status, ["cancelled", "cancelling"]);
        assert.lengthOf(yield* h.starts, 2);
      }),
    ),
);

it.effect(
  "cancels while an Agent result is waiting for storage and never advances on a late receipt",
  () =>
    test(
      Effect.gen(function* () {
        const h = yield* harness;
        const { fence, binding, workflowVm, start } = yield* prepareVmWorkflow(h);
        yield* fence.activate(binding);
        const runner = yield* h.newRunner;
        yield* runner.handle(start);
        yield* h.awaitPrompt;
        yield* h.completeCurrent;
        const store = yield* Store.WorkflowRunStore;
        const sql = yield* SqlClient.SqlClient;
        const point = (yield* Ref.get(h.currentThread))!.checkpoints.at(-1)!;
        yield* store.saveCheckpointPin(
          binding,
          "",
          0,
          {
            checkpointRef: CheckpointRef.make("refs/t3/checkpoints/workflow-base"),
            commitId: "baseline",
            treeId: "baseline-tree",
            baselineCommitId: "baseline",
          },
          null,
          undefined,
          new Uint8Array(),
        );
        yield* store.saveCheckpointPin(binding, point.turnId, point.checkpointTurnCount, {
          checkpointRef: point.checkpointRef,
          commitId: "result",
          treeId: "prepared-tree",
          baselineCommitId: "baseline",
        });
        const status = { ...control("status"), workflowVm };
        assert.equal((yield* runner.handle(status)).progress?.resultSaving?.state, "saving");
        yield* Ref.set(h.providerProof, true);
        yield* Ref.update(h.currentThread, (current) => ({ ...current!, session: null }));
        yield* runner.handle({ ...control("cancel"), workflowVm });
        assert.equal((yield* runner.handle(status)).progress?.status, "cancelled");
        assert.equal((yield* store.getSaveResult(binding.jobId, point.turnId))?.status, "pending");
        yield* sql`UPDATE workflow_result_outbox SET status='acknowledged' WHERE job_id=${binding.jobId}`;
        assert.equal((yield* runner.handle(status)).progress?.status, "cancelled");
        assert.lengthOf(yield* h.starts, 1);
      }),
    ),
);

for (const captured of [true, false])
  it.effect(
    `archives an errored turn on cancellation only with its protected pin (${captured})`,
    () =>
      test(
        Effect.gen(function* () {
          const h = yield* harness;
          const { fence, binding, workflowVm, start } = yield* prepareVmWorkflow(h);
          yield* fence.activate(binding);
          const runner = yield* h.newRunner;
          yield* runner.handle(start);
          yield* h.awaitPrompt;
          yield* h.completeCurrent;
          const store = yield* Store.WorkflowRunStore;
          const sql = yield* SqlClient.SqlClient;
          const point = (yield* Ref.get(h.currentThread))!.checkpoints.at(-1)!;
          const pin = {
            checkpointRef: point.checkpointRef,
            commitId: "partial-commit",
            treeId: "partial-tree",
            baselineCommitId: "base",
          };
          if (captured)
            yield* store.saveCheckpointPin(binding, point.turnId, point.checkpointTurnCount, pin);
          // CheckpointReactor marks provider failure as error even when Git capture succeeded.
          yield* Ref.update(h.currentThread, (current) => ({
            ...current!,
            session: null,
            latestTurn: { ...current!.latestTurn!, state: "error" as const },
            checkpoints: current!.checkpoints.map((c) => ({ ...c, status: "error" as const })),
          }));
          yield* Ref.set(h.providerProof, true);
          const cancelled = yield* runner.handle({ ...control("cancel"), workflowVm });
          assert.equal(cancelled.progress?.status, "cancelled");
          const saved = yield* store.getSaveResult(binding.jobId, point.turnId);
          assert.equal(!!saved, captured);
          if (captured) {
            const [row] = yield* sql<{
              result: string;
            }>`SELECT result_json AS result FROM workflow_result_outbox WHERE publication_id=${saved!.publicationId}`;
            const capture = yield* decodeWorkflowResultCapture(row!.result);
            assert.equal(capture.outcome, "cancelled");
            assert.equal(capture.turnId, point.turnId);
            const query = yield* makeCheckpointDiffQuery.pipe(
              Effect.provide(
                Layer.mergeAll(
                  h.mocks,
                  Layer.mock(ProjectionSnapshotQuery)({
                    getThreadCheckpointContext: () =>
                      Ref.get(h.currentThread).pipe(
                        Effect.map((current) =>
                          Option.some({
                            threadId: binding.threadId,
                            projectId: PROJECT,
                            workspaceRoot: "/repo",
                            worktreePath: "/jobs/job-1",
                            checkpoints: current!.checkpoints,
                          }),
                        ),
                      ),
                  }),
                  Layer.mock(CheckpointStore)({
                    diffCheckpoints: (input) =>
                      Effect.sync(() => {
                        assert.equal(input.fromCheckpointRef, pin.baselineCommitId);
                        assert.equal(input.toCheckpointRef, pin.commitId);
                        assert.isTrue(input.pinned);
                        assert.isTrue(input.requireComplete);
                        assert.isFalse(input.ignoreWhitespace);
                        assert.isFalse(input.fallbackFromToHead);
                        return "diff --git a/a b/a\n--- a/a\n+++ b/a\n@@ -1 +1 @@\n-old\n+partial  \n";
                      }),
                  }),
                  Layer.succeed(WorkflowVmAttempts, {
                    resolve: () => Effect.die("No new execution"),
                    readReviewSecrets: () => Effect.succeed(Redacted.make([])),
                  }),
                ),
              ),
            );
            assert.include(
              yield* query.getSavedWorkflowCaptureDiff(binding, capture),
              "+partial  \n",
            );
            for (const changed of [
              { ...capture, commitId: "wrong" },
              { ...capture, turnId: "unrelated" },
              { ...capture, outcome: "completed" as const },
            ]) {
              assert.isTrue(
                Exit.isFailure(
                  yield* Effect.exit(query.getSavedWorkflowCaptureDiff(binding, changed)),
                ),
              );
            }
            assert.isTrue(
              Exit.isFailure(
                yield* Effect.exit(
                  query.getSavedWorkflowCaptureDiff({ ...binding, generation: 2 }, capture),
                ),
              ),
            );
            assert.isTrue(
              Exit.isFailure(
                yield* Effect.exit(
                  query.getTurnDiff({
                    threadId: binding.threadId,
                    fromTurnCount: 0,
                    toTurnCount: point.checkpointTurnCount,
                    strictWorkflowReview: true,
                    expectedTurnId: point.turnId,
                  }),
                ),
              ),
            );
            yield* sql`UPDATE workflow_result_outbox SET status='acknowledged' WHERE job_id=${binding.jobId}`;
            assert.equal(
              (yield* runner.handle({ ...control("status"), workflowVm })).progress?.status,
              "cancelled",
            );
          }
          assert.lengthOf(yield* h.starts, 1);
        }),
      ),
  );

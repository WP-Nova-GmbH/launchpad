import {
  CommandId,
  EventId,
  TurnId,
  type OrchestrationCommand,
  type OrchestrationSession,
  type ThreadId,
  type ThreadPromptQueue,
} from "@t3tools/contracts";
import type { RepositoryWorkflow, WorkflowStageRoute } from "@t3tools/contracts/workflows";
import { assert, it } from "@effect/vitest";
import * as Crypto from "effect/Crypto";
import * as Effect from "effect/Effect";
import * as Ref from "effect/Ref";
import { decideOrchestrationCommand } from "../orchestration/decider.ts";
import { OrchestrationCommandInvariantError } from "../orchestration/Errors.ts";
import { createEmptyReadModel, projectEvent } from "../orchestration/projector.ts";
import type { WorkflowRequest } from "./RepositoryWorkflowRunner.ts";
import {
  harness,
  MODEL,
  NOW,
  PROJECT,
  test,
  workflow,
} from "./RepositoryWorkflowRunner.test-fixture.ts";
import { prepareVmWorkflow } from "./RepositoryWorkflowRunner.vm-fixture.ts";
import { WorkflowActions } from "./WorkflowActions.ts";
import * as Store from "./WorkflowRunStore.ts";

const routes: ReadonlyArray<WorkflowStageRoute> = [
  { stageId: "done", name: "Done", description: "", isDefault: true },
];
const steps: RepositoryWorkflow["definition"]["steps"] = [
  ...workflow.definition.steps,
  { id: "push", kind: "action", title: "Push branch", action: "push" },
];
const publishedHead = "f".repeat(40);

const cardJob = (
  { userId: _userId, ...start }: WorkflowRequest,
  jobId: string,
  options: { readonly cardId?: string; readonly cardPublishedHead?: string } = {},
): WorkflowRequest => {
  assert(start.control.operation === "start" && start.workflowVm);
  return {
    ...start,
    jobId,
    origin: {
      kind: "board",
      organizationId: "org-1",
      repositoryId: "repo-1",
      workflowId: workflow.workflowId,
      boardId: "board",
      cardId: options.cardId ?? "card",
      visitId: `visit-${jobId}`,
    },
    workflowVm: { ...start.workflowVm, binding: { ...start.workflowVm.binding, jobId } },
    control: {
      ...start.control,
      routes,
      issueKey: "ENG-7",
      ...(options.cardPublishedHead ? { cardPublishedHead: options.cardPublishedHead } : {}),
    },
  };
};

const cardControl = (
  start: WorkflowRequest,
  jobId: string,
  operation: "status" | "cancel",
): WorkflowRequest => ({
  ...cardJob(start, jobId),
  requestedBy: "user-1",
  control: { operation, organizationId: "org-1", repositoryId: "repo-1", projectId: PROJECT },
});

const eventBase = (sequence: number, type: string) => ({
  sequence,
  eventId: EventId.make(`event-${type}`),
  occurredAt: NOW,
  commandId: CommandId.make(`command-${type}`),
  causationEventId: null,
  correlationId: CommandId.make(`command-${type}`),
  metadata: {},
});

const cardReadModel = (threadId: ThreadId) =>
  Effect.gen(function* () {
    const project = yield* projectEvent(createEmptyReadModel(NOW), {
      ...eventBase(1, "project.created"),
      aggregateKind: "project",
      aggregateId: PROJECT,
      type: "project.created",
      payload: {
        projectId: PROJECT,
        title: "Repo",
        workspaceRoot: "/repo",
        defaultModelSelection: MODEL,
        scripts: [],
        createdAt: NOW,
        updatedAt: NOW,
      },
    });
    return yield* projectEvent(project, {
      ...eventBase(2, "thread.created"),
      aggregateKind: "thread",
      aggregateId: threadId,
      type: "thread.created",
      payload: {
        threadId,
        projectId: PROJECT,
        title: "Card",
        modelSelection: MODEL,
        runtimeMode: "approval-required",
        interactionMode: "default",
        branch: "launchpad/card",
        worktreePath: null,
        createdAt: NOW,
        updatedAt: NOW,
      },
    });
  });

const realOrchestration = Effect.fnUntraced(function* (
  h: Effect.Success<typeof harness>,
  threadId: ThreadId,
) {
  const crypto = yield* Crypto.Crypto;
  const model = yield* Ref.make(yield* cardReadModel(threadId));
  const decide = (command: OrchestrationCommand) =>
    Effect.gen(function* () {
      let next = yield* Ref.get(model);
      const planned = yield* decideOrchestrationCommand({ readModel: next, command });
      for (const event of Array.isArray(planned) ? planned : [planned])
        next = yield* projectEvent(next, { ...event, sequence: next.snapshotSequence + 1 });
      yield* Ref.set(model, next);
      yield* Ref.set(h.currentThread, next.threads[0]!);
    }).pipe(
      Effect.provideService(Crypto.Crypto, crypto),
      Effect.mapError((error) =>
        error._tag === "OrchestrationCommandInvariantError"
          ? error
          : new OrchestrationCommandInvariantError({
              commandType: command.type,
              detail: String(error),
            }),
      ),
    );
  yield* Ref.set(h.currentThread, (yield* Ref.get(model)).threads[0]!);
  yield* Ref.set(h.decider, decide);
  return decide;
});

const providerTurns = (
  decide: Effect.Success<ReturnType<typeof realOrchestration>>,
  threadId: ThreadId,
  queue: Effect.Effect<ThreadPromptQueue>,
) => {
  const session = (status: OrchestrationSession["status"], activeTurnId: TurnId | null) =>
    decide({
      type: "thread.session.set",
      commandId: CommandId.make(`session:${status}:${activeTurnId ?? "none"}`),
      threadId,
      session: {
        threadId,
        status,
        providerName: "codex",
        runtimeMode: "approval-required",
        activeTurnId,
        lastError: null,
        updatedAt: NOW,
      },
      createdAt: NOW,
    });
  const startTurn = Effect.fnUntraced(function* (turn: string) {
    const current = yield* queue;
    const head = current.entries[0]!;
    const claim = CommandId.make(`claim:${turn}`);
    yield* decide({
      type: "thread.prompt.claim",
      commandId: claim,
      threadId,
      messageId: head.messageId,
      expectedRevision: head.revision,
      expectedControlRevision: current.revision,
      expectedPreparation: {
        attemptId: current.preparation!.attemptId,
        revision: current.preparation!.revision,
      },
      createdAt: NOW,
    });
    const turnId = TurnId.make(turn);
    yield* decide({
      type: "thread.prompt.admit",
      commandId: CommandId.make(`admit:${turn}`),
      threadId,
      attemptId: claim,
      turnId,
      evidence: "provider-ack",
      createdAt: NOW,
    });
    yield* session("running", turnId);
    return turnId;
  });
  const finishTurn = (turnId: TurnId, outcome: "failed" | "interrupted") =>
    decide({
      type: "thread.queue.finalize",
      commandId: CommandId.make(`finalize:${turnId}`),
      threadId,
      turnId,
      outcome,
      checkpoint: "ready",
      ...(outcome === "failed" ? { detail: "The turn failed." } : {}),
      createdAt: NOW,
    });
  return { session, startTurn, finishTurn };
};

const orchestratedCard = Effect.gen(function* () {
  const h = yield* harness;
  const store = yield* Store.WorkflowRunStore;
  const { fence, binding, start } = yield* prepareVmWorkflow(h, workflow.definition.steps, "card");
  yield* fence.activate(binding);
  const threadId = binding.threadId;
  const decide = yield* realOrchestration(h, threadId);
  const runner = yield* h.newRunner;
  const queue = Ref.get(h.currentThread).pipe(Effect.map((thread) => thread!.promptQueue!));
  const settleSetup = Effect.fnUntraced(function* (state: "ready" | "failed") {
    const preparation = (yield* queue).preparation!;
    yield* decide({
      type: "thread.preparation.update",
      commandId: CommandId.make(`${preparation.attemptId}:${state}`),
      threadId,
      createdAt: NOW,
      expectedRevision: preparation.revision,
      preparation: {
        ...preparation,
        revision: preparation.revision + 1,
        state,
        settled: true,
        target: { branch: "launchpad/card", worktreePath: null },
        ...(state === "failed" ? { failure: { reason: "failed", detail: "Setup failed" } } : {}),
      },
    });
  });
  const status = (jobId: string) =>
    runner.handle(cardControl(start, jobId, "status")).pipe(Effect.flatMap(() => store.get(jobId)));
  return {
    ...providerTurns(decide, threadId, queue),
    store,
    start,
    runner,
    queue,
    settleSetup,
    status,
    cancel: (jobId: string) => runner.handle(cardControl(start, jobId, "cancel")),
  };
});

const assertNextJobRuns = Effect.fnUntraced(function* (
  card: Effect.Success<typeof orchestratedCard>,
) {
  assert.equal((yield* card.status("job-1"))?.progress.status, "cancelled");
  assert.equal((yield* card.runner.handle(cardJob(card.start, "job-2"))).outcome, "accepted");
  assert.equal((yield* card.store.get("job-2"))?.progress.status, "preparing");
  const queue = yield* card.queue;
  assert.isTrue(queue.enabled);
  assert.isNull(queue.pauseReason);
  assert.deepEqual(
    queue.entries.map((entry) => entry.messageId),
    ["workflow:job-2:prompt"],
  );
  return queue;
});

const cardWithoutActions = Effect.gen(function* () {
  const h = yield* harness;
  const store = yield* Store.WorkflowRunStore;
  const { fence, binding, start } = yield* prepareVmWorkflow(h, steps, "card");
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
  return { h, store, start, runner };
});

const startPersonTurn = Effect.fnUntraced(function* (h: Effect.Success<typeof harness>) {
  const idle = (yield* Ref.get(h.currentThread))!;
  const personTurn = TurnId.make("person-turn");
  yield* Ref.set(h.currentThread, {
    ...idle,
    latestTurn: {
      turnId: personTurn,
      state: "running",
      requestedAt: NOW,
      startedAt: NOW,
      completedAt: null,
      assistantMessageId: null,
    },
    session: { ...idle.session!, status: "running", activeTurnId: personTurn },
  });
  return idle;
});

it.effect("refuses a board card's first job on a moved checkout or another card's VM", () =>
  test(
    Effect.gen(function* () {
      const { h, start, runner } = yield* cardWithoutActions;
      yield* Ref.set(h.head, "card-head");
      assert.include(yield* runner.handle(cardJob(start, "job-1")), {
        outcome: "unavailable",
        detail: "The VM checkout no longer matches its starting commit.",
      });
      yield* Ref.set(h.head, "base-sha");
      assert.include(yield* runner.handle(cardJob(start, "job-1", { cardId: "other-card" })), {
        outcome: "unavailable",
        detail: "This VM belongs to another board card.",
      });
      assert.equal((yield* runner.handle(cardJob(start, "job-1"))).outcome, "accepted");
    }),
  ),
);

it.effect("runs a board card's jobs one at a time on the card's thread, branch and base", () =>
  test(
    Effect.gen(function* () {
      const { h, store, start, runner } = yield* cardWithoutActions;
      assert.equal((yield* runner.handle(cardJob(start, "job-1"))).outcome, "accepted");
      const [first] = yield* h.starts;
      assert.equal(first!.threadId, "workflow:card");
      assert.deepEqual(first!.bootstrap, { runSetupScript: true });
      const job1 = (yield* store.get("job-1"))!;
      assert.isUndefined(job1.previousCardJobId);
      assert.isNull(job1.publication!.publishedHead);

      yield* store.save({
        ...job1,
        executionReserved: false,
        progress: { ...job1.progress, status: "awaiting_review" },
      });
      assert.include(
        yield* runner.handle(cardJob(start, "job-2", { cardPublishedHead: publishedHead })),
        { outcome: "busy", detail: "Another job on this card is still active." },
      );
      yield* store.save({
        ...job1,
        executionReserved: false,
        progress: { ...job1.progress, status: "done" },
      });
      yield* Ref.set(h.head, "card-head");
      const idle = yield* startPersonTurn(h);
      assert.include(
        yield* runner.handle(cardJob(start, "job-2", { cardPublishedHead: publishedHead })),
        {
          outcome: "busy",
          detail: "A person's turn on this card is still running.",
          progress: null,
        },
      );
      assert.isNull(yield* store.get("job-2"));
      yield* Ref.set(h.currentThread, idle);
      assert.equal(
        (yield* runner.handle(cardJob(start, "job-2", { cardPublishedHead: publishedHead })))
          .outcome,
        "accepted",
      );
      const job2 = (yield* store.get("job-2"))!;
      assert.include(job2, { previousCardJobId: "job-1", baseBranch: "main", baseSha: "base-sha" });
      assert.equal(job2.progress.threadId, "workflow:card");
      assert.equal(job2.publication!.publishedHead, publishedHead);
      const second = (yield* h.starts).at(-1)!;
      assert.notStrictEqual(second, first);
      assert.equal(second.threadId, "workflow:card");
      assert.isUndefined(second.bootstrap);
      assert.isTrue(second.message.messageId.startsWith("workflow:job-2:"));
      assert.equal((yield* store.getLatestByThread("workflow:card"))?.jobId, "job-2");
      assert.equal((yield* store.get("job-1"))?.progress.status, "done");
    }),
  ),
);

it.effect(
  "starts the next card job on a runnable queue after the previous one is stopped mid-turn",
  () =>
    test(
      Effect.gen(function* () {
        const card = yield* orchestratedCard;
        assert.equal((yield* card.runner.handle(cardJob(card.start, "job-1"))).outcome, "accepted");
        yield* card.settleSetup("ready");
        const turnId = yield* card.startTurn("turn-1");
        assert.equal((yield* card.status("job-1"))?.progress.status, "running");
        yield* card.cancel("job-1");
        assert.include((yield* card.queue).pauseReason, { code: "stopped" });
        yield* card.finishTurn(turnId, "interrupted");
        yield* card.session("stopped", null);
        yield* assertNextJobRuns(card);
        yield* card.startTurn("turn-2");
        assert.equal((yield* card.status("job-2"))?.progress.status, "running");
      }),
    ),
);

it.effect("starts the next card job on a runnable queue after the previous turn failed", () =>
  test(
    Effect.gen(function* () {
      const card = yield* orchestratedCard;
      assert.equal((yield* card.runner.handle(cardJob(card.start, "job-1"))).outcome, "accepted");
      yield* card.settleSetup("ready");
      yield* card.finishTurn(yield* card.startTurn("turn-1"), "failed");
      yield* card.session("error", null);
      assert.include((yield* card.queue).pauseReason, { code: "failed" });
      assert.equal((yield* card.status("job-1"))?.progress.status, "paused");
      yield* card.cancel("job-1");
      yield* card.session("stopped", null);
      yield* assertNextJobRuns(card);
      yield* card.startTurn("turn-2");
      assert.equal((yield* card.status("job-2"))?.progress.status, "running");
    }),
  ),
);

it.effect("re-runs setup for the next card job when the previous job's setup failed", () =>
  test(
    Effect.gen(function* () {
      const card = yield* orchestratedCard;
      assert.equal((yield* card.runner.handle(cardJob(card.start, "job-1"))).outcome, "accepted");
      yield* card.settleSetup("failed");
      assert.include((yield* card.status("job-1"))?.progress, {
        status: "paused",
        detail: "Setup failed",
      });
      yield* card.cancel("job-1");
      const queue = yield* assertNextJobRuns(card);
      assert.include(queue.preparation, { state: "pending", settled: true });
      assert.isTrue(queue.preparation!.attemptId.startsWith("workflow:job-2:"));
      assert.deepEqual(queue.preparation!.recipe, { projectCwd: "/repo", runSetupScript: true });
      yield* card.settleSetup("ready");
      yield* card.startTurn("turn-2");
      assert.equal((yield* card.status("job-2"))?.progress.status, "running");
    }),
  ),
);

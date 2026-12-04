import { TurnId } from "@t3tools/contracts";
import type { RepositoryWorkflow, WorkflowStageRoute } from "@t3tools/contracts/workflows";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Ref from "effect/Ref";
import type { WorkflowRequest } from "./RepositoryWorkflowRunner.ts";
import { harness, NOW, test, workflow } from "./RepositoryWorkflowRunner.test-fixture.ts";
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

it.effect("runs a board card's jobs one at a time on the card's thread, branch and base", () =>
  test(
    Effect.gen(function* () {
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

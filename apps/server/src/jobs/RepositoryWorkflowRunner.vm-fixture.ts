import {
  CheckpointRef,
  CommandId,
  EnvironmentId,
  ThreadId,
  ThreadPromptQueue,
  type OrchestrationReadModel,
  type OrchestrationThread,
} from "@t3tools/contracts";
import type { RepositoryWorkflow } from "@t3tools/contracts/workflows";
import { cardBranchName } from "@t3tools/shared/workflowStorage";
import { assert } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import { decidePromptQueueCommand } from "../orchestration/promptQueueDecider.ts";
import { createEmptyReadModel, projectEvent } from "../orchestration/projector.ts";
import { makeThreadExecutionFence } from "../persistence/ThreadExecutionFence.ts";
import type { WorkflowRequest, WorkflowRunnerError } from "./RepositoryWorkflowRunner.ts";
import {
  NOW,
  PROJECT,
  completed,
  control,
  harness,
  request,
  thread,
  workflow,
} from "./RepositoryWorkflowRunner.test-fixture.ts";
import * as Store from "./WorkflowRunStore.ts";

type Harness = Effect.Success<typeof harness>;
type QueueCommand = Parameters<typeof decidePromptQueueCommand>[1];
type TurnOutcome = "model-capacity" | "unclassified" | "checkpoint-error" | "no-pin" | "completed";

const encodePromptQueue = Schema.encodeEffect(Schema.fromJsonString(ThreadPromptQueue));

export const prepareVmWorkflow = Effect.fnUntraced(function* (
  h: Harness,
  steps: RepositoryWorkflow["definition"]["steps"] = workflow.definition.steps,
  cardId?: string,
) {
  const sql = yield* SqlClient.SqlClient;
  const fence = makeThreadExecutionFence(sql);
  const branch = cardId === undefined ? "t3-job/job-1" : cardBranchName(cardId);
  const binding = {
    jobId: "job-1",
    ...(cardId === undefined ? {} : { cardId }),
    organizationId: "org-1",
    repositoryId: "repo-1",
    threadId: ThreadId.make(`workflow:${cardId ?? "job-1"}`),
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
    branch,
  });
  yield* Ref.set(h.branch, branch);
  yield* fence.prepare({ ...binding, relayUrl: "https://relay.test" });
  return { fence, binding, workflowVm, start };
});

const queueChanger = (h: Harness) =>
  Effect.fnUntraced(function* (command: QueueCommand) {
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
function admittedTurn(
  previous: OrchestrationThread,
  prompt: { readonly message: { readonly messageId: string; readonly text: string } },
  failed: boolean,
) {
  const current = completed(previous, prompt.message.messageId);
  const point = current.checkpoints.at(-1)!;
  const { turnId } = point;
  const admitted: OrchestrationThread = {
    ...current,
    worktreePath: null,
    session: { ...current.session!, status: failed ? "error" : "ready" },
    latestTurn: { ...current.latestTurn!, state: failed ? "error" : "completed" },
    checkpoints: current.checkpoints.map((entry) =>
      failed && entry.turnId === turnId ? { ...entry, status: "error" as const } : entry,
    ),
    messages: [
      ...previous.messages,
      {
        id: prompt.message.messageId as OrchestrationThread["messages"][number]["id"],
        turnId,
        text: prompt.message.text,
        role: "user",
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
  return { admitted, point, turnId };
}

const vmTurnFinalizer = (input: {
  readonly h: Harness;
  readonly binding: Effect.Success<ReturnType<typeof prepareVmWorkflow>>["binding"];
  readonly store: Store.WorkflowRunStoreShape;
  readonly baseline: Parameters<Store.WorkflowRunStoreShape["saveCheckpointPin"]>[3];
  readonly changeQueue: ReturnType<typeof queueChanger>;
}) =>
  Effect.fnUntraced(function* (
    outcome: TurnOutcome,
    onSessionError?: Effect.Effect<void, WorkflowRunnerError>,
  ) {
    const { h, binding, store, baseline, changeQueue } = input;
    const prompt = (yield* h.starts).at(-1)!;
    const previous = (yield* Ref.get(h.currentThread))!;
    const failed = outcome !== "completed";
    const { admitted, point, turnId } = admittedTurn(previous, prompt, failed);
    if (onSessionError) {
      yield* Ref.set(h.currentThread, {
        ...admitted,
        latestTurn: { ...admitted.latestTurn!, state: "running", completedAt: null },
        checkpoints: previous.checkpoints,
      });
      // A paused run can pin a late checkpoint only for a durably admitted turn.
      const queueJson = yield* encodePromptQueue(admitted.promptQueue!);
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

export const capacityFixture = Effect.fnUntraced(function* (
  steps?: RepositoryWorkflow["definition"]["steps"],
  configure: (start: WorkflowRequest) => WorkflowRequest = (start) => start,
) {
  const h = yield* harness;
  const { binding, fence, workflowVm, start } = yield* prepareVmWorkflow(h, steps);
  yield* fence.activate(binding);
  const store = yield* Store.WorkflowRunStore;
  const scope = yield* Scope.make();
  yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void));
  const runner = yield* h.newRunner.pipe(Effect.provideService(Scope.Scope, scope));
  assert.equal((yield* runner.handle(configure(start))).outcome, "accepted");
  const status = { ...control("status"), workflowVm };
  const baseline = {
    checkpointRef: CheckpointRef.make("refs/t3/checkpoints/workflow-base"),
    commitId: "pinned-baseline",
    treeId: "baseline-tree",
    baselineCommitId: "pinned-baseline",
  };
  yield* store.saveCheckpointPin(binding, "", 0, baseline, null, undefined, new Uint8Array());
  const changeQueue = queueChanger(h);
  const finalize = vmTurnFinalizer({ h, binding, store, baseline, changeQueue });
  return { h, binding, workflowVm, scope, runner, status, finalize, changeQueue };
});

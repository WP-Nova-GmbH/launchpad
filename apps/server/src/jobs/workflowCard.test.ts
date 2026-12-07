import {
  CommandId,
  EnvironmentId,
  MessageId,
  ProjectId,
  ThreadId,
  type ThreadPromptQueue,
} from "@t3tools/contracts";
import type { WorkflowVmDispatchBinding } from "@t3tools/contracts/workflows";
import { assert, describe, it } from "@effect/vitest";
import {
  cardThreadHandover,
  existingWorkflowPull,
  restoredWorkflowAcceptsBinding,
  workflowProofSubject,
} from "./workflowCard.ts";

const restored: WorkflowVmDispatchBinding = {
  jobId: "job-1",
  cardId: "card",
  organizationId: "org-1",
  repositoryId: "repo-1",
  threadId: ThreadId.make("workflow:card"),
  allocationId: "allocation",
  environmentId: EnvironmentId.make("guest"),
  generation: 3,
  operationId: "restore-operation",
  projectId: ProjectId.make("project"),
};
const { cardId: _cardId, ...classicRestored } = restored;

describe("restored card VM", () => {
  it("accepts every job of its card in the restored generation and nothing else", () => {
    assert.isTrue(restoredWorkflowAcceptsBinding(restored, restored));
    assert.isTrue(restoredWorkflowAcceptsBinding(restored, { ...restored, jobId: "job-2" }));
    for (const binding of [
      { ...restored, jobId: "job-2", cardId: "other-card" },
      { ...restored, jobId: "job-2", threadId: ThreadId.make("workflow:job-2") },
      { ...restored, jobId: "job-2", generation: 2 },
      { ...restored, jobId: "job-2", operationId: "older-operation" },
      { ...classicRestored, jobId: "job-2" },
    ])
      assert.isFalse(restoredWorkflowAcceptsBinding(restored, binding));
  });

  it("keeps a classic restored VM bound to its one job", () => {
    assert.isTrue(restoredWorkflowAcceptsBinding(classicRestored, classicRestored));
    assert.isFalse(
      restoredWorkflowAcceptsBinding(classicRestored, { ...classicRestored, jobId: "job-2" }),
    );
    assert.isFalse(restoredWorkflowAcceptsBinding(classicRestored, restored));
  });

  it("signs card jobs for the card thread and classic jobs for the job", () => {
    assert.equal(workflowProofSubject("job-2", { ...restored, jobId: "job-2" }), "workflow:card");
    assert.equal(workflowProofSubject("job-1", classicRestored), "workflow:job-1");
    assert.equal(workflowProofSubject("job-1", undefined), "workflow:job-1");
  });
});

describe("existing workflow PR", () => {
  const cardRun = { jobId: "job-2", runtime: { kind: "vm" as const, ...restored } };
  const classicRun = { jobId: "job-1", runtime: { kind: "vm" as const, ...classicRestored } };
  const pull = (number: number, state: "open" | "closed", body: string | null) => ({
    number,
    state,
    body,
  });
  const cardMarker = "<!-- launchpad-workflow-card:card -->";
  const target = () => true;

  it("reuses the card's open PR from an earlier job and skips closed ones", () => {
    const open = pull(2, "open", `Plan\n\n${cardMarker}`);
    assert.strictEqual(
      existingWorkflowPull(cardRun, [pull(1, "closed", cardMarker), open], target),
      open,
    );
    assert.isNull(existingWorkflowPull(cardRun, [pull(1, "closed", cardMarker)], target));
  });

  it("asks for attention instead of picking among unclear card PRs", () => {
    for (const listed of [
      [pull(1, "open", cardMarker), pull(2, "open", cardMarker)],
      [pull(1, "open", "<!-- launchpad-workflow-job:job-2 -->")],
      [pull(1, "open", null)],
    ])
      assert.equal(existingWorkflowPull(cardRun, listed, target), "conflict");
    assert.equal(
      existingWorkflowPull(cardRun, [pull(1, "open", cardMarker)], () => false),
      "conflict",
    );
  });

  it("keeps a classic job's closed PR as its own", () => {
    const closed = pull(1, "closed", "<!-- launchpad-workflow-job:job-1 -->");
    assert.strictEqual(existingWorkflowPull(classicRun, [closed], target), closed);
    assert.equal(
      existingWorkflowPull(classicRun, [pull(1, "open", cardMarker)], target),
      "conflict",
    );
  });
});

describe("card thread handover", () => {
  const run = {
    jobId: "job-2",
    progress: {
      revision: 0,
      status: "preparing" as const,
      threadId: ThreadId.make("workflow:card"),
      detail: null,
      checkpoint: null,
    },
  };
  const prompt = (messageId: string) => ({
    kind: "prompt" as const,
    messageId: MessageId.make(messageId),
    text: messageId,
    attachments: [],
    runtimeMode: "approval-required" as const,
    interactionMode: "default" as const,
    revision: 2,
    acceptedSequence: 1,
    createdAt: "2026-12-04T00:00:00.000Z",
    state: "pending" as const,
  });
  const preparation = (attemptId: string, state: "ready" | "failed") => ({
    originalCommandId: CommandId.make(attemptId),
    attemptId: CommandId.make(attemptId),
    revision: 3,
    state,
    settled: true,
    recipe: { projectCwd: "/repo", runSetupScript: true },
  });
  const queue = (overrides: Partial<ThreadPromptQueue>): ThreadPromptQueue => ({
    enabled: false,
    revision: 4,
    pauseReason: { code: "stopped", detail: "Stopped" },
    entries: [],
    handoff: null,
    awaitingTurnId: null,
    admissions: [],
    finalizedTurnId: null,
    ...overrides,
  });
  const plan = (value: ThreadPromptQueue) =>
    cardThreadHandover(run, value, "2026-12-04T00:00:00.000Z").map((command) => command.type);

  it("drops only earlier jobs' prompts, then resumes or re-runs failed setup", () => {
    const entries = [prompt("workflow:job-1:prompt"), prompt("person-message")];
    assert.deepEqual(
      plan(queue({ entries, preparation: preparation("workflow:job-1:start", "ready") })),
      ["thread.prompt.remove", "thread.queue.resume"],
    );
    assert.deepEqual(plan(queue({ preparation: preparation("workflow:job-1:start", "failed") })), [
      "thread.preparation.retry",
    ]);
  });

  it("leaves this job's own setup failure, a runnable queue and unknown delivery alone", () => {
    assert.deepEqual(
      plan(queue({ preparation: preparation("workflow:job-2:handover:setup:2", "failed") })),
      [],
    );
    assert.deepEqual(plan(queue({ enabled: true, pauseReason: null })), []);
    assert.deepEqual(
      plan(queue({ pauseReason: { code: "delivery-unknown", detail: "Unknown" } })),
      [],
    );
  });
});

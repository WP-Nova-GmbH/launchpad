import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts";
import type { WorkflowVmDispatchBinding } from "@t3tools/contracts/workflows";
import { assert, describe, it } from "@effect/vitest";
import {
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

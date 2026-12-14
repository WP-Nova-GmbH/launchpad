import { afterEach, describe, expect, it } from "vite-plus/test";
import { AtomRegistry } from "effect/unstable/reactivity";
import { EnvironmentId, ProjectId, ThreadId, TurnId } from "@t3tools/contracts";
import { RelayTenancyForbiddenError, RelayRepositoryId } from "@t3tools/contracts/relay";
import {
  WORKFLOW_RESPONSE_SUMMARY_COUNT_LIMIT,
  WORKFLOW_RESPONSE_SUMMARY_TEXT_LIMIT,
  type RepositoryWorkflowJob,
  type WorkflowDefinition,
} from "@t3tools/contracts/workflows";
import {
  activateWorkflowJobView,
  beginWorkflowJobRequest,
  clearWorkflowActionError,
  recordWorkflowResponse,
  settleWorkflowJobRequest,
  invalidateWorkflowJobRead,
  workflowJobReadAtom,
  workflowDraftAtom,
  hasUnsavedWorkflowWork,
  workflowSessionKey,
  setWorkflowSessionAccount,
  updateWorkflowDrafts,
  clearWorkflowScope,
  workflowActivityTimeLabel,
  workflowAgentActivityView,
  workflowStepState,
  workflowJobAccessLost,
  beginWorkflowReview,
  bindWorkflowReviewPlacement,
  recordWorkflowReviewDiff,
  recordSavedWorkflowReviewDiff,
  requireFreshWorkflowReviewRead,
  setWorkflowResponseDraft,
  summarizeWorkflowClose,
  workflowReviewApprovalState,
} from "./workflowSession.ts";

const scope = {
  accountId: "account",
  organizationId: "organization",
  repositoryId: RelayRepositoryId.make("repository"),
};
const definition: WorkflowDefinition = {
  name: "Implementation",
  target: {
    kind: "machine" as const,
    environmentId: EnvironmentId.make("environment"),
    projectId: ProjectId.make("project"),
  },
  steps: [
    {
      id: "agent",
      kind: "agent",
      title: "Implement",
      instruction: "Do the work",
      modelSelection: null,
    },
    { id: "review", kind: "review", title: "Review", role: "maintainer", reworkStepId: "agent" },
  ],
};
const job = (revision = 1): RepositoryWorkflowJob => ({
  jobId: "job",
  repositoryId: scope.repositoryId,
  workflowId: "workflow",
  runtime: definition.target.kind === "machine" ? definition.target : null,
  instruction: "Task",
  status: "running",
  detail: null,
  workflow: null,
  progress: {
    revision,
    status: "running",
    threadId: ThreadId.make("thread"),
    detail: null,
    checkpoint: null,
    stepId: "agent",
  },
  createdAt: "2026-10-13T00:00:00Z",
  updatedAt: "2026-10-13T00:00:00Z",
});
const registries: AtomRegistry.AtomRegistry[] = [];
const setup = () => {
  const registry = AtomRegistry.make();
  registries.push(registry);
  setWorkflowSessionAccount(registry, scope.accountId);
  activateWorkflowJobView(registry, scope, "job");
  return registry;
};
afterEach(() => {
  for (const registry of registries.splice(0)) registry.dispose();
});

it("keeps live activity on the executing VM Agent and uses the event time across refreshes", () => {
  const run = job();
  const threadId = run.progress!.threadId;
  const target = { kind: "vm", baseBranch: null } as const;
  const active: RepositoryWorkflowJob = {
    ...run,
    runtime: { kind: "vm", threadId },
    workflow: {
      workflowId: run.workflowId,
      repositoryId: run.repositoryId,
      organizationId: "org",
      archived: false,
      revision: 1,
      definition: { ...definition, target },
      createdAt: run.createdAt,
      updatedAt: run.updatedAt,
    },
  };
  expect(workflowAgentActivityView(active)?.available).toBe(false);
  const time = "2026-11-27T10:00:00.000Z";
  const withEvent = {
    ...active,
    agentActivity: { message: "Inspecting the setup.", tool: null, updatedAt: time },
  };
  expect(workflowAgentActivityView(withEvent)).toEqual({
    ...withEvent.agentActivity,
    available: true,
  });
  expect(workflowActivityTimeLabel(time, Date.parse(time) + 12_000)).toBe(
    "Last activity 12 seconds ago",
  );
  expect(workflowActivityTimeLabel(time, Date.parse(time) + 65_000)).toBe(
    "Last activity 1 minute ago",
  );
  expect(workflowAgentActivityView({ ...withEvent, status: "awaiting_review" })).toBeNull();
  expect(
    workflowAgentActivityView({ ...withEvent, progress: { ...run.progress!, stepId: "review" } }),
  ).toBeNull();
  expect(
    workflowAgentActivityView({ ...withEvent, vmRecovery: { state: "restoring" } }),
  ).toBeNull();
  expect(workflowAgentActivityView({ ...withEvent, runtime: run.runtime })).toBeNull();
});

describe("workflow window close details", () => {
  it("identifies retained checkpoint drafts without revealing their text or using another account's context", () => {
    const registry = setup();
    const jobKey = workflowSessionKey(scope, "job");
    const current = job();
    const workflow = {
      workflowId: current.workflowId,
      repositoryId: scope.repositoryId,
      organizationId: scope.organizationId,
      archived: false,
      revision: 1,
      definition,
      createdAt: current.createdAt,
      updatedAt: current.updatedAt,
    };
    settleWorkflowJobRequest(registry, beginWorkflowJobRequest(registry, scope, current.jobId)!, {
      ...current,
      workflow,
      progress: {
        ...current.progress!,
        checkpoint: {
          checkpointId: "review",
          stepId: "review",
          turnId: "turn",
          checkpointRef: "ref",
          checkpointTurnCount: 1,
        },
      },
    });
    const draftText = "Private response";
    updateWorkflowDrafts(registry, scope.accountId, (state) => ({
      ...state,
      responses: { [jobKey]: { review: draftText, blank: " ", previous: "Edited input" } },
    }));
    recordWorkflowResponse(registry, scope, current.jobId, {
      checkpointId: "review",
      operation: "request_changes",
      userId: scope.accountId,
      text: draftText,
    });
    recordWorkflowResponse(registry, scope, current.jobId, {
      checkpointId: "previous",
      operation: "input",
      userId: scope.accountId,
      text: "Earlier input",
    });
    const state = registry.get(workflowDraftAtom);
    const reads = registry.get(workflowJobReadAtom);
    expect(summarizeWorkflowClose(state, reads).responses).toEqual([
      {
        jobKey,
        checkpointId: "review",
        workflowName: "Implementation",
        stepTitle: "Review",
        kind: "review",
        deliveryUnconfirmed: true,
      },
      {
        jobKey,
        checkpointId: "previous",
        workflowName: "Implementation",
        stepTitle: null,
        kind: "input",
        deliveryUnconfirmed: false,
      },
    ]);
    expect(
      summarizeWorkflowClose(state, { ...reads, accountId: "different" }).responses[0],
    ).toEqual({
      jobKey,
      checkpointId: "review",
      workflowName: null,
      stepTitle: null,
      kind: "review",
      deliveryUnconfirmed: true,
    });

    const context = {
      workflowName: "Implementation",
      stepTitle: "Review",
      kind: "review",
    } as const;
    setWorkflowResponseDraft(registry, scope, current.jobId, "review", draftText, context);
    activateWorkflowJobView(registry, scope, "another-job");
    expect(registry.get(workflowJobReadAtom).jobs[jobKey]?.job).toBeNull();
    expect(
      summarizeWorkflowClose(registry.get(workflowDraftAtom), registry.get(workflowJobReadAtom))
        .responses[0],
    ).toMatchObject(context);

    setWorkflowResponseDraft(registry, scope, current.jobId, "review", " ", context);
    expect(registry.get(workflowDraftAtom).responses[jobKey]?.review).toBe(" ");
    expect(registry.get(workflowDraftAtom).responseContexts?.[jobKey]?.review).toBeUndefined();
    setWorkflowResponseDraft(registry, scope, current.jobId, "review", "", context);
    expect(registry.get(workflowDraftAtom).responses[jobKey]?.review).toBe("");
    setWorkflowResponseDraft(registry, scope, current.jobId, "review", draftText, context);
    clearWorkflowScope(registry, scope);
    expect(registry.get(workflowDraftAtom).responseContexts?.[jobKey]).toBeUndefined();
  });

  it("protects a review draft when only the skill selection changed after submission", () => {
    const registry = setup();
    const current = job();
    const jobKey = workflowSessionKey(scope, current.jobId);
    const context = {
      workflowName: "Implementation",
      stepTitle: "Review",
      kind: "review",
    } as const;
    const text = "Use $org:review and $org:design";
    const check = () =>
      summarizeWorkflowClose(registry.get(workflowDraftAtom), registry.get(workflowJobReadAtom))
        .responses;
    setWorkflowResponseDraft(registry, scope, current.jobId, "review", text, context);
    const request = beginWorkflowJobRequest(registry, scope, current.jobId, "request_changes")!;
    recordWorkflowResponse(registry, scope, current.jobId, {
      checkpointId: "review",
      operation: "request_changes",
      userId: scope.accountId,
      text,
      organizationSkills: ["review", "design"],
      requestEpoch: request.epoch,
    });
    settleWorkflowJobRequest(registry, request, {
      ...current,
      status: "awaiting_review",
      runtime: { kind: "vm", threadId: ThreadId.make("thread") },
      responsePending: true,
      pendingResponseOperation: "request_changes",
      pendingResponseId: "queued",
      progress: {
        ...current.progress!,
        status: "awaiting_review",
        checkpoint: {
          checkpointId: "review",
          turnId: "turn",
          checkpointRef: "ref",
          checkpointTurnCount: 1,
        },
      },
    });
    setWorkflowResponseDraft(registry, scope, current.jobId, "review", text, {
      ...context,
      organizationSkills: ["design", "review"],
    });
    expect(check()).toEqual([]);
    setWorkflowResponseDraft(registry, scope, current.jobId, "review", text, {
      ...context,
      organizationSkills: ["review"],
    });
    expect(
      hasUnsavedWorkflowWork(registry.get(workflowDraftAtom), registry.get(workflowJobReadAtom)),
    ).toBe(true);
    expect(check()).toEqual([
      { ...context, jobKey, checkpointId: "review", deliveryUnconfirmed: false },
    ]);
  });

  it.each([
    "cancelling",
    "restored after cancellation",
    "cancelled",
    "access lost",
    "queue withdrawn",
    "replacement",
    "hidden replacement",
    "advanced to another author's response",
    "advanced to changed response",
    "truncated history",
    "evicted history",
    "applied",
  ] as const)("protects exact response content when a VM receipt is %s", (event) => {
    const registry = setup();
    const current = job();
    const draftText =
      event === "truncated history"
        ? "x".repeat(WORKFLOW_RESPONSE_SUMMARY_TEXT_LIMIT + 1)
        : "Private response";
    const checkpointId = "review";
    const context = {
      workflowName: "Implementation",
      stepTitle: "Review",
      kind: "review",
    } as const;
    const state = () => registry.get(workflowDraftAtom);
    const reads = () => registry.get(workflowJobReadAtom);
    setWorkflowResponseDraft(registry, scope, current.jobId, checkpointId, draftText, context);
    const request = beginWorkflowJobRequest(registry, scope, current.jobId, "request_changes")!;
    recordWorkflowResponse(registry, scope, current.jobId, {
      checkpointId,
      operation: "request_changes",
      userId: scope.accountId,
      text: draftText,
      requestEpoch: request.epoch,
    });
    expect(hasUnsavedWorkflowWork(state(), reads())).toBe(true);
    expect(summarizeWorkflowClose(state(), reads()).responses[0]?.deliveryUnconfirmed).toBe(true);

    const accepted = {
      ...current,
      status: "awaiting_review",
      runtime: { kind: "vm", threadId: ThreadId.make("thread") },
      responsePending: true,
      pendingResponseOperation: "request_changes",
      pendingResponseId: "queued",
      progress: {
        ...current.progress!,
        status: "awaiting_review",
        checkpoint: {
          checkpointId,
          turnId: "turn",
          checkpointRef: "ref",
          checkpointTurnCount: 1,
        },
      },
    } satisfies RepositoryWorkflowJob;
    expect(settleWorkflowJobRequest(registry, request, accepted)).toBe(true);
    expect(hasUnsavedWorkflowWork(state(), reads())).toBe(false);
    expect(summarizeWorkflowClose(state(), reads()).responses).toHaveLength(0);

    activateWorkflowJobView(registry, scope, "another-job");
    expect(hasUnsavedWorkflowWork(state(), reads())).toBe(false);
    activateWorkflowJobView(registry, scope, current.jobId);
    const {
      pendingResponseId: _identity,
      pendingResponseOperation: _operation,
      ...withoutReceipt
    } = accepted;
    const applied = {
      checkpointId,
      stepId: "review",
      generation: 1,
      operation: "request_changes" as const,
      userId: scope.accountId,
      text: draftText,
      createdAt: current.updatedAt,
    };
    const next = beginWorkflowJobRequest(registry, scope, current.jobId)!;
    if (event === "access lost") {
      expect(settleWorkflowJobRequest(registry, next, "Access lost", true)).toBe(false);
    } else if (event === "applied") {
      expect(
        settleWorkflowJobRequest(registry, next, {
          ...withoutReceipt,
          status: "done",
          responsePending: false,
          progress: {
            ...accepted.progress,
            status: "done",
            checkpoint: null,
            responses: [applied],
          },
        }),
      ).toBe(true);
      expect(hasUnsavedWorkflowWork(state(), reads())).toBe(false);
      expect(
        state().responses[workflowSessionKey(scope, current.jobId)]?.[checkpointId],
      ).toBeUndefined();
      return;
    } else if (
      event === "advanced to another author's response" ||
      event === "advanced to changed response" ||
      event === "truncated history" ||
      event === "evicted history"
    ) {
      const otherResponse =
        event === "advanced to another author's response"
          ? { ...applied, userId: "another-member" }
          : {
              ...applied,
              text:
                event === "truncated history"
                  ? draftText.slice(0, WORKFLOW_RESPONSE_SUMMARY_TEXT_LIMIT)
                  : "Changed by this account",
            };
      expect(
        settleWorkflowJobRequest(registry, next, {
          ...withoutReceipt,
          responsePending: false,
          progress: {
            ...accepted.progress,
            revision: accepted.progress.revision + 1,
            checkpoint: { ...accepted.progress.checkpoint, checkpointId: "next-checkpoint" },
            responses:
              event === "evicted history"
                ? Array.from({ length: WORKFLOW_RESPONSE_SUMMARY_COUNT_LIMIT }, (_, index) => ({
                    ...otherResponse,
                    checkpointId: `later-checkpoint-${index}`,
                  }))
                : [otherResponse],
          },
        }),
      ).toBe(true);
    } else {
      const result =
        event === "cancelling" || event === "restored after cancellation"
          ? { ...withoutReceipt, status: "cancelling" as const }
          : event === "cancelled"
            ? {
                ...withoutReceipt,
                status: "cancelled" as const,
                progress: null,
                responsePending: false,
              }
            : event === "replacement"
              ? { ...accepted, pendingResponseId: "different-response" }
              : event === "hidden replacement"
                ? { ...withoutReceipt, pendingResponseOperation: "request_changes" as const }
                : { ...withoutReceipt, responsePending: false };
      expect(settleWorkflowJobRequest(registry, next, result)).toBe(true);
    }

    expect(hasUnsavedWorkflowWork(state(), reads())).toBe(true);
    activateWorkflowJobView(registry, scope, "another-job");
    expect(summarizeWorkflowClose(state(), reads()).responses[0]?.deliveryUnconfirmed).toBe(true);
    expect(state().responses[workflowSessionKey(scope, current.jobId)]?.[checkpointId]).toBe(
      draftText,
    );

    if (event === "restored after cancellation") {
      activateWorkflowJobView(registry, scope, current.jobId);
      const read = beginWorkflowJobRequest(registry, scope, current.jobId)!;
      expect(settleWorkflowJobRequest(registry, read, accepted)).toBe(true);
      expect(hasUnsavedWorkflowWork(state(), reads())).toBe(false);
      activateWorkflowJobView(registry, scope, "another-job");
      expect(hasUnsavedWorkflowWork(state(), reads())).toBe(false);
      expect(summarizeWorkflowClose(state(), reads()).responses).toEqual([]);
    }

    setWorkflowResponseDraft(
      registry,
      scope,
      current.jobId,
      checkpointId,
      "Edited response",
      context,
    );
    expect(hasUnsavedWorkflowWork(state(), reads())).toBe(true);
    expect(summarizeWorkflowClose(state(), reads()).responses).toEqual([
      {
        ...context,
        jobKey: workflowSessionKey(scope, current.jobId),
        checkpointId,
        deliveryUnconfirmed: false,
      },
    ]);
  });
});

describe("workflow session and request ownership", () => {
  it("requires a current exact VM diff and a job read started after returning", () => {
    const registry = setup();
    const key = workflowSessionKey(scope, "job");
    const state = () =>
      workflowReviewApprovalState(
        registry.get(workflowDraftAtom).reviews[key],
        registry.get(workflowJobReadAtom).jobs[key]!,
      );
    const threadId = ThreadId.make("thread");
    const placement = { environmentId: EnvironmentId.make("vm"), threadId, generation: 2 };
    const checkpoint = { checkpointId: "current", turnId: "turn-2", checkpointTurnCount: 2 };
    const current = {
      ...job(2),
      runtime: { kind: "vm", threadId },
      progress: { ...job(2).progress!, checkpoint: { ...checkpoint, checkpointRef: "ref" } },
    } satisfies RepositoryWorkflowJob;
    settleWorkflowJobRequest(registry, beginWorkflowJobRequest(registry, scope, "job")!, current);
    expect(state()).toBe("inspect");

    beginWorkflowReview(registry, scope, "job", "old", checkpoint);
    bindWorkflowReviewPlacement(registry, scope, "job", "old", placement);
    beginWorkflowReview(registry, scope, "job", "new", checkpoint);
    bindWorkflowReviewPlacement(registry, scope, "job", "new", placement);
    const origin = {
      ...scope,
      jobId: "job",
      threadId,
      reviewVisitId: "new",
      reviewCheckpoint: checkpoint,
    };
    const diff = { threadId, fromTurnCount: 1, toTurnCount: 2, diff: "" };
    const oldDiff = { ...diff, completeWorkflowReview: true } as const;
    const completeDiff = { ...oldDiff, targetTurnId: TurnId.make(checkpoint.turnId) };
    expect(recordWorkflowReviewDiff(registry, origin, placement, diff)).toBe(false);
    expect(recordWorkflowReviewDiff(registry, origin, placement, oldDiff)).toBe(false);
    expect(
      recordWorkflowReviewDiff(registry, origin, placement, {
        ...completeDiff,
        targetTurnId: TurnId.make("reused-count"),
      }),
    ).toBe(false);
    expect(
      recordWorkflowReviewDiff(
        registry,
        { ...origin, reviewVisitId: "old" },
        placement,
        completeDiff,
      ),
    ).toBe(false);
    expect(
      recordWorkflowReviewDiff(registry, origin, { ...placement, generation: 1 }, completeDiff),
    ).toBe(false);
    expect(
      recordWorkflowReviewDiff(registry, origin, placement, { ...completeDiff, fromTurnCount: 0 }),
    ).toBe(false);
    expect(recordWorkflowReviewDiff(registry, origin, placement, completeDiff)).toBe(true);

    const previousRead = beginWorkflowJobRequest(registry, scope, "job")!;
    requireFreshWorkflowReviewRead(registry, scope, "job");
    expect(settleWorkflowJobRequest(registry, previousRead, current)).toBe(false);
    settleWorkflowJobRequest(registry, beginWorkflowJobRequest(registry, scope, "job")!, "offline");
    expect(state()).toBe("checking");
    settleWorkflowJobRequest(registry, beginWorkflowJobRequest(registry, scope, "job")!, current);
    expect(state()).toBe("allowed");
    clearWorkflowScope(registry, scope);
    expect(registry.get(workflowDraftAtom).reviews[key]).toBeUndefined();
  });

  it("accepts only the current complete saved Agent result and requires a fresh job read", () => {
    const registry = setup();
    const checkpoint = {
      kind: "review" as const,
      checkpointId: "current",
      turnId: "turn-2",
      checkpointTurnCount: 2,
      checkpointRef: "ref-2",
    };
    const current: RepositoryWorkflowJob = {
      ...job(2),
      status: "awaiting_review",
      runtime: { kind: "vm", threadId: ThreadId.make("thread") },
      progress: { ...job(2).progress!, status: "awaiting_review", checkpoint },
    };
    settleWorkflowJobRequest(registry, beginWorkflowJobRequest(registry, scope, "job")!, current);
    const key = workflowSessionKey(scope, "job");
    const state = () =>
      workflowReviewApprovalState(
        registry.get(workflowDraftAtom).reviews[key],
        registry.get(workflowJobReadAtom).jobs[key]!,
      );
    expect(state()).toBe("inspect");
    beginWorkflowReview(registry, scope, "job", "visit", checkpoint);
    const result = {
      resultId: "11111111-1111-4111-8111-111111111111",
      stepId: "agent",
      turnId: "turn-2",
      turnCount: 2,
      outcome: "completed" as const,
      createdAt: "now",
      checkpointRef: "ref-2",
      baselineCommitId: "base",
      commitId: "commit",
      treeId: "tree",
      patch: {
        artifactId: "22222222-2222-4222-8222-222222222222",
        sha256: "a".repeat(64),
        sizeBytes: 0,
      },
    };
    for (const other of [
      { ...result, turnId: "turn-1" },
      { ...result, checkpointRef: "old-ref" },
      { ...result, outcome: "cancelled" as const },
    ])
      expect(recordSavedWorkflowReviewDiff(registry, scope, "job", "visit", other)).toBe(false);
    expect(recordSavedWorkflowReviewDiff(registry, scope, "job", "visit", result)).toBe(true);
    expect(state()).toBe("checking");
    requireFreshWorkflowReviewRead(registry, scope, "job");
    settleWorkflowJobRequest(registry, beginWorkflowJobRequest(registry, scope, "job")!, current);
    expect(state()).toBe("allowed");
    settleWorkflowJobRequest(registry, beginWorkflowJobRequest(registry, scope, "job")!, {
      ...current,
      progress: {
        ...current.progress!,
        revision: 3,
        checkpoint: {
          ...checkpoint,
          checkpointId: "new",
          turnId: "turn-3",
          checkpointTurnCount: 3,
        },
      },
    });
    expect(state()).toBe("inspect");
  });

  it("releases inactive frozen snapshots while retaining their revision fence", () => {
    const registry = setup();
    const key = workflowSessionKey(scope, "job");
    settleWorkflowJobRequest(registry, beginWorkflowJobRequest(registry, scope, "job")!, job(4));
    activateWorkflowJobView(registry, scope, "other-job");
    expect(registry.get(workflowJobReadAtom).jobs[key]).toMatchObject({
      job: null,
      highestRevision: 4,
    });
    activateWorkflowJobView(registry, scope, "job");
    expect(
      settleWorkflowJobRequest(registry, beginWorkflowJobRequest(registry, scope, "job")!, job(3)),
    ).toBe(false);
  });
  it("settles an inactive mutation without caching another full snapshot", () => {
    const registry = setup();
    settleWorkflowJobRequest(registry, beginWorkflowJobRequest(registry, scope, "job")!, job());
    const pending = beginWorkflowJobRequest(registry, scope, "job", "approve")!;
    activateWorkflowJobView(registry, scope, "other-job");
    expect(settleWorkflowJobRequest(registry, pending, job(2))).toBe(true);
    expect(registry.get(workflowJobReadAtom).jobs[workflowSessionKey(scope, "job")]).toMatchObject({
      job: null,
      mutation: null,
      highestRevision: 2,
    });
  });
  it("accepts authoritative terminal states that have no executor progress", () => {
    const registry = setup();
    settleWorkflowJobRequest(registry, beginWorkflowJobRequest(registry, scope, "job")!, job(4));
    const terminal = { ...job(), status: "cancelled" as const, progress: null };
    expect(
      settleWorkflowJobRequest(
        registry,
        beginWorkflowJobRequest(registry, scope, "job")!,
        terminal,
      ),
    ).toBe(true);
    expect(
      registry.get(workflowJobReadAtom).jobs[workflowSessionKey(scope, "job")]?.job?.status,
    ).toBe("cancelled");
  });
  it("drops a cached run on an authoritative access loss", () => {
    const registry = setup();
    const key = workflowSessionKey(scope, "job");
    settleWorkflowJobRequest(registry, beginWorkflowJobRequest(registry, scope, "job")!, job(4));
    settleWorkflowJobRequest(
      registry,
      beginWorkflowJobRequest(registry, scope, "job")!,
      "Repository access revoked",
      true,
    );
    expect(registry.get(workflowJobReadAtom).jobs[key]).toMatchObject({
      job: null,
      error: "Repository access revoked",
    });
  });
  it("clears a lost-reply response only after a later read proves exact acceptance", () => {
    const registry = setup();
    const key = workflowSessionKey(scope, "job");
    updateWorkflowDrafts(registry, scope.accountId, (state) => ({
      ...state,
      responses: { [key]: { checkpoint: "Feedback" } },
    }));
    recordWorkflowResponse(registry, scope, "job", {
      checkpointId: "checkpoint",
      operation: "request_changes",
      userId: scope.accountId,
      text: "Feedback",
    });
    const next = {
      ...job(2),
      progress: {
        ...job(2).progress!,
        responses: [
          {
            checkpointId: "checkpoint",
            stepId: "review",
            generation: 0,
            operation: "request_changes" as const,
            userId: scope.accountId,
            text: "Feedback",
            createdAt: "2026-10-13",
          },
        ],
      },
    };
    settleWorkflowJobRequest(registry, beginWorkflowJobRequest(registry, scope, "job")!, next);
    expect(registry.get(workflowDraftAtom).responses[key]).toEqual({});
  });
  it("retains text edited during delivery when polling acknowledges the older submission", () => {
    const registry = setup();
    const key = workflowSessionKey(scope, "job");
    recordWorkflowResponse(registry, scope, "job", {
      checkpointId: "checkpoint",
      operation: "input",
      userId: scope.accountId,
      text: "Original",
    });
    updateWorkflowDrafts(registry, scope.accountId, (state) => ({
      ...state,
      responses: { [key]: { checkpoint: "Edited" } },
    }));
    const next = {
      ...job(2),
      progress: {
        ...job(2).progress!,
        responses: [
          {
            checkpointId: "checkpoint",
            stepId: "input",
            generation: 0,
            operation: "input" as const,
            userId: scope.accountId,
            text: "Original",
            createdAt: "2026-10-13",
          },
        ],
      },
    };
    settleWorkflowJobRequest(registry, beginWorkflowJobRequest(registry, scope, "job")!, next);
    expect(registry.get(workflowDraftAtom).responses[key]?.checkpoint).toBe("Edited");
  });
  it("invalidates an older poll when a same-revision relay control is acknowledged", () => {
    const registry = setup();
    const poll = beginWorkflowJobRequest(registry, scope, "job")!;
    const mutation = beginWorkflowJobRequest(registry, scope, "job", "pause-request")!;
    const next = {
      ...job(),
      pendingManualControl: {
        operation: "pause" as const,
        expectedRevision: 1,
        controlId: "pause",
      },
    };
    expect(settleWorkflowJobRequest(registry, mutation, next)).toBe(true);
    expect(settleWorkflowJobRequest(registry, poll, job())).toBe(false);
    expect(
      registry.get(workflowJobReadAtom).jobs[workflowSessionKey(scope, "job")]?.job
        ?.pendingManualControl,
    ).toEqual(next.pendingManualControl);
  });
  it("keeps a mutation alive across view unmount and prevents duplicate controls", () => {
    const registry = setup();
    const request = beginWorkflowJobRequest(registry, scope, "job", "approve")!;
    invalidateWorkflowJobRead(registry, scope, "job");
    expect(beginWorkflowJobRequest(registry, scope, "job", "second-approve")).toBeNull();
    expect(beginWorkflowJobRequest(registry, scope, "job")).toBeNull();
    expect(settleWorkflowJobRequest(registry, request, job(2))).toBe(true);
  });
  it("never reuses a read token after signing out and returning to the same account", () => {
    const registry = setup();
    const old = beginWorkflowJobRequest(registry, scope, "job")!;
    setWorkflowSessionAccount(registry, null);
    setWorkflowSessionAccount(registry, scope.accountId);
    const current = beginWorkflowJobRequest(registry, scope, "job")!;
    expect(settleWorkflowJobRequest(registry, old, job(9))).toBe(false);
    expect(settleWorkflowJobRequest(registry, current, job(1))).toBe(true);
  });
  it("does not let cleared repository reads reappear after access is restored", () => {
    const registry = setup();
    const old = beginWorkflowJobRequest(registry, scope, "job")!;
    clearWorkflowScope(registry, scope);
    const current = beginWorkflowJobRequest(registry, scope, "job")!;
    expect(settleWorkflowJobRequest(registry, old, job())).toBe(false);
    expect(settleWorkflowJobRequest(registry, current, job(2))).toBe(true);
  });
  it("retains acknowledged progress through disconnects and rejects lower revisions", () => {
    const registry = setup();
    settleWorkflowJobRequest(registry, beginWorkflowJobRequest(registry, scope, "job")!, job(4));
    expect(
      settleWorkflowJobRequest(registry, beginWorkflowJobRequest(registry, scope, "job")!, job(3)),
    ).toBe(false);
    settleWorkflowJobRequest(
      registry,
      beginWorkflowJobRequest(registry, scope, "job")!,
      "Disconnected",
    );
    const read = registry.get(workflowJobReadAtom).jobs[workflowSessionKey(scope, "job")]!;
    expect(read.job?.progress?.revision).toBe(4);
    expect(read.error).toBe("Disconnected");
  });
  it("clears a failed read once a later read succeeds", () => {
    const registry = setup();
    const read = () => registry.get(workflowJobReadAtom).jobs[workflowSessionKey(scope, "job")];
    settleWorkflowJobRequest(registry, beginWorkflowJobRequest(registry, scope, "job")!, "Offline");
    expect(read()).toMatchObject({ error: "Offline", actionError: null });
    settleWorkflowJobRequest(registry, beginWorkflowJobRequest(registry, scope, "job")!, job(2));
    expect(read()).toMatchObject({ error: null, actionError: null });
  });
  it("keeps a failed action through later reads until another action starts or the run is left", () => {
    const registry = setup();
    const read = () => registry.get(workflowJobReadAtom).jobs[workflowSessionKey(scope, "job")];
    const failed = { action: "approve", message: "Relay unavailable" };
    settleWorkflowJobRequest(registry, beginWorkflowJobRequest(registry, scope, "job")!, job());
    settleWorkflowJobRequest(
      registry,
      beginWorkflowJobRequest(registry, scope, "job", "approve")!,
      failed.message,
    );
    settleWorkflowJobRequest(registry, beginWorkflowJobRequest(registry, scope, "job")!, "Offline");
    settleWorkflowJobRequest(registry, beginWorkflowJobRequest(registry, scope, "job")!, job(2));
    expect(read()).toMatchObject({ error: null, actionError: failed });

    const cancel = beginWorkflowJobRequest(registry, scope, "job", "cancel")!;
    expect(read()?.actionError).toBeNull();
    settleWorkflowJobRequest(registry, cancel, "Busy");
    expect(read()?.actionError).toEqual({ action: "cancel", message: "Busy" });
    clearWorkflowActionError(registry, scope, "job");
    expect(read()?.actionError).toBeNull();
  });
  it("isolates response text by repository, job and checkpoint and clears it on sign-out", () => {
    const registry = setup();
    const other = { ...scope, repositoryId: RelayRepositoryId.make("other") };
    const key = workflowSessionKey(scope, "job");
    updateWorkflowDrafts(registry, scope.accountId, (state) => ({
      ...state,
      responses: { [key]: { checkpoint: "Feedback" } },
    }));
    expect(
      registry.get(workflowDraftAtom).responses[workflowSessionKey(other, "job")],
    ).toBeUndefined();
    setWorkflowSessionAccount(registry, null);
    expect(registry.get(workflowDraftAtom).responses).toEqual({});
  });
});

it("does not infer completion from the position of a reworked step", () => {
  const current = {
    ...job(),
    progress: {
      ...job().progress!,
      stepId: "review",
      steps: [{ stepId: "agent", generation: 1, status: "pending" as const }],
    },
  };
  expect(workflowStepState(current, "agent")).toBe("pending");
});

it("recognizes a definite repository access rejection", () => {
  const cause = {
    cause: new RelayTenancyForbiddenError({
      code: "tenancy_forbidden",
      reason: "no_repository_access",
      traceId: "trace",
    }),
  };
  expect(workflowJobAccessLost(cause)).toBe(true);
  expect(workflowJobAccessLost(new Error("Offline"))).toBe(false);
});

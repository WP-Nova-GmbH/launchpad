import type { ThreadPromptQueue } from "@t3tools/contracts";
import {
  isTerminalWorkflowJob,
  workflowAgentPromptId,
  WORKFLOW_RESPONSE_SUMMARY_COUNT_LIMIT,
  WORKFLOW_RESPONSE_SUMMARY_TEXT_LIMIT,
} from "@t3tools/contracts/workflows";
import type { WorkflowRun } from "./WorkflowRunStore.ts";

export const activeWorkflowStep = (run: WorkflowRun) =>
  run.workflow.definition.steps[run.sequence?.cursor ?? 0];

export function workflowSkillPass(run: WorkflowRun) {
  const step = activeWorkflowStep(run);
  if (step?.kind !== "agent") return null;
  const sequence = run.sequence;
  // Conversation answers can follow the rework request, so search for it.
  const feedback = sequence?.feedback
    ? sequence.responses.findLast((response) => response.operation === "request_changes")
    : undefined;
  const names = [
    ...new Set([
      ...(step.organizationSkills ?? []),
      ...(feedback?.operation === "request_changes" &&
      feedback.generation + 1 === sequence?.generation
        ? (feedback.organizationSkills ?? [])
        : []),
    ]),
  ];
  if (!names.length) return null;
  return {
    threadId: run.progress.threadId,
    jobId: run.jobId,
    passId: `${sequence?.generation ?? 0}/${step.id}`,
    names,
  };
}

/**
 * Waiting for a person before any Agent produced a result, so a VM paused here
 * has no agent conversation to carry over. A Conversation question always has one.
 */
export const isWorkflowBeforeAgent = (run: Pick<WorkflowRun, "progress" | "sequence">) =>
  run.progress.checkpoint?.kind === "input" &&
  !run.progress.checkpoint.result &&
  run.sequence?.completed.every((step) => step.checkpoint === null) === true;

/** The active Conversation step's answers so far; rework and new steps start again at 0. */
export function workflowRound(run: WorkflowRun) {
  const step = activeWorkflowStep(run);
  const sequence = run.sequence;
  if (step?.kind !== "agent" || !step.conversation || !sequence) return 0;
  return sequence.responses.filter(
    (response) =>
      response.operation === "input" &&
      response.stepId === step.id &&
      response.generation === sequence.generation,
  ).length;
}

/**
 * Responses with earlier Conversation answers cut to their summary. The agent's thread
 * keeps every answer in full, and a VM saves the whole run in a size-limited recovery
 * record, so only the latest answer, which a capacity retry sends again, stays whole.
 */
export function withConversationAnswerSummaries(
  run: WorkflowRun,
  responses: NonNullable<WorkflowRun["sequence"]>["responses"],
) {
  const steps = run.workflow.definition.steps;
  return responses.map((response) =>
    response.operation === "input" &&
    response.text !== null &&
    response.text.length > WORKFLOW_RESPONSE_SUMMARY_TEXT_LIMIT &&
    steps.find((step) => step.id === response.stepId)?.kind === "agent"
      ? { ...response, text: response.text.slice(0, WORKFLOW_RESPONSE_SUMMARY_TEXT_LIMIT) }
      : response,
  );
}

export function workflowPromptId(run: WorkflowRun) {
  const sequence = run.sequence;
  return workflowAgentPromptId(
    run.jobId,
    activeWorkflowStep(run)?.id,
    sequence?.generation ?? 0,
    sequence?.completed.some((step) => step.checkpoint) === true,
    run.capacityRetry?.attempt,
    workflowRound(run),
  );
}

/** A requested hold permits only the already-reserved Agent step to finish. */
export const workflowAllowsPrompt = (run: WorkflowRun, messageId: string) =>
  !run.manualPause ||
  (run.manualPause.state === "requested" && run.manualPause.promptId === messageId);

export const admittedWorkflowTurnId = (queue: ThreadPromptQueue | undefined, promptId: string) =>
  queue?.admissions.find((entry) => entry.messageId === promptId)?.turnId;

export const workflowTurnPauseDetails = {
  unknownResult:
    "The admitted turn was resolved without a confirmed result. Cancel this job before starting again.",
  incompleteResult:
    "The agent turn stopped without a complete result. Cancel this job before starting again.",
  stoppedTurn:
    "The admitted turn could not be reattached after stopping. Cancel this job before starting again.",
  missingCheckpoint:
    "The result checkpoint could not be saved. Cancel this job before starting again.",
  unconfirmedDelivery:
    "Prompt delivery could not be confirmed. Cancel this job before starting again.",
};
const recoverableTurnPauses = new Set([
  ...Object.values(workflowTurnPauseDetails),
  "The admitted turn could not be reconciled. Cancel this job before starting again.",
]);

export function canRecoverPausedWorkflowTurn(run: WorkflowRun) {
  return (
    run.progress.status === "paused" &&
    run.executionReserved &&
    run.progress.detail !== null &&
    recoverableTurnPauses.has(run.progress.detail) &&
    !run.progress.retryablePreparation &&
    !run.pendingPreparationRetry &&
    !run.cancellationAttempt &&
    !run.pendingQueueDismissal &&
    !run.approvalAttempt &&
    activeWorkflowStep(run)?.kind === "agent" &&
    workflowAllowsPrompt(run, workflowPromptId(run))
  );
}

/** Move only after saving the current step's result or human response. */
export function advanceWorkflow(run: WorkflowRun): WorkflowRun {
  const sequence = run.sequence!;
  const step = activeWorkflowStep(run);
  const latestResult = sequence.completed.findLast((entry) => entry.checkpoint !== null);
  const status = !step
    ? "finishing"
    : step.kind === "agent" || step.kind === "action"
      ? "waiting_capacity"
      : step.kind === "input"
        ? "awaiting_input"
        : "awaiting_review";
  const checkpointId = step
    ? `workflow:${run.jobId}:checkpoint:${step.id}:${sequence.generation}`
    : `workflow:${run.jobId}:completion:${sequence.generation}`;
  const checkpoint =
    step?.kind === "input"
      ? {
          checkpointId,
          kind: "input" as const,
          stepId: step.id,
          generation: sequence.generation,
          role: step.role,
          question: step.question,
        }
      : (step?.kind === "review" || !step) && latestResult?.checkpoint
        ? {
            ...latestResult.checkpoint,
            checkpointId,
            kind: "review" as const,
            stepId: step?.id ?? latestResult.stepId,
            generation: sequence.generation,
            role: step?.kind === "review" ? step.role : ("maintainer" as const),
          }
        : null;
  return {
    ...run,
    capacityRetry: undefined,
    promptDispatched: false,
    executionReserved: false,
    preparedHead: run.preparedHead ?? latestResult?.head ?? null,
    progress: {
      ...run.progress,
      revision: run.progress.revision + 1,
      status,
      stepId: step?.id,
      generation: sequence.generation,
      checkpoint,
      approvalPending: false,
      retryableApproval: false,
      retryablePreparation: false,
      skillPreparationFailed: undefined,
      detail: status === "waiting_capacity" ? "Waiting for executor capacity." : null,
    },
  };
}

export function workflowProgressStatus(
  status: WorkflowRun["progress"]["status"],
  manuallyPaused: boolean,
): WorkflowRun["progress"]["status"] {
  return manuallyPaused && !isTerminalWorkflowJob(status) ? "paused" : status;
}

/**
 * Summaries are bounded; full answers remain in the environment's durable record, and
 * earlier Conversation answers in the agent's thread.
 */
export function workflowProgress(run: WorkflowRun): WorkflowRun["progress"] {
  const sequence = run.sequence;
  if (!sequence) return { ...run.progress, manualPauseSupported: false };
  const pause = run.manualPause;
  const progress = {
    ...run.progress,
    manualPauseSupported: Boolean(run.providerContinuation),
    manualPause: pause ? { state: pause.state } : null,
    underlyingStatus: run.progress.status,
    lastManualControl: run.lastManualControl ?? null,
    status: workflowProgressStatus(run.progress.status, pause?.state === "paused"),
  };
  return {
    ...progress,
    ...(run.capacityRetry ? { agentRetryAttempt: run.capacityRetry.attempt } : {}),
    ...(workflowRound(run) ? { round: workflowRound(run) } : {}),
    hasThread: sequence.started,
    steps: run.workflow.definition.steps.map((step, index) => {
      const completed = sequence.completed.find((entry) => entry.stepId === step.id);
      return {
        stepId: step.id,
        generation: completed?.generation ?? sequence.generation,
        status: completed
          ? ("completed" as const)
          : index === sequence.cursor && !["cancelled", "failed"].includes(run.progress.status)
            ? ["running", "preparing"].includes(run.progress.status)
              ? ("running" as const)
              : ("waiting" as const)
            : ("pending" as const),
        ...(completed?.endedByAgent ? { endedByAgent: completed.endedByAgent } : {}),
        ...(completed?.route ? { route: completed.route } : {}),
        ...(completed?.handoffNote ? { handoffNote: completed.handoffNote } : {}),
      };
    }),
    pullRequestUrl: run.publication?.pullRequestUrl ?? null,
    actions: (run.actions ?? []).slice(-32).map((action) => ({
      ...(action.retryRevision !== undefined ? { retryRevision: action.retryRevision } : {}),
      actionId: action.actionId,
      stepId: action.stepId,
      generation: action.generation,
      operation: action.operation,
      state: action.state,
      detail: action.detail?.slice(0, 500) ?? null,
      commitSha: action.commitSha,
      pullRequestUrl: action.pullRequestUrl,
      retryable: ["uncertain", "failed"].includes(action.state),
    })),
    responses: sequence.responses.slice(-WORKFLOW_RESPONSE_SUMMARY_COUNT_LIMIT).map((response) => ({
      ...response,
      text: response.text?.slice(0, WORKFLOW_RESPONSE_SUMMARY_TEXT_LIMIT) ?? null,
    })),
  };
}

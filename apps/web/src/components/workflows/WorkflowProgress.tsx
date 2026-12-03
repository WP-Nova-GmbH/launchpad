import {
  isTerminalWorkflowJob,
  type RepositoryWorkflowJob,
  type WorkflowStep,
} from "@t3tools/contracts/workflows";
import {
  workflowApprovalPending,
  workflowVmRecoveryDisplay,
} from "@t3tools/client-runtime/relay/workflow-responses";
import {
  workflowStatusLabel,
  workflowStepState,
} from "@t3tools/client-runtime/relay/workflow-session";
import {
  ActivityIcon,
  CheckIcon,
  CircleAlertIcon,
  ClockIcon,
  MinusIcon,
  SquareIcon,
} from "lucide-react";

import { cn } from "../../lib/utils";
import type { WorkflowRecovery } from "./WorkflowCompletionRecovery";
import { workflowConversationCheckpoint } from "./workflowConversation";

const completedStep = { label: "Completed", Icon: CheckIcon, tone: "text-success-foreground" };
const upcomingStep = { label: "Upcoming", Icon: MinusIcon, tone: "text-muted-foreground" };
const notReachedStep = { ...upcomingStep, label: "Not reached" };
const incompleteStep = { ...upcomingStep, label: "Incomplete" };
const unknownStep = { ...upcomingStep, label: "Status unavailable" };
const activeStep = { Icon: ActivityIcon, tone: "text-info-foreground" };
const waitingStep = { Icon: ClockIcon, tone: "text-warning-foreground" };
const attentionStep = { Icon: CircleAlertIcon, tone: "text-error-foreground" };

const stepKindLabels = {
  agent: "Agent",
  conversation: "Conversation",
  input: "Input",
  review: "Review",
  action: "GitHub",
};
/** Conversation steps are Agent steps that wait for answers like Input steps. */
const stepKind = (step: WorkflowStep) =>
  step.kind === "agent" && step.conversation ? "conversation" : step.kind;
const shortStatusLabels = new Map([
  ["Waiting for input", "Needs input"],
  ["Waiting for review", "Needs review"],
]);

/** The latest generation decides: a rework that asked questions was not skipped. */
function endedByAgent(job: RepositoryWorkflowJob, stepId: string) {
  const entries = job.progress?.steps?.filter((entry) => entry.stepId === stepId) ?? [];
  const latest = Math.max(-1, ...entries.map((entry) => entry.generation));
  return entries.find((entry) => entry.generation === latest)?.endedByAgent;
}

function workflowProgressStatus(job: RepositoryWorkflowJob, recovery?: WorkflowRecovery | null) {
  const { status, progress, pendingManualControl, pendingResponseOperation } = job;
  if (status === "failed") return { ...attentionStep, label: "Failed" };
  if (status === "cancelled") return { ...upcomingStep, Icon: SquareIcon, label: "Canceled" };
  if (status === "done" || status === "cancelling")
    return { ...activeStep, label: workflowStatusLabel(status) };

  if (pendingManualControl) {
    return {
      ...waitingStep,
      label: pendingManualControl.operation === "pause" ? "Pause requested" : "Resume requested",
    };
  }

  const vmRecovery = workflowVmRecoveryDisplay(job.vmRecovery);
  if (vmRecovery?.warning) return { ...attentionStep, label: vmRecovery.title };
  if (vmRecovery?.pending) return { ...waitingStep, label: vmRecovery.title };

  if (recovery && status !== "paused") {
    return { ...(recovery.blocked ? attentionStep : activeStep), label: recovery.title };
  }

  const approvalPending = workflowApprovalPending(job);

  if (status === "awaiting_input" || status === "awaiting_review") {
    if (status === "awaiting_review" && approvalPending)
      return { ...waitingStep, label: "Approval pending" };
    if (
      (status === "awaiting_input" && pendingResponseOperation === "input") ||
      (status === "awaiting_review" && pendingResponseOperation === "request_changes")
    )
      return { ...waitingStep, label: "Response pending" };
    if (job.responsePending && pendingResponseOperation === undefined)
      return { ...waitingStep, label: "Waiting for confirmation" };
    if (status === "awaiting_review" && progress?.retryableApproval)
      return { ...attentionStep, label: "Approval needs attention" };

    return {
      ...waitingStep,
      label: status === "awaiting_input" ? "Waiting for input" : "Waiting for review",
    };
  }

  return { ...activeStep, label: workflowStatusLabel(status) };
}

export function WorkflowProgress({
  job,
  recovery,
  preparing,
}: {
  job: RepositoryWorkflowJob;
  recovery: WorkflowRecovery | null;
  preparing?: boolean;
}) {
  const steps = job.workflow?.definition.steps;
  if (!steps?.length) return null;

  const progress = job.progress;
  const recordedSteps = new Set(progress?.steps?.map(({ stepId }) => stepId));
  const rows = steps.map((step) => ({
    step,
    state: recordedSteps.has(step.id) ? workflowStepState(job, step.id) : null,
  }));
  const reworked =
    (progress?.generation ?? 0) > 0 || progress?.steps?.some(({ generation }) => generation > 0);
  // The executor marks the Agent at the cursor active while its workspace is still being prepared.
  const preparationCursorState = job.status === "preparing" ? "running" : "waiting";
  const beforeFirstStep =
    preparing &&
    !reworked &&
    !progress?.checkpoint &&
    !progress?.responses?.length &&
    rows.every(
      ({ step, state }, index) =>
        state === "pending" ||
        (index === 0 &&
          step.kind === "agent" &&
          step.id === progress?.stepId &&
          state === preparationCursorState),
    );
  const complete = rows.filter(({ state }) => state === "completed").length;
  const hasCompleteCount = rows.every(({ state }) => state !== null);
  const failed = job.status === "failed";
  const canceled = job.status === "cancelled";
  const stopped = failed || canceled;
  const terminal = isTerminalWorkflowJob(job.status);
  const waitingForInput = job.status === "awaiting_input";
  const waitingForReview = job.status === "awaiting_review";
  const waiting = waitingForInput || waitingForReview;
  const checkpoint = progress?.checkpoint;
  const conversation = waitingForInput ? workflowConversationCheckpoint(checkpoint) : null;
  const conversationQuestion = !conversation
    ? null
    : conversation.closing
      ? "Planning looks finished · waiting for an answer"
      : `Question ${(progress?.round ?? 0) + 1} · waiting for an answer`;
  const waitingKind = waitingForInput ? "input" : "review";
  const checkpointStepId =
    waiting && checkpoint && (checkpoint.kind ?? "review") === waitingKind
      ? checkpoint.stepId
      : undefined;
  const reportedStep = recovery?.stepId ?? checkpointStepId ?? progress?.stepId;
  const activeRows = rows.filter(({ state }) => state === "running" || state === "waiting");
  const currentId =
    reportedStep ?? (!terminal && activeRows.length === 1 ? activeRows[0]?.step.id : undefined);
  const currentIndex = rows.findIndex(
    ({ step, state }) =>
      step.id === currentId &&
      state !== "completed" &&
      (!waiting ||
        step.id === recovery?.stepId ||
        step.kind === waitingKind ||
        (waitingForInput && stepKind(step) === "conversation")),
  );
  const pointedStep = rows[currentIndex];
  const current =
    !beforeFirstStep &&
    (!terminal ||
      (stopped && (progress?.hasThread !== false || pointedStep?.step.kind === "input")))
      ? pointedStep
      : undefined;

  const summary = workflowProgressStatus(job, recovery);
  const statusLabel = summary.label;
  const runLevelRecovery = recovery?.title === statusLabel && recovery.stepId !== current?.step.id;
  const currentStep = runLevelRecovery ? workflowProgressStatus(job) : summary;
  const title = current?.step.title || "Untitled step";
  let context = statusLabel;
  if (current && !runLevelRecovery) {
    if (stopped) context = `${statusLabel} at ${title}`;
    else if (statusLabel === "Approval pending" || statusLabel === "Response pending")
      context = `${statusLabel} for ${title}`;
    else if (statusLabel === "Waiting for input") context = `${title} needs an answer`;
    else if (statusLabel === "Waiting for review") context = `${title} needs a decision`;
    else if (statusLabel === "Running") context = `${title} is running`;
    else context = `${title} (${statusLabel})`;
  }

  const completionCount = beforeFirstStep
    ? "No steps started"
    : hasCompleteCount
      ? `${complete} of ${steps.length} steps complete`
      : null;
  const laterStep = reworked
    ? { ...notReachedStep, label: "Not reached on this attempt" }
    : notReachedStep;

  const counter =
    job.status === "done"
      ? "Complete"
      : current
        ? `${currentIndex + 1} of ${steps.length}`
        : completionCount;
  return (
    <div className="min-w-0">
      <span role="status" className="sr-only">
        {completionCount ? `${context}. ${completionCount}` : current || recovery ? context : null}
      </span>
      <section aria-label="Run progress" className="text-sm wrap-anywhere">
        <header>
          <div className="flex flex-wrap items-baseline justify-between gap-x-2 gap-y-1">
            <h3 className="font-semibold">Run progress</h3>
            {counter ? (
              <span className="text-2xs tabular-nums text-(--run-muted)">{counter}</span>
            ) : null}
          </div>
          {!beforeFirstStep && (!current || runLevelRecovery) && job.status !== "done" ? (
            <p className="mt-1 text-xs text-(--run-muted)">{context}</p>
          ) : null}
        </header>
        <ol
          aria-label="Workflow steps"
          className="mt-2 flex flex-wrap gap-x-3.5 gap-y-2 @[651px]/run-detail:mt-4 @[651px]/run-detail:block"
        >
          {rows.map((row, index) => {
            const isCurrent = row === current;
            let presentation = unknownStep;
            if (row.state === "completed") presentation = completedStep;
            else if (isCurrent) presentation = currentStep;
            else if (stopped && row.state !== null) {
              presentation =
                pointedStep && index > currentIndex && row.state === "pending"
                  ? laterStep
                  : incompleteStep;
            } else if (beforeFirstStep || (!terminal && row.state === "pending"))
              presentation = upcomingStep;
            const { label, Icon, tone } = presentation;
            const kind = stepKindLabels[stepKind(row.step)];
            const showKind = presentation === completedStep || presentation === upcomingStep;
            const skipped =
              presentation === completedStep ? endedByAgent(job, row.step.id) : undefined;
            const subtitle = skipped
              ? "Skipped · agent had no questions"
              : showKind
                ? kind
                : conversationQuestion && isCurrent && label === "Waiting for input"
                  ? conversationQuestion
                  : label === "Running" && row.step.kind === "agent"
                    ? "Working"
                    : label === "Running" && row.step.kind === "action"
                      ? "Publishing"
                      : (shortStatusLabels.get(label) ?? label);
            const numbered =
              presentation === upcomingStep || (isCurrent && !stopped && Icon !== CircleAlertIcon);
            return (
              <li
                key={row.step.id}
                aria-current={isCurrent && !terminal ? "step" : undefined}
                className="relative flex min-w-0 items-center gap-x-1.5 text-xs @[651px]/run-detail:grid @[651px]/run-detail:grid-cols-[1.25rem_minmax(0,1fr)] @[651px]/run-detail:items-start @[651px]/run-detail:gap-x-2 @[651px]/run-detail:pb-4.75 @[651px]/run-detail:text-sm @[651px]/run-detail:before:absolute @[651px]/run-detail:before:inset-s-2.25 @[651px]/run-detail:before:top-5.25 @[651px]/run-detail:before:bottom-px @[651px]/run-detail:before:border-s @[651px]/run-detail:before:border-(--run-line) last:pb-0 last:before:hidden"
              >
                <span
                  aria-hidden
                  className={cn(
                    "grid size-4 shrink-0 place-items-center rounded-full border border-(--run-line) font-mono text-2xs leading-none text-(--run-muted) @[651px]/run-detail:size-5",
                    presentation === completedStep &&
                      "border-transparent bg-(--run-layer) text-(--run-ok)",
                    isCurrent &&
                      numbered &&
                      "border-(--run-accent) bg-(--run-accent-bg) text-(--run-accent)",
                    !numbered && presentation !== completedStep && tone,
                  )}
                >
                  {numbered ? index + 1 : <Icon className="size-3" />}
                </span>
                <span className="min-w-0">
                  <span
                    className={cn(
                      "block leading-5 text-(--run-muted)",
                      isCurrent && "font-semibold text-foreground",
                    )}
                  >
                    {row.step.title || "Untitled step"}
                  </span>
                  {subtitle !== label ? <span className="sr-only"> {label}</span> : null}
                  <span
                    aria-hidden={!showKind && subtitle !== label ? true : undefined}
                    className={cn(
                      "mt-0.5 text-2xs leading-tight text-(--run-muted)",
                      showKind || subtitle !== label
                        ? "sr-only @[651px]/run-detail:not-sr-only @[651px]/run-detail:block"
                        : "block",
                    )}
                  >
                    {subtitle}
                  </span>
                  {skipped ? (
                    <span className="mt-1 rounded-md bg-(--run-layer) px-2 py-1.5 text-2xs leading-snug text-(--run-muted) sr-only @[651px]/run-detail:not-sr-only @[651px]/run-detail:block">
                      {skipped.reason}
                    </span>
                  ) : null}
                </span>
              </li>
            );
          })}
        </ol>
      </section>
    </div>
  );
}

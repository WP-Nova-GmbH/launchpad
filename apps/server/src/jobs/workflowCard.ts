import {
  CheckpointRef,
  CommandId,
  type OrchestrationCommand,
  type ThreadPromptQueue,
  type WorkflowOrigin,
} from "@t3tools/contracts";
import { WorkflowVmDispatchBinding } from "@t3tools/contracts/workflows";
import { cardBranchName, jobBranchName, workflowPullMarker } from "@t3tools/shared/workflowStorage";
import * as Effect from "effect/Effect";
import * as Encoding from "effect/Encoding";
import * as Schema from "effect/Schema";
import { checkpointRefForThreadTurn } from "../checkpointing/Utils.ts";
import { ownershipReleased } from "./workflowOwnership.ts";
import type { WorkflowRun } from "./WorkflowRunStore.ts";

const sameBinding = Schema.toEquivalence(WorkflowVmDispatchBinding);

export const cardThreadId = (cardId: string) => `workflow:${cardId}`;
export const CARD_CONVERSATION_CLOSED =
  "A stage job started on this card, so this message was not sent. Send it again after the job finishes.";

export const workflowRunCardId = (run: Pick<WorkflowRun, "runtime">) =>
  run.runtime.kind === "vm" ? run.runtime.cardId : undefined;

export const workflowRunBranch = (
  run: Pick<WorkflowRun, "jobId" | "jobBranchPrefix" | "runtime">,
) => {
  const cardId = workflowRunCardId(run);
  return cardId === undefined
    ? jobBranchName(run.jobId, run.jobBranchPrefix)
    : cardBranchName(cardId);
};

export const workflowRunPullMarker = (run: Pick<WorkflowRun, "jobId" | "runtime">) =>
  workflowPullMarker({ jobId: run.jobId, cardId: workflowRunCardId(run) });

export const existingWorkflowPull = <
  P extends { readonly state: string; readonly body: string | null },
>(
  run: Pick<WorkflowRun, "jobId" | "runtime">,
  listed: ReadonlyArray<P>,
  sameTarget: (pr: P) => boolean,
) => {
  const marker = workflowRunPullMarker(run);
  const candidates =
    workflowRunCardId(run) === undefined ? listed : listed.filter((pr) => pr.state === "open");
  return candidates.length > 1 ||
    candidates.some((pr) => !sameTarget(pr) || !pr.body?.includes(marker))
    ? ("conflict" as const)
    : (candidates[0] ?? null);
};

export const workflowJobPromptPrefix = (jobId: string) => `workflow:${jobId}:`;

export const isLaterCardJob = (run: Pick<WorkflowRun, "runtime" | "previousCardJobId">) =>
  workflowRunCardId(run) !== undefined && run.previousCardJobId !== undefined;

export const cardThreadHandoverPending = (
  run: Pick<
    WorkflowRun,
    "runtime" | "previousCardJobId" | "sequence" | "promptDispatched" | "progress"
  >,
) =>
  isLaterCardJob(run) &&
  !run.sequence?.started &&
  !run.promptDispatched &&
  run.progress.status === "preparing";

export const cardThreadHandover = (
  run: Pick<WorkflowRun, "jobId" | "progress">,
  queue: ThreadPromptQueue | undefined,
  createdAt: string,
): ReadonlyArray<OrchestrationCommand> => {
  if (!queue || queue.pauseReason?.code === "delivery-unknown") return [];
  const own = workflowJobPromptPrefix(run.jobId);
  const commandId = (step: string) => CommandId.make(`${own}handover:${step}`);
  const threadId = run.progress.threadId;
  const removals = queue.entries.flatMap((entry) =>
    entry.kind !== "move" &&
    entry.state === "pending" &&
    entry.messageId.startsWith("workflow:") &&
    !entry.messageId.startsWith(own)
      ? [
          {
            type: "thread.prompt.remove" as const,
            commandId: commandId(`remove:${entry.messageId}:${entry.revision}`),
            threadId,
            messageId: entry.messageId,
            expectedRevision: entry.revision,
            createdAt,
          },
        ]
      : [],
  );
  const preparation = queue.preparation;
  if (
    preparation?.state === "failed" &&
    preparation.settled &&
    !preparation.attemptId.startsWith(own)
  )
    return [
      ...removals,
      {
        type: "thread.preparation.retry",
        commandId: commandId(`setup:${preparation.revision}`),
        threadId,
        expectedRevision: preparation.revision,
        expectedControlRevision: queue.revision,
        createdAt,
      },
    ];
  if (queue.enabled || (preparation !== undefined && preparation.state !== "ready"))
    return removals;
  return [
    ...removals,
    {
      type: "thread.queue.resume",
      commandId: commandId(`resume:${queue.revision}`),
      threadId,
      expectedRevision: queue.revision,
      createdAt,
    },
  ];
};

export const workflowBaselineRef = (
  run: Pick<WorkflowRun, "jobId" | "runtime" | "previousCardJobId" | "progress">,
) =>
  isLaterCardJob(run)
    ? CheckpointRef.make(
        `refs/t3/workflow-baselines/${Encoding.encodeBase64Url(run.progress.threadId)}/${Encoding.encodeBase64Url(run.jobId)}`,
      )
    : checkpointRefForThreadTurn(run.progress.threadId, 0);

export const cardJobConversationStarted = (
  run: Pick<WorkflowRun, "jobId" | "sequence">,
  thread:
    | {
        readonly messages: ReadonlyArray<{ readonly id: string; readonly role: string }>;
        readonly promptQueue?:
          | {
              readonly admissions: ReadonlyArray<{ readonly messageId: string }>;
              readonly pauseReason?: { readonly code: string } | null | undefined;
            }
          | null
          | undefined;
      }
    | undefined,
) => {
  const prefix = workflowJobPromptPrefix(run.jobId);
  return (
    !thread ||
    thread.messages.some((message) => message.role === "user" && message.id.startsWith(prefix)) ||
    thread.promptQueue?.admissions.some((entry) => entry.messageId.startsWith(prefix)) === true ||
    thread.promptQueue?.pauseReason?.code === "delivery-unknown" ||
    run.sequence?.completed.some((step) => step.checkpoint !== null) === true
  );
};

export const cardThreadTurnRunning = (thread: {
  readonly latestTurn: { readonly state: string } | null;
  readonly session: { readonly activeTurnId: string | null } | null;
  readonly promptQueue?:
    | { readonly handoff: object | null; readonly awaitingTurnId: string | null }
    | undefined;
}) =>
  thread.latestTurn?.state === "running" ||
  (thread.session?.activeTurnId ?? null) !== null ||
  (thread.promptQueue?.handoff ?? null) !== null ||
  (thread.promptQueue?.awaitingTurnId ?? null) !== null;

export const installedWorkflowAcceptsBinding = (
  installed: { readonly jobId: string; readonly cardId?: string | undefined },
  binding: WorkflowVmDispatchBinding,
) =>
  installed.cardId === undefined
    ? binding.cardId === undefined && installed.jobId === binding.jobId
    : binding.cardId === installed.cardId && binding.threadId === cardThreadId(installed.cardId);

export const restoredWorkflowAcceptsBinding = (
  restored: WorkflowVmDispatchBinding,
  binding: WorkflowVmDispatchBinding,
) =>
  restored.cardId === undefined
    ? sameBinding(restored, binding)
    : binding.cardId === restored.cardId &&
      binding.threadId === cardThreadId(restored.cardId) &&
      sameBinding({ ...restored, jobId: binding.jobId }, binding);

export const workflowProofSubject = (
  jobId: string,
  binding: WorkflowVmDispatchBinding | undefined,
) => (binding?.cardId === undefined ? `workflow:${jobId}` : binding.threadId);

type CardJobRun = Pick<WorkflowRun, "jobId" | "runtime"> & {
  readonly progress: { readonly threadId: string };
};

export const isEarlierCardJob = (current: CardJobRun, earlier: CardJobRun) => {
  const cardId = workflowRunCardId(current);
  return (
    cardId !== undefined &&
    earlier.jobId !== current.jobId &&
    workflowRunCardId(earlier) === cardId &&
    earlier.progress.threadId === current.progress.threadId
  );
};

export const cardJobAdmission = Effect.fnUntraced(function* (
  store: { readonly getLatestByThread: (threadId: string) => Effect.Effect<WorkflowRun | null> },
  binding: WorkflowVmDispatchBinding,
  jobId: string,
  origin: WorkflowOrigin,
) {
  const cardId = binding.cardId;
  if (cardId === undefined) return { refusal: null, previousCardJobId: undefined };
  if (
    origin.kind !== "board" ||
    origin.cardId !== cardId ||
    binding.threadId !== cardThreadId(cardId)
  )
    return {
      refusal: {
        outcome: "unavailable" as const,
        detail: "This VM belongs to another board card.",
      },
      previousCardJobId: undefined,
    };
  const latest = yield* store.getLatestByThread(binding.threadId);
  if (latest && latest.jobId !== jobId && !ownershipReleased(latest))
    return {
      refusal: { outcome: "busy" as const, detail: "Another job on this card is still active." },
      previousCardJobId: undefined,
    };
  const current = { jobId, runtime: { kind: "vm" as const, ...binding }, progress: binding };
  return {
    refusal: null,
    previousCardJobId: latest && isEarlierCardJob(current, latest) ? latest.jobId : undefined,
  };
});

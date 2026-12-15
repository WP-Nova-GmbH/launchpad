import type {
  OrchestrationCommand,
  OrchestrationEvent,
  OrchestrationThread,
  ThreadMoveDestination,
  ThreadPromptQueueChangedPayload,
  ThreadPromptQueue,
  ThreadPromptPauseReason,
} from "@t3tools/contracts";
import {
  admittedMessageContext,
  EventId,
  isImportedAgentSessionMessageId,
} from "@t3tools/contracts";
import {
  emptyThreadPromptQueue,
  promptNeedsLocalSkillFiles,
  queuedSkillMoveError,
} from "@t3tools/shared/threadPromptQueue";
import * as Effect from "effect/Effect";
import { OrchestrationCommandInvariantError } from "./Errors.ts";

type QueueCommand = Extract<
  Exclude<OrchestrationCommand, { type: "thread.move.withdraw" }>,
  {
    type:
      | `thread.prompt.${string}`
      | `thread.queue.${string}`
      | `thread.preparation.${string}`
      | `thread.move.${string}`;
  }
>;
type PlannedEvent = OrchestrationEvent extends infer T
  ? T extends OrchestrationEvent
    ? Omit<T, "sequence">
    : never
  : never;

const branchStartOnConversation = (
  thread: OrchestrationThread,
  destination: ThreadMoveDestination,
) =>
  destination.kind === "vm" &&
  destination.startFrom !== undefined &&
  (thread.latestTurn !== null || thread.messages.length > 0);
const branchStartError = "Only a new thread can start from a branch.";

/** Scheduling and dispatch must see the same settled, empty, capacity-paused queue. */
export function capacityRetryTurnId(queue: ThreadPromptQueue) {
  const failure = queue.finalization;
  if (
    queue.enabled ||
    queue.handoff ||
    queue.awaitingTurnId ||
    queue.entries.length ||
    queue.admissions.length ||
    (queue.preparation && (!queue.preparation.settled || queue.preparation.state !== "ready")) ||
    (queue.pauseReason?.code !== "usage-limit" && queue.pauseReason?.code !== "failed") ||
    failure?.outcome !== "failed" ||
    failure.failureReason !== "model-capacity" ||
    failure.checkpoint !== "ready" ||
    queue.finalizedTurnId !== failure.turnId
  )
    return null;
  return failure.turnId;
}

const hasConversation = (thread: OrchestrationThread) =>
  thread.latestTurn !== null || thread.messages.length > 0;

/** Queue decisions run inside the engine's ordered transaction, never in a client scheduler. */
export const decidePromptQueueCommand = Effect.fn("decidePromptQueueCommand")(function* (
  thread: OrchestrationThread,
  command: QueueCommand,
  blocked: boolean,
): Effect.fn.Return<ReadonlyArray<PlannedEvent>, OrchestrationCommandInvariantError> {
  const queue = thread.promptQueue ?? emptyThreadPromptQueue();
  if (
    (command.type === "thread.move.enqueue" || command.type === "thread.move.claim") &&
    queue.entries.some((entry) => entry.kind !== "move" && entry.expectedVmPlacement !== undefined)
  )
    return yield* new OrchestrationCommandInvariantError({
      commandType: command.type,
      detail: "Send or remove the first private VM prompt before moving this thread.",
    });
  let eventIndex = 0;
  const base = () => ({
    eventId: EventId.make(`${command.commandId}:${command.type}:queue:${eventIndex++}`),
    aggregateKind: "thread" as const,
    aggregateId: thread.id,
    occurredAt: command.createdAt,
    commandId: command.commandId,
    causationEventId: null,
    correlationId: command.commandId,
    metadata: {},
  });
  const change = (
    payload: Omit<ThreadPromptQueueChangedPayload, "threadId" | "updatedAt">,
  ): PlannedEvent => ({
    ...base(),
    type: "thread.prompt-queue-changed",
    payload: { ...payload, threadId: thread.id, updatedAt: command.createdAt },
  });
  const fail = (detail: string) =>
    new OrchestrationCommandInvariantError({ commandType: command.type, detail });
  const pause = (reason: ThreadPromptPauseReason) => ({
    enabled: false,
    revision: queue.revision + 1,
    pauseReason: reason,
  });
  const candidate =
    "messageId" in command
      ? queue.entries.find((item) => item.messageId === command.messageId)
      : undefined;
  const entry = candidate?.kind === "move" ? undefined : candidate;
  const validEntry = () =>
    entry !== undefined &&
    entry.state === "pending" &&
    "expectedRevision" in command &&
    entry.revision === command.expectedRevision;
  const busy = thread.session?.status === "running" || thread.session?.status === "starting";
  const preparation = queue.preparation;
  const preparationMatches = () => {
    if (!("expectedPreparation" in command) || command.expectedPreparation === undefined)
      return true;
    const expected = command.expectedPreparation;
    return expected === null
      ? preparation === undefined
      : preparation?.attemptId === expected.attemptId && preparation.revision === expected.revision;
  };
  const initialQueueState = !thread.promptQueue
    ? {
        control:
          thread.session?.status === "error"
            ? pause({
                code: "failed",
                detail: thread.session.lastError ?? "The last turn failed. Resume to continue.",
              })
            : !busy && thread.latestTurn && command.type !== "thread.move.enqueue"
              ? pause({
                  code: "stopped",
                  detail:
                    "This conversation predates the shared queue. Review its previous turn, then Resume to begin queued work.",
                })
              : { enabled: true, revision: 0, pauseReason: null },
        awaitingTurnId: busy ? (thread.session?.activeTurnId ?? null) : null,
      }
    : {};
  switch (command.type) {
    case "thread.move.enqueue": {
      if (thread.archivedAt !== null)
        return yield* fail("Unarchive this thread before scheduling a move.");
      if (branchStartOnConversation(thread, command.destination))
        return yield* fail(branchStartError);
      if (
        isImportedAgentSessionMessageId(command.messageId) ||
        queue.entries.some((item) => item.messageId === command.messageId) ||
        thread.messages.some((item) => item.id === command.messageId)
      )
        return yield* fail("This queue identity is already in use.");
      // Preserve claimed work. A new move may bypass waiting prompts but cannot
      // replace an in-flight delivery, frozen handoff or blocked recovery.
      // Insertion preserves existing order/control revision so it cannot revoke a claimed delivery.
      const protectedPrefix = queue.entries.findLastIndex((item) => item.state !== "pending") + 1;
      if (
        command.position === "next" &&
        queue.entries.slice(protectedPrefix).some(promptNeedsLocalSkillFiles)
      )
        return yield* fail(queuedSkillMoveError);
      return [
        change({
          ...initialQueueState,
          ...(command.position === "next"
            ? {
                order: [
                  ...queue.entries.slice(0, protectedPrefix).map((item) => item.messageId),
                  command.messageId,
                  ...queue.entries.slice(protectedPrefix).map((item) => item.messageId),
                ],
              }
            : {}),
          entry: {
            kind: "move",
            messageId: command.messageId,
            destination: command.destination,
            ...(command.author ? { author: command.author } : {}),
            state: "pending",
            revision: 1,
            acceptedSequence: 0,
            createdAt: command.createdAt,
          },
        }),
      ];
    }
    case "thread.move.claim": {
      if (
        candidate?.kind !== "move" ||
        candidate.state !== "pending" ||
        candidate.revision !== command.expectedRevision ||
        queue.revision !== command.expectedControlRevision ||
        !queue.enabled ||
        queue.entries[0]?.messageId !== candidate.messageId ||
        thread.archivedAt !== null ||
        busy ||
        blocked ||
        queue.handoff ||
        queue.awaitingTurnId ||
        (preparation && (preparation.state !== "ready" || !preparation.settled))
      )
        return yield* fail(
          "The move is not ready to start. Wait for the preceding work to settle.",
        );
      if (queue.entries.some(promptNeedsLocalSkillFiles)) return yield* fail(queuedSkillMoveError);
      if (branchStartOnConversation(thread, candidate.destination))
        return yield* fail(branchStartError);
      const { detail: _pendingDetail, waitingForCheckout: _pendingWait, ...claimed } = candidate;
      return [
        change({
          entry: {
            ...claimed,
            state: "moving",
            operationId: command.commandId,
            revision: candidate.revision + 1,
          },
        }),
      ];
    }
    case "thread.move.progress":
    case "thread.move.finish": {
      if (command.type === "thread.move.progress" && command.operationId === undefined) {
        if (
          candidate?.kind !== "move" ||
          candidate.state !== "pending" ||
          candidate.operationId !== undefined ||
          queue.entries[0]?.messageId !== candidate.messageId ||
          candidate.revision !== command.expectedRevision
        )
          return yield* fail("The pending move notice belongs to an older head or revision.");
        const { waitingForCheckout: _previousWait, ...pending } = candidate;
        return [
          change({
            entry: {
              ...pending,
              ...(command.waitingForCheckout ? { waitingForCheckout: true } : {}),
              detail: command.detail,
              revision: candidate.revision + 1,
            },
          }),
        ];
      }
      if (
        candidate?.kind !== "move" ||
        candidate.state === "pending" ||
        command.operationId === undefined ||
        candidate.operationId !== command.operationId ||
        candidate.revision !== command.expectedRevision
      )
        return yield* fail("The move acknowledgement belongs to an older operation or revision.");
      if (command.type === "thread.move.finish") {
        if (command.outcome === "cancelled" && candidate.state !== "cancelling")
          return yield* fail("The move has not requested cancellation.");
        // A committed relay handoff wins over a concurrent cancellation request.
        // The worker checks that transaction before reporting completed here.
        return [change({ removedMessageId: candidate.messageId })];
      }
      const { waitingForCheckout: _previousWait, ...moving } = candidate;
      return [
        change({
          entry: {
            ...moving,
            ...(command.waitingForCheckout ? { waitingForCheckout: true } : {}),
            state:
              candidate.state === "cancelling"
                ? "cancelling"
                : command.blocked
                  ? "blocked"
                  : "moving",
            detail: command.detail,
            revision: candidate.revision + 1,
          },
        }),
      ];
    }
    case "thread.move.edit":
    case "thread.move.cancel": {
      if (candidate?.kind !== "move" || candidate.revision !== command.expectedRevision)
        return yield* fail("The move changed. Review its current state before trying again.");
      if (command.type === "thread.move.edit") {
        if (candidate.state !== "pending")
          return yield* fail("A move already in progress cannot be edited.");
        if (branchStartOnConversation(thread, command.destination))
          return yield* fail(branchStartError);
        return [
          change({
            entry: {
              ...candidate,
              destination: command.destination,
              revision: candidate.revision + 1,
              ...(command.author ? { editedBy: command.author } : {}),
            },
          }),
        ];
      }
      if (candidate.state === "pending") return [change({ removedMessageId: candidate.messageId })];
      if (candidate.state === "cancelling") return [];
      return [
        change({ entry: { ...candidate, state: "cancelling", revision: candidate.revision + 1 } }),
      ];
    }
    case "thread.queue.reorder": {
      const entriesById = new Map(queue.entries.map((item) => [item.messageId, item]));
      if (
        queue.revision !== command.expectedRevision ||
        queue.handoff ||
        queue.entries.some((item) => item.state !== "pending") ||
        command.order.length !== queue.entries.length ||
        new Set(command.order).size !== command.order.length ||
        command.order.some((id) => !entriesById.has(id))
      )
        return yield* fail(
          "Queue order changed or an entry has started. Review the queue before reordering.",
        );
      const ordered = command.order.map((id) => entriesById.get(id)!);
      const move = ordered.findIndex((item) => item.kind === "move");
      if (move >= 0 && ordered.slice(move + 1).some(promptNeedsLocalSkillFiles))
        return yield* fail(queuedSkillMoveError);
      return [
        change({
          order: command.order,
          control: {
            enabled: queue.enabled,
            pauseReason: queue.pauseReason,
            revision: queue.revision + 1,
          },
        }),
      ];
    }

    case "thread.preparation.update": {
      if ((preparation?.revision ?? null) !== command.expectedRevision)
        return yield* fail("Preparation changed before this attempt completed.");
      const next = command.preparation;
      if (
        preparation &&
        (next.attemptId !== preparation.attemptId ||
          next.revision !== preparation.revision + 1 ||
          (preparation.state === "failed" && next.state !== "failed"))
      )
        return yield* fail("Preparation attempt is no longer current.");
      const events: PlannedEvent[] = [];
      if ((next.state === "running" || next.state === "ready") && next.target)
        events.push({
          ...base(),
          type: "thread.meta-updated",
          payload: {
            threadId: thread.id,
            branch: next.target.branch,
            worktreePath: next.target.worktreePath,
            updatedAt: command.createdAt,
          },
        });
      events.push(
        change({
          preparation: next,
          ...(next.state === "failed" && queue.enabled
            ? {
                control: pause({
                  code: "failed",
                  detail: next.failure?.detail ?? "Preparation failed.",
                }),
              }
            : {}),
        }),
      );
      return events;
    }
    case "thread.preparation.retry": {
      if (
        !preparation ||
        preparation.revision !== command.expectedRevision ||
        queue.revision !== command.expectedControlRevision ||
        !preparation.settled ||
        preparation.state !== "failed" ||
        queue.handoff ||
        queue.awaitingTurnId ||
        busy ||
        queue.pauseReason?.code === "delivery-unknown" ||
        hasConversation(thread)
      )
        return yield* fail(
          "Preparation recovery conflict. Stop and wait for setup to settle first.",
        );
      if (!preparation.recipe && command.target !== "project")
        return yield* fail("The original setup recipe is unavailable. Review the workspace first.");
      const { failure: _failure, ...previous } = preparation;
      return [
        change({
          preparation: {
            ...previous,
            attemptId: command.commandId,
            revision: preparation.revision + 1,
            state: "pending",
            settled: true,
            ...(command.target === "project"
              ? {
                  recipe: preparation.recipe
                    ? { projectCwd: preparation.recipe.projectCwd, runSetupScript: false }
                    : null,
                  target: { branch: null, worktreePath: null },
                  script: null,
                }
              : {}),
          },
          control: { enabled: true, revision: queue.revision + 1, pauseReason: null },
        }),
      ];
    }

    case "thread.prompt.enqueue": {
      const retry = command.resumeAfterModelCapacity;
      if (
        retry &&
        (queue.revision !== retry.queueRevision ||
          capacityRetryTurnId(queue) !== retry.turnId ||
          busy ||
          blocked)
      )
        return yield* fail(
          "The queue changed after Codex reported model capacity. Review this run before continuing.",
        );
      if (isImportedAgentSessionMessageId(command.message.messageId))
        return yield* fail("This message id is reserved for imported history.");
      if (thread.archivedAt !== null)
        return yield* fail("Unarchive this thread before adding a prompt.");
      if (command.expectedVmPlacement && queue.entries.some((item) => item.kind === "move"))
        return yield* fail("The private VM is moving. Its first prompt was not sent.");
      if (
        command.message.organizationSkillPaths?.length &&
        queue.entries.some((item) => item.kind === "move")
      )
        return yield* fail(queuedSkillMoveError);
      if (!command.message.text.trim() && command.message.attachments.length === 0)
        return yield* fail("A prompt needs text or an attachment.");
      if (
        queue.entries.some((item) => item.messageId === command.message.messageId) ||
        thread.messages.some((item) => item.id === command.message.messageId)
      )
        return yield* fail("This prompt was already accepted. Check its command receipt.");
      const resets: PlannedEvent[] = [];
      if (thread.settledOverride !== null)
        resets.push({
          ...base(),
          type: "thread.unsettled",
          payload: { threadId: thread.id, reason: "activity", updatedAt: command.createdAt },
        });
      if (thread.snoozedUntil !== null)
        resets.push({
          ...base(),
          type: "thread.unsnoozed",
          payload: { threadId: thread.id, reason: "activity", updatedAt: command.createdAt },
        });
      return [
        ...resets,
        change({
          ...initialQueueState,
          ...(retry
            ? { control: { enabled: true, revision: queue.revision + 1, pauseReason: null } }
            : {}),
          entry: {
            kind: "prompt",
            ...command.message,
            ...(command.expectedVmPlacement
              ? { expectedVmPlacement: command.expectedVmPlacement }
              : {}),
            ...(command.message.organizationSkillPaths?.length
              ? { organizationSkillCommandId: command.commandId }
              : {}),
            modelSelection: command.modelSelection ?? thread.modelSelection,
            ...(command.titleSeed ? { titleSeed: command.titleSeed } : {}),
            ...(command.sourceProposedPlan
              ? { sourceProposedPlan: command.sourceProposedPlan }
              : {}),
            ...(command.author ? { author: command.author } : {}),
            ...(command.workflowOrigin ? { workflowOrigin: command.workflowOrigin } : {}),
            runtimeMode: command.runtimeMode,
            interactionMode: command.interactionMode,
            revision: 1,
            acceptedSequence: 0,
            createdAt: command.createdAt,
            state: "pending",
          },
        }),
      ];
    }
    case "thread.prompt.edit":
      if (!validEntry() || !entry)
        return yield* fail(
          "Prompt conflict: this entry changed or began delivery. Review it before saving.",
        );
      if (command.expectedRuntimeMode && command.expectedRuntimeMode !== entry.runtimeMode)
        return yield* fail(
          "Prompt conflict: this entry's runtime mode changed. Review it before saving.",
        );
      if (
        command.message.organizationSkillPaths?.length &&
        queue.entries.slice(0, queue.entries.indexOf(entry)).some((item) => item.kind === "move")
      )
        return yield* fail(queuedSkillMoveError);
      if (!command.message.text.trim() && command.message.attachments.length === 0)
        return yield* fail("A prompt needs text or an attachment.");
      return [
        change({
          entry: {
            ...entry,
            ...command.message,
            // Editing replaces authorization, including an edit by a signed-out
            // participant. Never retain the previous revision's grant.
            issueTrackerAuthorizationId: command.message.issueTrackerAuthorizationId,
            organizationSkillPaths: command.message.organizationSkillPaths,
            organizationSkillCommandId: command.message.organizationSkillPaths?.length
              ? command.commandId
              : undefined,
            revision: entry.revision + 1,
            ...(command.author ? { editedBy: command.author } : {}),
          },
        }),
      ];
    case "thread.prompt.remove":
      if (!validEntry())
        return yield* fail("Prompt conflict: this entry changed or began delivery.");
      return [change({ removedMessageId: command.messageId })];
    case "thread.prompt.reject":
      if (
        thread.archivedAt !== null ||
        busy ||
        blocked ||
        !validEntry() ||
        queue.handoff ||
        queue.awaitingTurnId ||
        !queue.enabled ||
        queue.entries[0]?.messageId !== command.messageId ||
        queue.revision !== command.expectedControlRevision ||
        !preparationMatches() ||
        (preparation && preparation.state !== "ready")
      )
        return [];
      return [
        change({
          control: pause({
            code: "failed",
            detail: command.detail,
            messageId: command.messageId,
          }),
        }),
      ];
    case "thread.prompt.claim":
    case "thread.prompt.steer": {
      if ((preparation && preparation.state !== "ready") || !preparationMatches())
        return yield* fail("Required preparation has not succeeded.");
      if (!validEntry() || !entry || queue.handoff)
        return yield* fail("Prompt conflict: another delivery or edit already won.");
      const steering = command.type === "thread.prompt.steer";
      if (steering) {
        if (entry.expectedVmPlacement)
          return yield* fail("This private VM prompt must start its own turn.");
        const index = queue.entries.findIndex((item) => item.messageId === entry.messageId);
        if (queue.entries.slice(0, index).some((item) => item.kind === "move"))
          return yield* fail("This prompt is after a move. Steering cannot cross that move.");
        if (
          thread.session?.status !== "running" ||
          thread.session.activeTurnId !== command.expectedTurnId ||
          blocked
        )
          return yield* fail("Steer conflict: the target turn is no longer accepting input.");
        if (
          entry.runtimeMode !== thread.runtimeMode ||
          entry.interactionMode !== thread.interactionMode ||
          (entry.modelSelection &&
            entry.modelSelection.instanceId !==
              (thread.session.providerInstanceId ?? thread.modelSelection.instanceId))
        )
          return yield* fail(
            "Steer cannot replace the running provider session. Leave this prompt queued for a new turn.",
          );
      } else if (
        !queue.enabled ||
        queue.revision !== command.expectedControlRevision ||
        queue.entries[0]?.messageId !== entry.messageId ||
        busy ||
        blocked ||
        queue.awaitingTurnId !== null
      ) {
        return yield* fail("Queue delivery is no longer eligible.");
      }
      return [
        change({
          entry: { ...entry, state: "delivering" },
          handoff: {
            attemptId: command.commandId,
            messageId: entry.messageId,
            revision: entry.revision,
            controlRevision: queue.revision,
            mode: steering ? "steer" : "next-turn",
            ...(steering
              ? {
                  expectedTurnId: command.expectedTurnId,
                  ...(command.author ? { steeredBy: command.author } : {}),
                }
              : {}),
          },
        }),
      ];
    }
    case "thread.prompt.admit": {
      const handoff = queue.handoff;
      if (!handoff || handoff.attemptId !== command.attemptId)
        return yield* fail("The provider admission no longer matches a pending delivery.");
      const prompt = queue.entries.find((item) => item.messageId === handoff.messageId);
      if (!prompt || prompt.kind === "move")
        return yield* fail("The pending prompt delivery was removed.");
      // A selected turn can finish before its steer RPC acknowledges admission.
      // Its terminal checkpoint already owns the boundary; do not await it twice.
      const alreadyFinalized = handoff.mode === "steer" && queue.finalizedTurnId === command.turnId;
      const context = admittedMessageContext(prompt.context, prompt.organizationSkillPaths);
      const admittedEvents: PlannedEvent[] = [
        {
          ...base(),
          type: "thread.message-sent",
          payload: {
            threadId: thread.id,
            messageId: prompt.messageId,
            role: "user",
            text: prompt.text,
            attachments: prompt.attachments,
            ...(context ? { context } : {}),
            ...(prompt.author ? { author: prompt.author } : {}),
            ...(prompt.workflowOrigin ? { workflowOrigin: prompt.workflowOrigin } : {}),
            ...(prompt.editedBy ? { editedBy: prompt.editedBy } : {}),
            ...(handoff.steeredBy ? { steeredBy: handoff.steeredBy } : {}),
            turnId: command.evidence === "local-command" ? null : command.turnId,
            streaming: false,
            createdAt: prompt.createdAt,
            updatedAt: command.createdAt,
          },
        },
      ];
      if (handoff.mode === "next-turn" && command.evidence !== "local-command")
        admittedEvents.push({
          ...base(),
          metadata: { queueAdmission: true },
          type: "thread.turn-start-requested",
          payload: {
            threadId: thread.id,
            messageId: prompt.messageId,
            ...(prompt.modelSelection ? { modelSelection: prompt.modelSelection } : {}),
            runtimeMode: prompt.runtimeMode,
            interactionMode: prompt.interactionMode,
            ...(prompt.titleSeed ? { titleSeed: prompt.titleSeed } : {}),
            ...(prompt.sourceProposedPlan ? { sourceProposedPlan: prompt.sourceProposedPlan } : {}),
            createdAt: command.createdAt,
          },
        });
      admittedEvents.push(
        change({
          removedMessageId: prompt.messageId,
          handoff: null,
          awaitingTurnId: alreadyFinalized ? null : command.turnId,
          ...(!alreadyFinalized
            ? {
                admission: {
                  attemptId: command.attemptId,
                  messageId: prompt.messageId,
                  turnId: command.turnId,
                  evidence: command.evidence,
                  prompt,
                  handoff,
                },
              }
            : {}),
        }),
      );
      return admittedEvents;
    }
    case "thread.prompt.release": {
      if (queue.handoff?.attemptId !== command.attemptId) return [];
      const prompt = queue.entries.find((item) => item.messageId === queue.handoff?.messageId);
      return [
        change({
          handoff: null,
          ...(command.pause
            ? {
                control: pause({
                  code: "failed",
                  detail: command.detail,
                  ...(prompt ? { messageId: prompt.messageId } : {}),
                }),
              }
            : {}),
          ...(prompt ? { entry: { ...prompt, state: "pending" } } : {}),
        }),
      ];
    }
    case "thread.prompt.unknown": {
      const handoff = queue.handoff?.attemptId === command.attemptId ? queue.handoff : null;
      const admission = queue.admissions.find((item) => item.attemptId === command.attemptId);
      if (!handoff && !admission) return [];
      const prompt = handoff
        ? queue.entries.find((item) => item.messageId === handoff.messageId)
        : admission?.prompt;
      if (prompt?.kind === "move") return yield* fail("A move cannot be a prompt delivery.");
      const resumable =
        ((handoff ?? admission?.handoff)?.mode === "next-turn" && queue.enabled) ||
        queue.pauseReason?.resumeOnConfirmedAttemptId === command.attemptId;
      return [
        change({
          control: pause({
            code: "delivery-unknown",
            detail: command.detail,
            ...(resumable ? { resumeOnConfirmedAttemptId: command.attemptId } : {}),
          }),
          // The provider may already have seen these files. Preserve them for
          // follow-up reads even if the user later retries, edits, or removes the entry.
          ...(prompt
            ? { entry: { ...prompt, organizationSkillCommandId: undefined, state: "unknown" } }
            : {}),
          // A late uncertain admission was removed from the queue already. Put
          // recovery before every remaining entry, especially a queued move.
          ...(prompt && !queue.entries.some((entry) => entry.messageId === prompt.messageId)
            ? { order: [prompt.messageId, ...queue.entries.map((entry) => entry.messageId)] }
            : {}),
          ...(!handoff && admission?.handoff ? { handoff: admission.handoff } : {}),
        }),
      ];
    }
    case "thread.queue.pause":
      return [
        change({
          stopCommandId: command.commandId,
          ...(preparation &&
          (preparation.state === "pending" ||
            preparation.state === "running" ||
            (preparation.state === "ready" && !preparation.settled && !hasConversation(thread)))
            ? {
                preparation: {
                  ...preparation,
                  revision: preparation.revision + 1,
                  state: "failed",
                  failure: {
                    reason: "cancelled",
                    detail: "Setup was stopped. Retry setup and resume when ready.",
                  },
                },
              }
            : {}),
          control: pause(
            queue.pauseReason?.code === "delivery-unknown"
              ? { code: "delivery-unknown", detail: queue.pauseReason.detail }
              : { code: "stopped", detail: "Stopped by a teammate. Resume the queue to continue." },
          ),
        }),
        {
          ...base(),
          type: "thread.turn-interrupt-requested",
          payload: {
            threadId: thread.id,
            ...(thread.session?.activeTurnId ? { turnId: thread.session.activeTurnId } : {}),
            createdAt: command.createdAt,
          },
        },
      ];
    case "thread.queue.resume":
      if (preparation && preparation.state !== "ready")
        return yield* fail("Required preparation is incomplete. Use Retry setup and resume.");
      if (queue.revision !== command.expectedRevision)
        return yield* fail("Queue conflict: its pause state changed. Review it before resuming.");
      if (
        queue.handoff ||
        busy ||
        queue.awaitingTurnId !== null ||
        queue.pauseReason?.code === "delivery-unknown"
      )
        return yield* fail(
          "Delivery or interruption is still unresolved. Resolve it before resuming.",
        );
      return [
        change({
          control: { enabled: true, revision: queue.revision + 1, pauseReason: null },
          awaitingTurnId: null,
          ...(queue.awaitingTurnId
            ? { finalizedTurnId: queue.awaitingTurnId, finalization: null }
            : {}),
        }),
      ];
    case "thread.queue.resolve": {
      if (
        queue.revision !== command.expectedRevision ||
        queue.pauseReason?.code !== "delivery-unknown" ||
        busy
      )
        return yield* fail(
          "Queue recovery conflict: stop the provider and review the current state first.",
        );
      const uncertain = queue.entries.filter(
        (item) => item.state === "unknown" || item.messageId === queue.handoff?.messageId,
      );
      const resolved: PlannedEvent[] = uncertain.map((prompt) =>
        change(
          command.resolution === "retry"
            ? { entry: { ...prompt, state: "pending" } }
            : { removedMessageId: prompt.messageId },
        ),
      );
      resolved.push(
        change({
          handoff: null,
          awaitingTurnId: null,
          ...(queue.awaitingTurnId
            ? { finalizedTurnId: queue.awaitingTurnId, finalization: null }
            : {}),
          control: pause({
            code: "stopped",
            detail: "Delivery uncertainty acknowledged. Resume to continue.",
          }),
        }),
      );
      return resolved;
    }
    case "thread.queue.finalize": {
      if (
        !thread.promptQueue ||
        queue.finalizedTurnId === command.turnId ||
        queue.awaitingTurnId !== command.turnId
      )
        return [];
      const failure = command.outcome !== "completed" || command.checkpoint === "error";
      const confirmed = queue.admissions.filter((admission) => admission.turnId === command.turnId);
      const confirmedIds = new Set(confirmed.map((admission) => admission.messageId));
      const uncertain = queue.entries.filter(
        (entry) => entry.state === "unknown" && confirmedIds.has(entry.messageId),
      );
      const confirmedHandoff =
        queue.handoff !== null &&
        confirmed.some((admission) => admission.attemptId === queue.handoff?.attemptId);
      const resolvedUnknown =
        queue.pauseReason?.code === "delivery-unknown" &&
        (uncertain.length > 0 || confirmedHandoff) &&
        !queue.entries.some(
          (entry) => entry.state === "unknown" && !confirmedIds.has(entry.messageId),
        );
      const resumeWorkflow =
        command.checkpoint === "ready" &&
        command.resumeWorkflowAttemptId !== undefined &&
        queue.pauseReason?.resumeOnConfirmedAttemptId === command.resumeWorkflowAttemptId &&
        confirmed.some((admission) => admission.attemptId === command.resumeWorkflowAttemptId);
      return [
        ...uncertain.map((entry) => change({ removedMessageId: entry.messageId })),
        change({
          ...(confirmedHandoff ? { handoff: null } : {}),
          ...(resolvedUnknown && !failure
            ? {
                control: resumeWorkflow
                  ? { enabled: true, revision: queue.revision + 1, pauseReason: null }
                  : pause({
                      code: "stopped",
                      detail: "Turn delivery confirmed. Resume the queue to continue.",
                    }),
              }
            : {}),
          awaitingTurnId: null,
          finalizedTurnId: command.turnId,
          finalization: {
            turnId: command.turnId,
            outcome: command.outcome,
            checkpoint: command.checkpoint,
            ...(command.outcome === "failed" && command.failureReason
              ? { failureReason: command.failureReason }
              : {}),
          },
          ...(failure && (queue.enabled || resolvedUnknown)
            ? {
                control: pause({
                  code:
                    command.checkpoint === "error"
                      ? "checkpoint-error"
                      : /usage.?limit|rate.?limit|quota|capacity/i.test(command.detail ?? "")
                        ? "usage-limit"
                        : "failed",
                  detail:
                    command.detail ??
                    (command.outcome === "interrupted"
                      ? "The turn was interrupted. Resume to continue."
                      : "The turn failed. Resume after addressing the problem."),
                }),
              }
            : {}),
        }),
      ];
    }
  }
});

import {
  CommandId,
  type ThreadId,
  type ThreadMoveQueueEntry,
  type ThreadPromptQueue,
} from "@t3tools/contracts";
import type { RelayThreadActiveMove, RelayThreadCommandReceipt } from "@t3tools/contracts/relay";
import * as DateTime from "effect/DateTime";
import type { CancelThreadMoveInput } from "../operations/commands.ts";
import { squashAtomCommandFailure, type AtomCommandResult } from "../state/runtime.ts";
import type {
  ActiveThreadMoveRequest,
  RetryActiveThreadMoveRequest,
} from "./portableThreadLibrary.ts";
import { createThreadMoveCancellation } from "./threadMoveCancellation.ts";

type Command<Input, Output> = (input: Input) => Promise<AtomCommandResult<Output, unknown>>;

type CancellationFeedback = {
  phase: "sending" | "requested" | "confirmed" | "unknown";
  checking?: boolean;
  error?: string;
};
type RetryFeedback = { attempt: number; phase: "sending" | "accepted" | "failed"; error?: string };

/** One instance per session and move generation. Late replies belong to the original view. */
export function createActiveMoveActions(
  request: ActiveThreadMoveRequest | null,
  changed: () => void,
) {
  let mounted = false;
  let feedback: CancellationFeedback | undefined;
  let retryFeedback: RetryFeedback | undefined;
  const report = (next: CancellationFeedback) => {
    feedback = next;
    changed();
  };
  const reportRetry = (next: RetryFeedback) => {
    retryFeedback = next;
    changed();
  };
  return {
    mount() {
      mounted = true;
      return () => {
        mounted = false;
      };
    },
    actions(
      move: RelayThreadActiveMove,
      cancelMove: Command<ActiveThreadMoveRequest, RelayThreadActiveMove>,
      checkMove: Command<ActiveThreadMoveRequest, RelayThreadActiveMove>,
      retryMove: Command<RetryActiveThreadMoveRequest, RelayThreadActiveMove>,
    ) {
      const failedAttempt = move.retryRequiredAttempt;
      const displayedRetry = retryFeedback?.attempt === failedAttempt ? retryFeedback : undefined;
      const displayedPhase = feedback?.phase;
      const confirmedCancelled = displayedPhase === "confirmed";
      const retryLegacy =
        !confirmedCancelled && move.cancellationBlocker === "legacy_cancel_rejected";
      const cancelling = move.phase === "aborting" || move.phase === "reopening";
      const canCancel =
        move.phase === "preparing" ||
        move.phase === "frozen" ||
        move.phase === "ready" ||
        retryLegacy;
      const acknowledgedPhase = confirmedCancelled ? "confirmed" : "requested";
      const shouldCheck =
        !retryLegacy && (cancelling || confirmedCancelled || displayedPhase === "requested");
      const submit = async () => {
        if (!request || !mounted || feedback?.checking || feedback?.phase === "sending") return;
        report(shouldCheck ? { phase: acknowledgedPhase, checking: true } : { phase: "sending" });
        const reportFailure = (cause: unknown) =>
          report({
            phase: shouldCheck ? acknowledgedPhase : "unknown",
            error: cause instanceof Error ? cause.message : "Could not confirm cancellation.",
          });
        const acknowledge = (reply: RelayThreadActiveMove) =>
          report({ phase: reply.phase === "aborted" ? "confirmed" : acknowledgedPhase });
        try {
          const result = await (shouldCheck ? checkMove : cancelMove)(request);
          if (!mounted) return;
          if (result._tag === "Success") {
            acknowledge(result.value);
            return;
          }
          const failure = squashAtomCommandFailure(result);
          if (shouldCheck) {
            reportFailure(failure);
            return;
          }
          const checked = await checkMove(request);
          if (!mounted) return;
          if (
            checked._tag === "Success" &&
            ["aborting", "reopening", "aborted"].includes(checked.value.phase)
          )
            acknowledge(checked.value);
          else reportFailure(failure);
        } catch (error) {
          if (mounted) reportFailure(error);
        }
      };
      const retryAvailable =
        !!request && failedAttempt !== undefined && canCancel && !retryLegacy && !displayedPhase;
      const retry = async () => {
        if (
          !request ||
          !retryAvailable ||
          !mounted ||
          (retryFeedback?.attempt === failedAttempt && retryFeedback.phase !== "failed")
        )
          return;
        const ticket = { attempt: failedAttempt, phase: "sending" } as const;
        reportRetry(ticket);
        const isCurrent = () => mounted && retryFeedback === ticket;
        try {
          const result = await retryMove({ ...request, failedAttempt });
          if (!isCurrent()) return;
          if (result._tag === "Failure") throw squashAtomCommandFailure(result);
          reportRetry({ attempt: failedAttempt, phase: "accepted" });
        } catch (error) {
          if (isCurrent())
            reportRetry({
              attempt: failedAttempt,
              phase: "failed",
              error: error instanceof Error ? error.message : "Could not confirm the retry.",
            });
        }
      };
      const pending = feedback?.checking || displayedPhase === "sending";
      return {
        retryAction: retryAvailable
          ? {
              label:
                displayedRetry?.phase === "accepted"
                  ? "Retry requested"
                  : displayedRetry?.phase === "sending"
                    ? "Requesting retry…"
                    : "Retry move",
              pending: displayedRetry?.phase === "sending" || displayedRetry?.phase === "accepted",
              onPress: () => void retry(),
            }
          : undefined,
        retryError: retryAvailable ? displayedRetry?.error : undefined,
        action:
          request && (canCancel || cancelling)
            ? {
                label: shouldCheck
                  ? pending
                    ? "Checking…"
                    : "Check status"
                  : pending
                    ? "Cancelling…"
                    : retryLegacy || displayedPhase === "unknown"
                      ? "Retry cancellation"
                      : "Cancel move",
                pending,
                onPress: () => void submit(),
              }
            : undefined,
        confirmedCancelled,
        phase: (canCancel || cancelling) && !confirmedCancelled ? displayedPhase : undefined,
        error: canCancel || cancelling ? feedback?.error : undefined,
      };
    },
  };
}

type SavedMoveCommand = CancelThreadMoveInput & {
  type: "thread.move.cancel";
  commandId: CommandId;
  createdAt: string;
};

/** A saved cancellation follows the logical thread even when its VM or generation changes. */
export function createSavedMoveActions(randomUUID: () => string, changed: () => void) {
  const cancellation = createThreadMoveCancellation();
  let activeScope: string | null = null;
  let error: { scope: string; detail: string } | null = null;
  return function forThread(
    threadId: ThreadId,
    accountId: string | undefined,
    relayUrl: string | null,
  ) {
    const scope = JSON.stringify([accountId, relayUrl, threadId]);
    const current = () => activeScope === scope;
    const reportError = (detail: string | null) => {
      if ((error?.scope === scope ? error.detail : null) !== detail) {
        error = detail === null ? null : { scope, detail };
        changed();
      }
    };
    const observe = (queue: ThreadPromptQueue) => {
      if (!current()) return;
      const outcome = cancellation.observe(scope, queue.entries, []);
      if (outcome.rejection) reportError(outcome.rejection);
      if (outcome.changed) changed();
    };
    const refresh = async (
      signal: AbortSignal,
      receipt: Command<{ threadId: ThreadId; commandId: string }, RelayThreadCommandReceipt | null>,
    ) => {
      const isCurrent = () => current() && !signal.aborted;
      if (!isCurrent()) return;
      const pending = cancellation.pending(scope);
      if (!pending.length) return;
      reportError(null);
      await Promise.all(
        pending.map(async (command) => {
          if (!isCurrent()) return;
          try {
            const result = await receipt({ threadId, commandId: command.commandId });
            if (!isCurrent()) return;
            if (result._tag !== "Success") throw squashAtomCommandFailure(result);
            if (!result.value) return;
            if (result.value.commandId !== command.commandId)
              throw new Error("The relay acknowledged another cancellation request.");
            // Admission without a receipt says nothing about acceptance, including during an active send.
            if (!result.value.receipt) return;
            const outcome = cancellation.acknowledge(scope, command, result.value.receipt);
            if (outcome?.status === "rejected")
              reportError(outcome.detail ?? "Cancellation was rejected.");
          } catch (cause) {
            if (isCurrent())
              reportError(
                cause instanceof Error
                  ? cause.message
                  : "Could not check cancellation. The original request is retained.",
              );
          }
        }),
      );
      if (isCurrent()) changed();
    };
    const cancel = async (
      entry: ThreadMoveQueueEntry,
      onChange: () => Promise<void>,
      dispatch: Command<
        { accountId: string; command: SavedMoveCommand },
        RelayThreadCommandReceipt
      >,
    ) => {
      if (!accountId || !relayUrl || !current()) return;
      const command = cancellation.prepare(scope, entry, () => ({
        threadId,
        messageId: entry.messageId,
        expectedRevision: entry.revision,
        commandId: CommandId.make(randomUUID()),
        createdAt: DateTime.formatIso(DateTime.nowUnsafe()),
      }));
      if (!command) return;
      error = null;
      changed();
      let refreshFailure = "The cancellation request is saved. Refresh to check the queue.";
      try {
        const result = await dispatch({
          accountId,
          command: { ...command, type: "thread.move.cancel" },
        });
        if (!current()) return;
        if (result._tag !== "Success") throw squashAtomCommandFailure(result);
        const outcome = cancellation.acknowledge(
          scope,
          command,
          result.value.receipt ?? { status: "unknown" },
        );
        if (outcome?.status === "rejected")
          reportError(outcome.detail ?? "Cancellation was rejected.");
      } catch {
        if (!current()) return;
        cancellation.failed(scope, command);
        refreshFailure = "Could not confirm cancellation. Refresh or retry sends the same request.";
      }
      try {
        await onChange();
      } catch {
        if (current()) reportError(refreshFailure);
      } finally {
        if (current()) changed();
      }
    };
    return {
      mount() {
        activeScope = scope;
        return () => {
          activeScope = null;
        };
      },
      observe,
      refresh,
      cancel,
      get error() {
        return error?.scope === scope ? error.detail : null;
      },
      phase: (messageId: string) => cancellation.phase(scope, messageId),
    };
  };
}

import { randomUUID } from "../../lib/utils";
import {
  createActiveMoveActions,
  createSavedMoveActions,
} from "@t3tools/client-runtime/relay/threadMoveQueueActions";
import { useAtomCommand } from "../../state/use-atom-command";
import { useAtomValue } from "@effect/atom-react";
import { managedRelaySessionAtom } from "@t3tools/client-runtime/relay";
import {
  activeThreadMove,
  threadMoveQueuePresentation,
  threadMoveQueueRows,
} from "@t3tools/client-runtime/relay/threadMoveQueuePresentation";
import type {
  EnvironmentId,
  ThreadId,
  ThreadMoveQueueEntry,
  ThreadPromptQueue,
} from "@t3tools/contracts";
import type { RelayPortableThreadPlacement } from "@t3tools/contracts/relay";
import { ArrowRightIcon, CheckIcon, LaptopIcon, ServerIcon } from "lucide-react";
import { useCallback, useLayoutEffect, useMemo, useReducer, useState, type ReactNode } from "react";
import { useEnvironments } from "../../state/environments";
import { threadMoveRelayUrl, vmFileChoiceRequests } from "../../state/thread-move-submissions";
import { portableThreadLibrary, threadVmControls } from "../../state/threads";
import { Button } from "../ui/button";
import { useThreadVmUi, useThreadMovePlacement } from "./ThreadVmControls";
export { useThreadMovePlacement } from "./ThreadVmControls";

type ActiveMove = NonNullable<RelayPortableThreadPlacement["activeMove"]>;

function useActiveMoveActions(threadId: ThreadId, move: ActiveMove) {
  const session = useAtomValue(managedRelaySessionAtom);
  const relayUrl = threadMoveRelayUrl();
  const [, redraw] = useReducer((revision: number) => revision + 1, 0);
  const { operationId, sourceGeneration } = move;
  const controller = useMemo(
    () =>
      createActiveMoveActions(
        session && relayUrl
          ? { accountId: session.accountId, relayUrl, threadId, operationId, sourceGeneration }
          : null,
        redraw,
      ),
    [session, relayUrl, threadId, operationId, sourceGeneration],
  );
  useLayoutEffect(controller.mount, [controller]);
  const cancel = useAtomCommand(portableThreadLibrary.cancelActiveMove, { reportFailure: false });
  const check = useAtomCommand(portableThreadLibrary.checkMoveCancellation, {
    reportFailure: false,
  });
  const retry = useAtomCommand(portableThreadLibrary.retryActiveMove, { reportFailure: false });
  return controller.actions(move, cancel, check, retry);
}

type ThreadMoveQueueItemProps = {
  environmentId: EnvironmentId;
  threadId: ThreadId;
  entry?: ThreadMoveQueueEntry | undefined;
  placement?: RelayPortableThreadPlacement | null | undefined;
  cancellation?: "sending" | "requested" | "unknown" | undefined;
  queuePaused?: boolean | undefined;
  disabled?: boolean | undefined;
  activeCancellationDisabled?: boolean | undefined;
  setupCancellation?:
    | {
        label: string;
        pending: boolean;
        onPress: () => void;
      }
    | undefined;
  onCancel?: (() => void) | undefined;
  children?: ReactNode;
};

/** The same queue item is used in live chat and retained conversation history. */
export function ThreadMoveQueueItem(props: ThreadMoveQueueItemProps) {
  const { environmentId, threadId, entry, placement: knownPlacement } = props;
  const currentPlacement = useThreadMovePlacement(environmentId, threadId);
  const placement = currentPlacement ?? knownPlacement;
  const move = activeThreadMove(placement);
  const activeMove = move && (!entry || entry.operationId === move.operationId) ? move : null;
  return activeMove ? (
    <ActiveThreadMoveQueueItem {...props} placement={placement} move={activeMove} />
  ) : (
    <ThreadMoveQueueItemContent {...props} placement={placement} />
  );
}

function ActiveThreadMoveQueueItem({
  move,
  ...props
}: ThreadMoveQueueItemProps & { move: ActiveMove }) {
  const actions = useActiveMoveActions(props.threadId, move);
  return (
    <ThreadMoveQueueItemContent
      {...props}
      disabled={props.activeCancellationDisabled}
      onCancel={undefined}
      activeCancellationAction={actions.action}
      retryAction={actions.retryAction}
      retryError={actions.retryError}
      cancellation={actions.phase}
      cancellationError={actions.error}
      confirmedCancelled={actions.confirmedCancelled}
    />
  );
}

function ThreadMoveQueueItemContent({
  environmentId,
  threadId,
  entry,
  placement,
  cancellation,
  cancellationError,
  activeCancellationAction,
  retryAction,
  retryError,
  confirmedCancelled,
  queuePaused,
  disabled,
  onCancel,
  setupCancellation,
  children,
}: ThreadMoveQueueItemProps & {
  cancellationError?: string | undefined;
  activeCancellationAction?: ReturnType<typeof useActiveMoveActions>["action"];
  retryAction?: ReturnType<typeof useActiveMoveActions>["retryAction"];
  retryError?: string | undefined;
  confirmedCancelled?: boolean;
}) {
  const view = useAtomValue(threadVmControls.viewAtom(environmentId, threadId));
  const { environments } = useEnvironments();
  const ui = useThreadVmUi();
  const presentation = threadMoveQueuePresentation({
    entry,
    placement,
    cancellation,
    queuePaused,
    status: view?.data?.status,
    providerAuth: view?.providerAuth,
    providerAuthError: view?.providerAuthError,
    workerAuth: view?.workerAuth,
    error: view?.error,
  });
  if (!presentation) return null;
  const { tone, steps, step, completedSteps, waiting, outbound, cancelling, activeMove } =
    presentation;
  const label = confirmedCancelled ? "Move cancelled" : presentation.label;
  const detail = confirmedCancelled ? "The source has reopened." : presentation.detail;
  const machineLabel = (id: string | undefined) =>
    environments.find((item) => item.environmentId === id)?.label ?? "Your machine";
  const sourceEnvironment = environments.find(
    (item) => item.environmentId === (presentation.sourceEnvironmentId ?? environmentId),
  );
  const sourceIsVm =
    presentation.sourceIsVm ??
    sourceEnvironment?.serverConfig?.environment.threadVm?.threadId === threadId;
  const source =
    entry || activeMove
      ? sourceIsVm
        ? "Private VM"
        : (sourceEnvironment?.label ?? "Current location")
      : "Current location";
  const destinationId =
    activeMove?.destinationEnvironmentId ??
    (entry?.destination.kind === "environment" ? entry.destination.environmentId : undefined);
  const destination =
    entry || activeMove ? (outbound ? "Private VM" : machineLabel(destinationId)) : "New location";
  // A stale .env choice cannot be retried: cancel, then reopen the picker once the source is back.
  const chooseFilesAction =
    presentation.needsFileChoice && activeMove && activeCancellationAction
      ? {
          pending: activeCancellationAction.pending,
          onPress: () => {
            vmFileChoiceRequests.request(threadId, activeMove.operationId);
            activeCancellationAction.onPress();
          },
        }
      : undefined;
  const SourceIcon = sourceIsVm ? ServerIcon : LaptopIcon;
  const DestinationIcon = outbound ? ServerIcon : LaptopIcon;
  const cancelAction =
    setupCancellation ??
    activeCancellationAction ??
    (onCancel
      ? {
          label: cancelling
            ? "Cancelling…"
            : cancellation === "unknown"
              ? "Retry cancellation"
              : "Cancel move",
          pending: cancelling,
          onPress: onCancel,
        }
      : undefined);
  return (
    <div
      className="my-1 rounded-xl border border-border/70 bg-card/40 px-3 py-3 text-xs"
      aria-label="Thread move"
    >
      <div className="flex items-start justify-between gap-3">
        <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 font-medium">
          <SourceIcon aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
          <span className="break-words">{source}</span>
          <ArrowRightIcon aria-label="to" className="size-3.5 shrink-0 text-muted-foreground" />
          <DestinationIcon aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
          <span className="break-words">{destination}</span>
        </div>
        {cancelAction && (
          <Button
            size="xs"
            variant="ghost-muted"
            disabled={disabled || cancelAction.pending}
            onClick={cancelAction.onPress}
          >
            {cancelAction.label}
          </Button>
        )}
      </div>
      <div
        className="mt-3 flex flex-wrap items-center justify-between gap-2"
        role="status"
        aria-live="polite"
      >
        <div className="min-w-0 flex-1">
          <p
            className={
              !confirmedCancelled && tone === "danger"
                ? "font-medium text-destructive"
                : "font-medium"
            }
          >
            {label}
          </p>
          {detail && <p className="mt-1 break-words text-muted-foreground">{detail}</p>}
          {(cancellationError ?? retryError) && (
            <p role="alert" className="mt-1 text-destructive">
              {cancellationError ?? retryError}
            </p>
          )}
        </div>
        {chooseFilesAction ? (
          <Button
            size="xs"
            variant="secondary"
            disabled={disabled || chooseFilesAction.pending}
            onClick={chooseFilesAction.onPress}
          >
            Choose files again
          </Button>
        ) : (
          retryAction && (
            <Button
              size="xs"
              variant="secondary"
              disabled={disabled || retryAction.pending}
              onClick={retryAction.onPress}
            >
              {retryAction.label}
            </Button>
          )
        )}
        {presentation.ownsNotice &&
          !waiting &&
          !cancelling &&
          !confirmedCancelled &&
          activeMove?.retryRequiredAttempt === undefined &&
          activeMove?.retryRequestedAttempt === undefined &&
          ui?.moveAction && (
            <Button
              size="xs"
              variant="secondary"
              disabled={ui.moveAction.disabled}
              onClick={ui.moveAction.onPress}
            >
              {ui.moveAction.label}
            </Button>
          )}
      </div>
      {!waiting && !confirmedCancelled && (
        <ol className="mt-3 grid grid-cols-3 gap-2" aria-label="Move stages">
          {steps.map((name, index) => (
            <li key={name} aria-current={index === step ? "step" : undefined}>
              <div
                aria-hidden
                className={`mb-1.5 h-0.5 rounded-full ${index === step || completedSteps.includes(index) ? "bg-primary" : "bg-foreground/10"}`}
              />
              <span
                className={`flex items-center gap-1 ${index === step ? "text-foreground" : "text-muted-foreground"}`}
              >
                {completedSteps.includes(index) && <CheckIcon aria-hidden className="size-3" />}
                {name}
              </span>
            </li>
          ))}
        </ol>
      )}
      {presentation.previousErrors.length > 0 && (
        <details
          key={`${threadId}:${entry?.operationId ?? placement?.operationId}`}
          className="mt-3 text-muted-foreground"
        >
          <summary className="cursor-pointer">
            {presentation.previousErrors.length === 1 ? "Previous error" : "Previous errors"}
          </summary>
          <div className="mt-2 grid gap-1">
            {presentation.previousErrors.map((failure) => (
              <p
                key={`${failure.environmentId}:${failure.generation}:${failure.attempt}`}
                className="break-words"
              >
                {failure.detail}
              </p>
            ))}
          </div>
        </details>
      )}
      {!waiting && !confirmedCancelled && ui?.moveFeedback}
      {waiting && !cancelling && children && (
        <div className="mt-2 flex flex-wrap gap-2">{children}</div>
      )}
    </div>
  );
}

/** Pending cancellation identity follows the logical thread across environment changes. */
export function useSavedThreadMoveCancellation(threadId: ThreadId) {
  const accountId = useAtomValue(managedRelaySessionAtom)?.accountId;
  const relayUrl = threadMoveRelayUrl();
  const [, redraw] = useReducer((revision: number) => revision + 1, 0);
  const [actionsForThread] = useState(() => createSavedMoveActions(randomUUID, redraw));
  const controller = useMemo(
    () => actionsForThread(threadId, accountId, relayUrl),
    [actionsForThread, threadId, accountId, relayUrl],
  );
  useLayoutEffect(controller.mount, [controller]);
  const dispatch = useAtomCommand(portableThreadLibrary.queueControl, { reportFailure: false });
  const receipt = useAtomCommand(portableThreadLibrary.queueReceipt, { reportFailure: false });
  const refresh = useCallback(
    (signal: AbortSignal) => controller.refresh(signal, receipt),
    [controller, receipt],
  );
  return {
    cancel: (entry: ThreadMoveQueueEntry, onChange: () => Promise<void>) =>
      controller.cancel(entry, onChange, dispatch),
    observe: controller.observe,
    refresh,
    error: controller.error,
    phase: controller.phase,
  };
}

export function SavedThreadQueue({
  environmentId,
  threadId,
  queue,
  queueGeneration,
  placement,
  onChange,
  cancellation,
}: {
  environmentId: EnvironmentId;
  threadId: ThreadId;
  queue: ThreadPromptQueue | undefined;
  queueGeneration?: number | undefined;
  placement?: RelayPortableThreadPlacement | null | undefined;
  onChange: () => Promise<void>;
  cancellation: ReturnType<typeof useSavedThreadMoveCancellation>;
}) {
  const { entries, fallback } = threadMoveQueueRows({
    entries: queue?.entries,
    placement,
    queueEnvironmentId: environmentId,
    queueGeneration,
  });
  return (
    <>
      {fallback && (
        <ThreadMoveQueueItem
          environmentId={environmentId}
          threadId={threadId}
          placement={placement}
        />
      )}
      {entries.map((entry) =>
        entry.kind === "move" ? (
          <ThreadMoveQueueItem
            key={entry.messageId}
            environmentId={environmentId}
            threadId={threadId}
            entry={entry}
            placement={placement}
            queuePaused={queue?.enabled === false || queue?.pauseReason != null}
            cancellation={cancellation.phase(entry.messageId)}
            onCancel={() => void cancellation.cancel(entry, onChange)}
          />
        ) : (
          <div
            key={entry.messageId}
            className="flex items-start justify-between gap-3 py-2 text-sm"
          >
            <p className="whitespace-pre-wrap break-words">{entry.text || "Attachments"}</p>
            <span className="text-xs text-muted-foreground">{entry.state}</span>
          </div>
        ),
      )}
      {cancellation.error && (
        <p role="alert" className="text-xs text-destructive">
          {cancellation.error}
        </p>
      )}
    </>
  );
}

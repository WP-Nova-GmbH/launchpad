import * as Crypto from "expo-crypto";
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
import type {
  RelayPortableThreadPlacement,
  ThreadMoveFailureDiagnostic,
} from "@t3tools/contracts/relay";
import { useCallback, useLayoutEffect, useMemo, useReducer, useState, type ReactNode } from "react";
import { Pressable, View } from "react-native";
import { AppText as Text } from "../../components/AppText";
import { SymbolView } from "../../components/AppSymbol";
import { useEnvironments } from "../../state/environments";
import { threadMoveRelayUrl, vmFileChoiceRequests } from "../../state/thread-move-submissions";
import { portableThreadLibrary, threadVmControls } from "../../state/threads";
import { useThreadVmUi, useThreadMovePlacement } from "./ThreadVmControls";
export { useThreadMovePlacement } from "./ThreadVmControls";

function Action({
  label,
  disabled,
  onPress,
}: {
  label: string;
  disabled?: boolean | undefined;
  onPress: () => void;
}) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      disabled={disabled}
      onPress={onPress}
      className="min-h-11 justify-center rounded-lg px-2"
      style={{ opacity: disabled ? 0.4 : 1 }}
    >
      <Text className="text-xs text-foreground-muted">{label}</Text>
    </Pressable>
  );
}

function PreviousMoveErrors({ errors }: { errors: ReadonlyArray<ThreadMoveFailureDiagnostic> }) {
  const [expanded, setExpanded] = useState(false);
  const label = errors.length === 1 ? "Previous error" : "Previous errors";
  return (
    <View className="gap-2">
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={label}
        accessibilityState={{ expanded }}
        onPress={() => setExpanded((value) => !value)}
        className="min-h-11 justify-center"
      >
        <Text className="text-xs text-foreground-muted">{label}</Text>
      </Pressable>
      {expanded &&
        errors.map((failure) => (
          <Text
            key={`${failure.environmentId}:${failure.generation}:${failure.attempt}`}
            className="text-xs text-foreground-muted"
          >
            {failure.detail}
          </Text>
        ))}
    </View>
  );
}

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
  const cancelAction =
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
    <View
      className="my-1 gap-3 rounded-xl border border-border bg-card p-3"
      accessibilityLabel="Thread move"
    >
      <View className="flex-row flex-wrap items-center justify-between gap-2">
        <View className="min-w-0 flex-1 flex-row flex-wrap items-center gap-2">
          <SymbolView name={sourceIsVm ? "server.rack" : "laptopcomputer"} size={14} />
          <Text className="text-xs font-medium text-foreground">{source}</Text>
          <Text accessibilityLabel="to" className="text-foreground-muted">
            →
          </Text>
          <SymbolView name={outbound ? "server.rack" : "laptopcomputer"} size={14} />
          <Text className="text-xs font-medium text-foreground">{destination}</Text>
        </View>
        {cancelAction && (
          <Action
            label={cancelAction.label}
            disabled={disabled || cancelAction.pending}
            onPress={cancelAction.onPress}
          />
        )}
      </View>
      <View className="flex-row flex-wrap items-center justify-between gap-2">
        <View className="min-w-0 flex-1 gap-1" accessibilityLiveRegion="polite">
          <Text
            className={
              !confirmedCancelled && tone === "danger"
                ? "text-xs font-medium text-destructive"
                : "text-xs font-medium text-foreground"
            }
          >
            {label}
          </Text>
          {detail && <Text className="text-xs text-foreground-muted">{detail}</Text>}
          {(cancellationError ?? retryError) && (
            <Text accessibilityLiveRegion="polite" className="text-xs text-destructive">
              {cancellationError ?? retryError}
            </Text>
          )}
        </View>
        {chooseFilesAction ? (
          <Action
            label="Choose files again"
            disabled={disabled || chooseFilesAction.pending}
            onPress={chooseFilesAction.onPress}
          />
        ) : (
          retryAction && (
            <Action
              label={retryAction.label}
              disabled={disabled || retryAction.pending}
              onPress={retryAction.onPress}
            />
          )
        )}
        {presentation.ownsNotice &&
          !waiting &&
          !cancelling &&
          !confirmedCancelled &&
          activeMove?.retryRequiredAttempt === undefined &&
          activeMove?.retryRequestedAttempt === undefined &&
          ui?.moveAction && (
            <Action
              label={ui.moveAction.label}
              disabled={ui.moveAction.disabled}
              onPress={ui.moveAction.onPress}
            />
          )}
      </View>
      {!waiting && !confirmedCancelled && (
        <View className="flex-row gap-2" accessibilityLabel="Move stages">
          {steps.map((name, index) => (
            <View key={name} className="flex-1 gap-1.5">
              <View
                className={`h-0.5 rounded-full ${index === step || completedSteps.includes(index) ? "bg-primary" : "bg-foreground/10"}`}
              />
              <Text
                className={
                  index === step ? "text-xs text-foreground" : "text-xs text-foreground-muted"
                }
              >
                {completedSteps.includes(index) ? "✓ " : ""}
                {name}
              </Text>
            </View>
          ))}
        </View>
      )}
      {presentation.previousErrors.length > 0 && (
        <PreviousMoveErrors
          key={`${threadId}:${entry?.operationId ?? placement?.operationId}`}
          errors={presentation.previousErrors}
        />
      )}
      {!waiting && !confirmedCancelled && ui?.moveFeedback}
      {waiting && !cancelling && children && (
        <View className="flex-row flex-wrap gap-2">{children}</View>
      )}
    </View>
  );
}

/** Pending cancellation identity follows the logical thread across environment changes. */
export function useSavedThreadMoveCancellation(threadId: ThreadId) {
  const accountId = useAtomValue(managedRelaySessionAtom)?.accountId;
  const relayUrl = threadMoveRelayUrl();
  const [, redraw] = useReducer((revision: number) => revision + 1, 0);
  const [actionsForThread] = useState(() => createSavedMoveActions(Crypto.randomUUID, redraw));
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
    <View>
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
          <View key={entry.messageId} className="gap-1 py-2">
            <Text className="text-sm text-foreground">{entry.text || "Attachments"}</Text>
            <Text className="text-xs text-foreground-muted">{entry.state}</Text>
          </View>
        ),
      )}
      {cancellation.error && (
        <Text accessibilityLiveRegion="polite" className="text-xs text-destructive">
          {cancellation.error}
        </Text>
      )}
    </View>
  );
}

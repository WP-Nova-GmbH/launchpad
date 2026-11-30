import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type RefObject,
} from "react";
import { Alert, AppState, Platform, Pressable, ScrollView, View } from "react-native";
import * as Effect from "effect/Effect";
import { useAtomValue } from "@effect/atom-react";
import { threadVmControls } from "../../state/threads";
import { ThreadId, type ChatAttachment } from "@t3tools/contracts";
import type { RepositoryWorkflowJob, WorkflowSavedResult } from "@t3tools/contracts/workflows";
import { ManagedRelay, ManagedRelayTenancy } from "@t3tools/client-runtime/relay";
import {
  makeWorkflowSavedResultReader,
  isCurrentWorkflowReviewResult,
  savedWorkflowThreadState,
  workflowSavedResultIndexKey,
  canDeleteSavedWorkflowThread,
  type SavedWorkflowResultRead,
} from "@t3tools/client-runtime/relay/workflow-saved-results";
import type { PortableThreadHistory } from "@t3tools/client-runtime/relay/portableThreadHistory";
import {
  beginWorkflowReview,
  recordSavedWorkflowReviewDiff,
  requireFreshWorkflowReviewRead,
  workflowJobReadAtom,
  workflowSessionKey,
  type WorkflowScope,
} from "@t3tools/client-runtime/relay/workflow-session";
import {
  sameWorkflowResultCheckpoint,
  workflowResultCheckpoint,
} from "@t3tools/client-runtime/relay/workflow-result";
import { appAtomRegistry } from "../../state/atom-registry";
import { AppText as Text } from "../../components/AppText";
import { ErrorBanner } from "../../components/ErrorBanner";
import { SegmentedControl } from "../../components/SegmentedControl";
import { SavedConversationMessage } from "../threads/SavedConversationMessage";
import { savedWorkflowSelection, type SavedResultTab } from "./savedWorkflowSelection";
import { SettingsActionRow } from "./components/SettingsActionRow";
import { shareAttachmentBytes } from "../../lib/attachmentDownload";
import { uuidv4 } from "../../lib/uuid";
import { buildReviewParsedDiff } from "../review/reviewModel";
import {
  buildNativeReviewDiffData,
  NATIVE_REVIEW_DIFF_CONTENT_WIDTH,
} from "../review/nativeReviewDiffAdapter";
import { useNativeReviewDiffBridge } from "../review/useNativeReviewDiffBridge";
import {
  resolveNativeReviewDiffView,
  isNativeReviewDiffDrawEvent,
} from "../diffs/nativeReviewDiffSurface";
import { useAppearancePreferences } from "./appearance/AppearancePreferencesProvider";
import { useAppearanceCodeSurface } from "./appearance/useAppearanceCodeSurface";

type Client = ManagedRelayTenancy.ManagedRelayTenancyClient["Service"];
type Call = <A>(
  operation: (
    client: Client,
    token: string,
  ) => Effect.Effect<A, ManagedRelay.ManagedRelayClientError>,
) => Promise<A>;
const EMPTY: ReadonlyArray<string> = [];
const SAVED_DIFF_VIEWPORT_HEIGHT = 420;
type ReviewViewport = {
  scroll: RefObject<ScrollView | null>;
  check: RefObject<(() => void) | null>;
};

function SavedChanges({
  read,
  viewport,
  onVisible,
}: {
  read: SavedWorkflowResultRead;
  viewport: ReviewViewport;
  onVisible?: () => boolean;
}) {
  const parsed = useMemo(
    () =>
      buildReviewParsedDiff(
        read.patch,
        `saved:${read.result.resultId}:${read.result.patch.sha256}`,
        true,
      ),
    [read],
  );
  const data = useMemo(() => buildNativeReviewDiffData(parsed), [parsed]);
  const [collapsed, setCollapsed] = useState<ReadonlyArray<string>>([]);
  const NativeView = resolveNativeReviewDiffView();
  const { themeAppearance } = useAppearancePreferences();
  const { nativeReviewDiffStyle } = useAppearanceCodeSurface();
  const { fileHeaderHeight, rowHeight } = nativeReviewDiffStyle;
  const minimumContentHeight = useMemo(() => {
    if (parsed.kind === "empty") return null;
    const collapsedFiles = new Set(collapsed);
    let height = 0;
    for (const row of data.rows) {
      if (row.kind === "file") height += fileHeaderHeight;
      else if (!row.fileId || !collapsedFiles.has(row.fileId)) height += rowHeight;
      if (height >= SAVED_DIFF_VIEWPORT_HEIGHT) return SAVED_DIFF_VIEWPORT_HEIGHT;
    }
    return height;
  }, [collapsed, data.rows, fileHeaderHeight, parsed.kind, rowHeight]);
  const bridge = useNativeReviewDiffBridge({
    threadKey: read.result.resultId,
    sectionId: read.result.resultId,
    diff: read.patch,
    data,
    collapsedFileIds: collapsed,
    viewedFileIds: EMPTY,
    selectedRowIds: EMPTY,
    canHighlight: true,
  });
  const diffRef = useRef<View>(null);
  const drawn = useRef(false);
  useLayoutEffect(() => {
    if (!onVisible) return;
    let active = true;
    let measuring = false;
    let recheck = false;
    let recorded = false;
    const check = () => {
      if (!active || !drawn.current || recorded || AppState.currentState !== "active") return;
      if (measuring) {
        recheck = true;
        return;
      }
      const scroll = viewport.scroll.current?.getNativeScrollRef();
      const diff = diffRef.current;
      if (!scroll || !diff) return;
      measuring = true;
      scroll.measureInWindow((x, y, width, height) => {
        if (!active) return;
        diff.measureInWindow((diffX, diffY, diffWidth, diffHeight) => {
          measuring = false;
          if (!active || AppState.currentState !== "active") return;
          if (recheck) {
            recheck = false;
            check();
            return;
          }
          // Native draw events describe the diff's own viewport, which may be scrolled offscreen.
          // Use unwrapped row heights to exclude blank space below a short diff.
          const contentHeight = Math.min(diffHeight, minimumContentHeight ?? diffHeight);
          const overlap = Math.min(y + height, diffY + contentHeight) - Math.max(y, diffY);
          if (
            width > 0 &&
            diffWidth > 0 &&
            contentHeight > 0 &&
            diffX < x + width &&
            x < diffX + diffWidth &&
            overlap >= Math.min(24, contentHeight)
          ) {
            recorded = onVisible();
          }
        });
      });
    };
    viewport.check.current = check;
    check();
    return () => {
      active = false;
      if (viewport.check.current === check) viewport.check.current = null;
    };
  }, [minimumContentHeight, onVisible, viewport]);
  const markDrawn = () => {
    drawn.current = true;
    viewport.check.current?.();
  };
  if (parsed.kind === "empty")
    return (
      <View className="p-4">
        <View ref={diffRef} collapsable={false} onLayout={markDrawn}>
          <Text className="text-sm text-foreground-muted">No file changes.</Text>
        </View>
      </View>
    );
  if (!NativeView)
    return (
      <ErrorBanner
        title="Diff view unavailable"
        message="Rebuild the development app to inspect this saved diff."
      />
    );
  return (
    <View
      ref={diffRef}
      collapsable={false}
      onLayout={() => viewport.check.current?.()}
      style={{ height: SAVED_DIFF_VIEWPORT_HEIGHT }}
    >
      <NativeView
        style={{ flex: 1 }}
        appearanceScheme={themeAppearance}
        rowHeight={nativeReviewDiffStyle.rowHeight}
        contentWidth={NATIVE_REVIEW_DIFF_CONTENT_WIDTH}
        rowsJson={bridge.rowsJson}
        themeJson={bridge.themeJson}
        styleJson={bridge.styleJson}
        tokensPatchJson={bridge.tokensPatchJson}
        tokensResetKey={bridge.tokensResetKey}
        contentResetKey={read.result.resultId}
        collapsedFileIdsJson={bridge.collapsedFileIdsJson}
        onDebug={(event) => {
          bridge.onDebug(event);
          const metrics = event.nativeEvent;
          if (
            !drawn.current &&
            parsed.kind === "files" &&
            (Platform.OS === "ios"
              ? metrics.message === "draw-metrics" &&
                typeof metrics.drawnRows === "number" &&
                metrics.drawnRows > 0
              : isNativeReviewDiffDrawEvent(metrics))
          )
            markDrawn();
        }}
        onToggleFile={(event) => {
          const id = event.nativeEvent.fileId;
          if (id)
            setCollapsed((ids) =>
              ids.includes(id) ? ids.filter((value) => value !== id) : [...ids, id],
            );
        }}
      />
    </View>
  );
}

export function SavedWorkflowResults({
  scope,
  job,
  call,
  refresh,
  canConfigure,
  inspectReviewVisit,
  reviewViewport,
  focused,
  onCurrentTargetChange,
}: {
  scope: WorkflowScope;
  job: RepositoryWorkflowJob;
  call: Call;
  refresh: () => Promise<void>;
  canConfigure: boolean;
  inspectReviewVisit: string | null;
  reviewViewport: ReviewViewport;
  focused: boolean;
  onCurrentTargetChange: (current: boolean) => void;
}) {
  const [index, setIndex] = useState<{
    relayUrl: string;
    results: ReadonlyArray<WorkflowSavedResult>;
    nextCursor: number | null;
    threadId: ThreadId;
    generation: number;
    read: { readKey: string; retry: number };
  } | null>(null);
  const [selection, setSelection] = useState<{
    resultId: string | null;
    reviewKey: string | null;
  }>({ resultId: null, reviewKey: null });
  const selectedRef = useRef<string | null>(null);
  useLayoutEffect(() => {
    selectedRef.current = selection.resultId;
  }, [selection.resultId]);
  const [tab, setTab] = useState<SavedResultTab | null>(null);
  const [loaded, setLoaded] = useState<SavedWorkflowResultRead | null>(null);
  const [savedConversation, setConversation] = useState<{
    reader: ReturnType<typeof makeWorkflowSavedResultReader>;
    retry: number;
    resultId: string;
    history: PortableThreadHistory;
    more: boolean;
  } | null>(null);
  const [moreControlsOpen, setMoreControlsOpen] = useState(false);
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(new Set());
  const [error, setError] = useState<string | null>(null);
  const [reading, setReading] = useState(false);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const resultListRequest = useRef<AbortController | null>(null);
  const attachmentRequest = useRef<AbortController | null>(null);
  const [retry, setRetry] = useState(0);
  const request = useRef(0);
  const deleteIntent = useRef<string | null>(null);
  const [deletion, setDeletion] = useState<"pending" | "failed" | "confirmed" | null>(null);
  const deleting = deletion === "pending";
  const busy = reading || deleting;
  const threadState = savedWorkflowThreadState(job);
  const deleted = deletion === "confirmed" || threadState === "deleted";
  const waitingForThread = threadState === "not_started";
  const beforeFirstAgent = waitingForThread && job.progress?.hasThread === false;
  const capabilities = useAtomValue(threadVmControls.capabilitiesAtom);
  const canDelete = canDeleteSavedWorkflowThread(job, canConfigure, capabilities);
  const latestDeletionAccess = useRef(canDelete);
  useLayoutEffect(() => {
    latestDeletionAccess.current = canDelete;
  }, [canDelete]);
  const abort = useRef<AbortController>(new AbortController());
  useEffect(() => {
    abort.current = new AbortController();
    return () => {
      abort.current.abort();
      request.current++;
    };
  }, []);
  const reader = useMemo(
    () =>
      makeWorkflowSavedResultReader(
        JSON.stringify([
          scope.accountId,
          index?.relayUrl,
          scope.organizationId,
          scope.repositoryId,
          job.jobId,
        ]),
      ),
    [scope.accountId, scope.organizationId, scope.repositoryId, job.jobId, index?.relayUrl],
  );
  useEffect(() => () => reader.clear(), [reader]);
  const readKey = workflowSavedResultIndexKey(job);
  const indexRead = useMemo(
    () => ({ readKey, retry, reader, call, deleted, waitingForThread }),
    [readKey, retry, reader, call, deleted, waitingForThread],
  );
  useEffect(() => {
    if (deleted || waitingForThread) return;
    const controller = new AbortController();
    void call((client, token) =>
      client
        .listSavedWorkflowResults({
          clerkToken: token,
          repositoryId: scope.repositoryId,
          jobId: job.jobId,
        })
        .pipe(Effect.map((data) => ({ ...data, relayUrl: client.relayUrl }))),
    )
      .then((data) => {
        if (!controller.signal.aborted) {
          resultListRequest.current = controller;
          setLoadingOlder(false);
          setIndex((previous) => ({
            ...data,
            read: indexRead,
            results:
              previous &&
              selectedRef.current &&
              !data.results.some((entry) => entry.resultId === selectedRef.current)
                ? [
                    ...data.results,
                    ...previous.results.filter((entry) => entry.resultId === selectedRef.current),
                  ]
                : data.results,
          }));
          setError(null);
        }
      })
      .catch(() => {
        if (!controller.signal.aborted) {
          reader.clear();
          setIndex(null);
          setLoadingOlder(false);
          setLoaded(null);
          setConversation(null);
          setError("Could not read saved results. Refresh to retry.");
        }
      });
    return () => controller.abort();
  }, [call, scope.repositoryId, job.jobId, indexRead, reader, deleted, waitingForThread]);
  const { currentResult, followingReview, result, view, reviewingCurrent, currentTarget } =
    savedWorkflowSelection(
      job,
      beforeFirstAgent ? [] : (index?.results ?? null),
      selection,
      tab,
      inspectReviewVisit,
    );
  // Inspecting the current diff also returns the user to following the run on its next step.
  if (followingReview && selection.resultId !== null)
    setSelection({ resultId: null, reviewKey: null });
  const freshResults = index?.read === indexRead;
  const waitingForInputResults =
    job.status === "awaiting_input" && !waitingForThread && !freshResults;
  const canRespondHere = !deleted && (beforeFirstAgent || freshResults) && currentTarget;
  useLayoutEffect(() => {
    onCurrentTargetChange(canRespondHere);
  }, [onCurrentTargetChange, canRespondHere]);
  const selectResult = (resultId: string) => {
    setSelection({
      resultId: !waitingForInputResults && resultId === currentResult?.resultId ? null : resultId,
      reviewKey: inspectReviewVisit,
    });
  };
  const returnToCurrent = () => {
    setTab({
      view: job.status === "awaiting_review" ? "changes" : "conversation",
      reviewKey: inspectReviewVisit,
    });
    setSelection({ resultId: null, reviewKey: null });
    if (!currentResult) setRetry((n) => n + 1);
  };
  const resultLabel = reviewingCurrent
    ? job.status === "awaiting_review"
      ? "Current review result"
      : waitingForInputResults
        ? "Previously saved result"
        : "Latest result"
    : "Earlier result";
  const stepTitle = (stepId: string) =>
    job.workflow?.definition.steps.find((step) => step.id === stepId)?.title ?? stepId;
  const conversation =
    savedConversation?.reader === reader &&
    savedConversation.retry === retry &&
    savedConversation.resultId === result?.resultId
      ? savedConversation
      : null;
  const resultId = result?.resultId;
  useLayoutEffect(() => {
    if (!resultId || deleted) return;
    const controller = new AbortController();
    attachmentRequest.current = controller;
    return () => controller.abort();
  }, [reader, resultId, deleted]);
  useEffect(() => {
    const id = ++request.current;
    setLoaded(null);
    if (result) setError(null);
    if (!result || view !== "changes") {
      setReading(false);
      return;
    }
    setReading(true);
    void reader
      .read(result, () =>
        call((client, token) =>
          client.readSavedWorkflowResult({
            clerkToken: token,
            repositoryId: scope.repositoryId,
            jobId: job.jobId,
            resultId: result.resultId,
          }),
        ),
      )
      .then((data) => {
        if (request.current === id) setLoaded(data);
      })
      .catch(() => {
        if (request.current === id) setError("Could not read this saved result. Refresh to retry.");
      })
      .finally(() => {
        if (request.current === id) setReading(false);
      });
    return () => {
      request.current++;
    };
  }, [reader, result, view, call, scope.repositoryId, job.jobId, retry]);
  const recorded = useRef<string | null>(null);
  const visible = useCallback(() => {
    const checkpoint = workflowResultCheckpoint(job.progress?.checkpoint);
    const current =
      appAtomRegistry.get(workflowJobReadAtom).jobs[workflowSessionKey(scope, job.jobId)]?.job;
    const currentCheckpoint = workflowResultCheckpoint(current?.progress?.checkpoint);
    if (
      !loaded ||
      !checkpoint ||
      !currentCheckpoint ||
      current?.status !== "awaiting_review" ||
      !sameWorkflowResultCheckpoint(checkpoint, currentCheckpoint) ||
      !isCurrentWorkflowReviewResult(current, loaded.result)
    )
      return false;
    const key = JSON.stringify([checkpoint, loaded.result.resultId]);
    if (recorded.current === key) return true;
    const visit = uuidv4();
    beginWorkflowReview(appAtomRegistry, scope, job.jobId, visit, checkpoint);
    if (recordSavedWorkflowReviewDiff(appAtomRegistry, scope, job.jobId, visit, loaded.result)) {
      recorded.current = key;
      requireFreshWorkflowReviewRead(appAtomRegistry, scope, job.jobId);
      void refresh();
      return true;
    }
    return false;
  }, [loaded, job.progress?.checkpoint, job.jobId, scope, refresh]);
  const history = useCallback(
    async (more = false) => {
      if (!result || job.runtime?.kind !== "vm") return;
      const id = request.current;
      setReading(true);
      setError(null);
      try {
        const next = await reader.history(
          ThreadId.make(job.runtime.threadId),
          more ? (conversation?.history ?? null) : null,
          (after) =>
            call((client, token) =>
              client.getSavedWorkflowHistory({
                clerkToken: token,
                repositoryId: scope.repositoryId,
                jobId: job.jobId,
                resultId: result.resultId,
                after,
                limit: 200,
              }),
            ),
        );
        if (request.current === id)
          setConversation({ resultId: result.resultId, reader, retry, ...next });
      } catch {
        if (request.current === id) setError("Could not read the saved conversation.");
      } finally {
        if (request.current === id) setReading(false);
      }
    },
    [reader, retry, result, job.runtime, job.jobId, scope.repositoryId, conversation, call],
  );
  useEffect(() => {
    if (view === "conversation" && result && !conversation && !busy && !error) void history();
  }, [view, result, conversation, busy, error, history]);
  const download = async (file: ChatAttachment) => {
    const signal = attachmentRequest.current?.signal;
    if (!result || !signal || signal.aborted || (file.type !== "file" && file.type !== "image"))
      return;
    try {
      const bytes = await call((client, token) =>
        client.downloadSavedWorkflowAttachment({
          clerkToken: token,
          repositoryId: scope.repositoryId,
          jobId: job.jobId,
          resultId: result.resultId,
          attachmentId: file.id,
        }),
      );
      if (!signal.aborted) await shareAttachmentBytes({ bytes, attachment: file, signal });
    } catch {
      if (!signal.aborted) setError("Could not download the saved attachment.");
    }
  };
  const moreResults = async () => {
    const signal = resultListRequest.current?.signal;
    if (!index?.nextCursor || loadingOlder || deleting || !signal || signal.aborted) return;
    setLoadingOlder(true);
    try {
      const page = await call((client, token) =>
        client.listSavedWorkflowResults({
          clerkToken: token,
          repositoryId: scope.repositoryId,
          jobId: job.jobId,
          before: index.nextCursor!,
        }),
      );
      if (!signal.aborted)
        setIndex((previous) =>
          previous
            ? {
                ...previous,
                nextCursor: page.nextCursor,
                results: [
                  ...new Map(
                    [...previous.results, ...page.results].map((entry) => [entry.resultId, entry]),
                  ).values(),
                ],
              }
            : null,
        );
    } catch {
      if (!signal.aborted) setError("Could not load older Agent results.");
    } finally {
      if (!signal.aborted) setLoadingOlder(false);
    }
  };
  const deleteThread = async () => {
    if (!index || busy || !canDelete) return;
    const signal = abort.current.signal;
    if (!deleteIntent.current) {
      const confirmed = await new Promise<boolean>((resolve) =>
        Alert.alert(
          "Delete workflow thread?",
          "Permanently remove its saved results and VM workspace? This cannot be undone.",
          [
            { text: "Cancel", style: "cancel", onPress: () => resolve(false) },
            { text: "Delete thread", style: "destructive", onPress: () => resolve(true) },
          ],
          { cancelable: true, onDismiss: () => resolve(false) },
        ),
      );
      if (!confirmed) return;
      deleteIntent.current = uuidv4();
    }
    if (
      !latestDeletionAccess.current ||
      !canDeleteSavedWorkflowThread(
        job,
        canConfigure,
        appAtomRegistry.get(threadVmControls.capabilitiesAtom),
      ) ||
      signal.aborted
    )
      return;
    setDeletion("pending");
    try {
      await call((client, token) =>
        client.permanentlyDeleteThread({
          clerkToken: token,
          threadId: index.threadId,
          payload: {
            operationId: deleteIntent.current!,
            expectedGeneration: index.generation,
            confirmWorkspaceLoss: true,
          },
        }),
      );
      if (!signal.aborted) {
        reader.clear();
        abort.current.abort();
        resultListRequest.current?.abort();
        attachmentRequest.current?.abort();
        request.current++;
        setIndex(null);
        setLoaded(null);
        setConversation(null);
        setDeletion("confirmed");
        void refresh();
      }
    } catch {
      if (!signal.aborted) setDeletion("failed");
    }
  };
  if (deleted)
    return (
      <Text className="p-4 text-sm text-foreground-muted">
        Thread deletion requested. Its saved results are no longer available.
      </Text>
    );
  return (
    <View className="gap-3 p-4">
      {result ? (
        <View className="gap-1">
          <Text accessibilityRole="header" className="font-t3-medium text-sm text-foreground">
            {stepTitle(result.stepId)}
          </Text>
          <Text className="text-xs text-foreground-muted">{resultLabel}</Text>
          <Text className="text-xs text-foreground-muted">
            Saved{" "}
            {new Date(result.createdAt).toLocaleString(undefined, {
              dateStyle: "medium",
              timeStyle: "short",
            })}
          </Text>
        </View>
      ) : null}
      {(job.status === "awaiting_review" || job.status === "awaiting_input") &&
      !waitingForInputResults &&
      result &&
      !reviewingCurrent ? (
        <View className="gap-1">
          <Text className="font-t3-medium text-sm text-foreground">
            {selection.resultId ? "Earlier result" : "A newer result is available"}
          </Text>
          <Text className="text-sm text-foreground-muted">
            Return to the current result to respond to this step.
          </Text>
          <SettingsActionRow
            icon="arrow.uturn.backward"
            label={
              currentResult
                ? job.status === "awaiting_review"
                  ? "Return to current review"
                  : "Return to current result"
                : "Refresh results"
            }
            onPress={returnToCurrent}
          />
        </View>
      ) : null}
      {error ? (
        <ErrorBanner message={error}>
          <SettingsActionRow
            icon="arrow.clockwise"
            label="Retry"
            onPress={() => {
              setError(null);
              setRetry((n) => n + 1);
            }}
          />
        </ErrorBanner>
      ) : null}
      <ScrollView horizontal>
        {index?.results.map((entry) => (
          <Pressable
            key={entry.resultId}
            accessibilityRole="button"
            accessibilityState={{ selected: entry.resultId === result?.resultId }}
            className="mr-2 min-h-11 justify-center rounded-lg bg-card px-3"
            onPress={() => selectResult(entry.resultId)}
          >
            <Text className="text-sm text-foreground">{stepTitle(entry.stepId)}</Text>
            <Text className="text-xs text-foreground-muted">
              {new Date(entry.createdAt).toLocaleString(undefined, {
                dateStyle: "medium",
                timeStyle: "short",
              })}{" "}
              / {entry.outcome}
              {!waitingForInputResults &&
                (entry.resultId === currentResult?.resultId ? " / Current" : " / Earlier")}
            </Text>
          </Pressable>
        ))}
      </ScrollView>
      {index?.nextCursor ? (
        <SettingsActionRow
          icon="arrow.down"
          label="Load older results"
          disabled={loadingOlder || deleting}
          loading={loadingOlder}
          onPress={() => void moreResults()}
        />
      ) : null}
      <SegmentedControl
        size="compact"
        role="tab"
        options={[
          { value: "conversation", label: "Conversation" },
          { value: "changes", label: "Changes" },
        ]}
        selected={view}
        onSelect={(view) => setTab({ view, reviewKey: inspectReviewVisit })}
      />
      {!waitingForThread && (!index || busy || (waitingForInputResults && !result)) && !error ? (
        <Text accessibilityRole="text" className="text-sm text-foreground-muted">
          Loading saved {view}…
        </Text>
      ) : null}
      {followingReview && index && !result && !error ? (
        <View className="gap-1">
          <Text className="text-sm text-foreground-muted">
            The current saved diff hasn’t loaded.
          </Text>
          <SettingsActionRow
            icon="arrow.clockwise"
            label="Refresh results"
            onPress={() => setRetry((n) => n + 1)}
          />
        </View>
      ) : !waitingForInputResults && (waitingForThread || index) && !result ? (
        <Text className="text-sm text-foreground-muted">
          {job.status === "failed" || job.status === "cancelled"
            ? "No safely captured Agent result is available."
            : "No Agent result has been saved yet."}
        </Text>
      ) : null}
      {view === "changes" && loaded && loaded.result.resultId === result?.resultId ? (
        <SavedChanges
          key={JSON.stringify([
            inspectReviewVisit,
            loaded.result.resultId,
            loaded.result.patch.sha256,
          ])}
          read={loaded}
          viewport={reviewViewport}
          onVisible={
            focused && job.status === "awaiting_review" && reviewingCurrent ? visible : undefined
          }
        />
      ) : null}
      {view === "conversation" && conversation ? (
        <View>
          {!conversation.history.thread?.messages.length ? (
            <Text className="text-sm text-foreground-muted">
              No saved messages for this Agent result.
            </Text>
          ) : null}
          {conversation.history.thread?.messages.map((message) => (
            <SavedConversationMessage
              key={message.id}
              message={message}
              viewerAccountId={scope.accountId}
              expanded={expanded.has(message.id)}
              onToggle={(id) =>
                setExpanded((previous) => {
                  const next = new Set(previous);
                  if (next.has(id)) next.delete(id);
                  else next.add(id);
                  return next;
                })
              }
              busy={busy}
              onDownload={download}
            />
          ))}
          {conversation.more ? (
            <SettingsActionRow
              icon="arrow.down"
              label="Load more"
              disabled={busy}
              onPress={() => void history(true)}
            />
          ) : null}
        </View>
      ) : null}
      {canDelete ? (
        <View>
          {deletion === "failed" ? (
            <ErrorBanner message="Could not confirm thread deletion. Retry deleting to reconcile the same request." />
          ) : null}
          <Pressable
            accessibilityRole="button"
            accessibilityState={{ expanded: moreControlsOpen }}
            className="min-h-11 justify-center"
            onPress={() => setMoreControlsOpen((open) => !open)}
          >
            <Text className="text-sm text-foreground-muted">More controls</Text>
          </Pressable>
          {moreControlsOpen ? (
            <SettingsActionRow
              icon="trash"
              label="Delete thread permanently"
              tone="danger"
              disabled={busy}
              onPress={() => void deleteThread()}
            />
          ) : null}
        </View>
      ) : null}
    </View>
  );
}

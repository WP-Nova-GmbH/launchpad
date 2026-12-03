import {
  ChevronDownIcon,
  CircleAlertIcon,
  ClipboardCheckIcon,
  MessageSquareIcon,
  RefreshCwIcon,
  TriangleAlertIcon,
} from "lucide-react";
import * as Schema from "effect/Schema";
import { Tooltip, TooltipTrigger, TooltipPopup } from "../ui/tooltip";
import { WorkflowAlert } from "./WorkflowAlert";
import { workflowFinalCheckDetail, workflowSaveFailureDetail } from "./WorkflowCompletionRecovery";
import { workflowQueuedTask } from "./WorkflowQueuedTask";
import { workflowVmRecoveryTask } from "./WorkflowVmRecovery";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { useLocation, useNavigate, type HistoryState } from "@tanstack/react-router";
import {
  WorkflowInvalidError,
  type RepositoryWorkflow,
  type RepositoryWorkflowJobSummary,
  type WorkflowJobListView,
} from "@t3tools/contracts/workflows";
import { workflowVmRecoveryDisplay } from "@t3tools/client-runtime/relay/workflow-responses";
import {
  workflowJobAccessLost,
  emptyWorkflowJobPageRead,
  beginWorkflowJobPage,
  settleWorkflowJobPage,
  readWorkflowJobPages,
  workflowSessionKey,
  workflowRunStatus,
  type WorkflowScope,
  type WorkflowJobPageRequest,
} from "@t3tools/client-runtime/relay/workflow-session";
import { useMediaQuery } from "../../hooks/useMediaQuery";
import { formatRelativeTimeLabel } from "../../timestampFormat";
import { Button } from "../ui/button";
import { Spinner } from "../ui/spinner";
import { useWorkflowClient, workflowError } from "./workflowState";
import type { WorkflowRunsReturn } from "./workflowRunsNavigation";

interface WorkflowJobsProps {
  scope: WorkflowScope;
  workflows: ReadonlyArray<RepositoryWorkflow>;
  refreshWorkflows: () => Promise<void>;
}

type RunsHistoryEntry = HistoryState & { __TSR_key?: string; key?: string };
type RunPosition = Pick<RepositoryWorkflowJobSummary, "createdAt" | "jobId">;
const runsScrollContainer = "[data-workflow-runs-scroll-container]";
type RunsPageFailure = { cursor: string; recovery: "retry" | "refresh" };
const emptyRunsRead = {
  ...emptyWorkflowJobPageRead,
  pageFailure: null as RunsPageFailure | null,
  historyBoundary: undefined as RunPosition | undefined,
  firstHistoryPageEnd: undefined as RunPosition | undefined,
  manualRefresh: false,
};
const isRejectedCursor = Schema.is(Schema.Struct({ cause: WorkflowInvalidError }));

function findRunAction(list: HTMLElement, jobId: string) {
  return [...list.querySelectorAll<HTMLButtonElement>("[data-workflow-run-id]")].find(
    (button) => button.dataset.workflowRunId === jobId,
  );
}

function visibleHistoryAnchor(list: HTMLElement | null, edge: "first" | "last") {
  const scroll = list?.closest<HTMLElement>(runsScrollContainer);
  if (!list || !scroll || scroll.scrollTop <= 0) return null;
  const viewport = scroll.getBoundingClientRect();
  let visible = null;
  for (const [index, row] of list.querySelectorAll("li").entries()) {
    const { top, bottom } = row.getBoundingClientRect();
    if (top >= viewport.bottom) break;
    if (bottom > viewport.top) {
      visible = { row, index, scroll, top, scrollTop: scroll.scrollTop };
      if (edge === "first") break;
    }
  }
  return visible;
}

function compareRunPosition(left: RunPosition, right: RunPosition) {
  // The relay orders runs by ISO creation time and uses job ID to break ties.
  if (left.createdAt !== right.createdAt) return left.createdAt < right.createdAt ? -1 : 1;
  return left.jobId === right.jobId ? 0 : left.jobId < right.jobId ? -1 : 1;
}

function returnedRunId(
  restored: WorkflowRunsReturn,
  jobs: ReadonlyArray<RepositoryWorkflowJobSummary>,
) {
  const { row } = restored;
  if (!row) return undefined;
  if (jobs.some(({ jobId }) => jobId === row.jobId)) return row.jobId;
  if (restored.view === "attention" && row.createdAt) {
    const anchor = { jobId: row.jobId, createdAt: row.createdAt };
    return (jobs.find((job) => compareRunPosition(job, anchor) > 0) ?? jobs.at(-1))?.jobId;
  }
  return (
    [row.nextJobId, row.previousJobId].find((id) => jobs.some(({ jobId }) => jobId === id)) ??
    jobs[Math.min(row.index, jobs.length - 1)]?.jobId
  );
}

function runAttentionPresentation(
  job: RepositoryWorkflowJobSummary,
  recovery: ReturnType<typeof workflowVmRecoveryDisplay>,
  label: string,
) {
  const responsePending = job.checkpointResponsePending === true;
  const recoveryTask = job.vmRecovery
    ? workflowVmRecoveryTask(job.vmRecovery, responsePending)
    : undefined;
  if (recoveryTask?.warning) {
    return {
      status: label,
      action: "View blocker",
      icon: recoveryTask.icon,
      detail: recoveryTask.title,
      context: recoveryTask.message,
    };
  }
  if (job.completionState) {
    const blocked =
      job.completionState === "save_failed" || job.completionState === "completion_blocked";
    const rawDetail =
      job.completionDetail ??
      (job.detail === "Response saved; waiting for the environment." ? null : job.detail);
    const context =
      job.completionState === "save_failed"
        ? workflowSaveFailureDetail(rawDetail)
        : job.completionState === "completion_blocked"
          ? workflowFinalCheckDetail(rawDetail)
          : rawDetail;
    return {
      status: label,
      action: blocked ? "View blocker" : "View run",
      icon: blocked ? TriangleAlertIcon : undefined,
      detail: null,
      context,
    };
  }
  if (recoveryTask && (recovery?.pending || responsePending)) {
    return { status: label, action: "View run", detail: null };
  }
  if (job.cancellationState === "retry_needed")
    return { status: label, action: "View blocker", icon: TriangleAlertIcon };
  if (
    (job.status === "queued" || job.status === "preparing") &&
    job.queueReason?.code === "vm_waiting_capacity"
  ) {
    const task = workflowQueuedTask(job, job.detail);
    return {
      status: label,
      action: "View run",
      detail: task ? null : undefined,
    };
  }
  if (responsePending || job.manualPauseState || job.cancellationState === "pending")
    return { status: label, action: "View run" };
  if (job.needsAttention === false) return null;

  if (job.status === "awaiting_input") {
    return {
      status: label,
      action: "View question",
      icon: MessageSquareIcon,
    };
  }
  if (job.status === "awaiting_review") {
    return {
      status: label,
      action: "Open review",
      icon: ClipboardCheckIcon,
    };
  }
  if (job.needsAttention && (job.status === "queued" || job.status === "preparing")) {
    return {
      status: label,
      action: "View blocker",
      icon: TriangleAlertIcon,
      detail: workflowQueuedTask(job, job.detail)?.title,
    };
  }

  return null;
}

function currentRunsHistoryEntry(entryKey: string | undefined) {
  const state = globalThis.window?.history?.state as RunsHistoryEntry | null | undefined;
  return entryKey && (state?.__TSR_key ?? state?.key) === entryKey ? state : undefined;
}

export function WorkflowJobs(props: WorkflowJobsProps) {
  const state = useLocation({ select: (location) => location.state });
  // A pending destination changes the router location before the Runs list leaves.
  const [{ entryKey, returnContext }] = useState(() => {
    const entryKey = state?.__TSR_key ?? state?.key;
    const returnContext =
      state?.workflowRunsReturn ?? currentRunsHistoryEntry(entryKey)?.workflowRunsReturn;
    return { entryKey, returnContext };
  });
  const scopeKey = workflowSessionKey(props.scope, "runs");
  return (
    <WorkflowJobsList
      key={scopeKey}
      {...props}
      entryKey={entryKey}
      scopeKey={scopeKey}
      returnContext={returnContext?.scopeKey === scopeKey ? returnContext : undefined}
    />
  );
}

function WorkflowJobsList({
  scope,
  workflows,
  refreshWorkflows,
  entryKey,
  scopeKey,
  returnContext,
}: WorkflowJobsProps & {
  entryKey: string | undefined;
  scopeKey: string;
  returnContext: WorkflowRunsReturn | undefined;
}) {
  const call = useWorkflowClient(scope);
  const navigate = useNavigate();
  const desktop = useMediaQuery("(min-width: 48rem)");
  const [view, setView] = useState<WorkflowJobListView>(() => returnContext?.view ?? "active");
  const [read, setRead] = useState(emptyRunsRead);
  const pendingReturn = useRef(returnContext);
  const returnFocusCancelled = useRef(false);
  const attentionReturn = useRef<{
    context: WorkflowRunsReturn;
    action: HTMLButtonElement;
    detachedWhileFocused: boolean;
  } | null>(null);
  const trackAttentionAction = useCallback((action: HTMLButtonElement | null) => {
    if (!action) return;
    const current = attentionReturn.current;
    if (current?.action === action) current.detachedWhileFocused = false;
    return () => {
      const tracked = attentionReturn.current;
      // Ref cleanup runs before the focused row leaves the DOM.
      if (tracked?.action === action)
        tracked.detachedWhileFocused = action.ownerDocument.activeElement === action;
    };
  }, []);
  const section = useRef<HTMLElement>(null);
  const historyScrollAnchor = useRef<ReturnType<typeof visibleHistoryAnchor>>(null);
  const selectedFilter = useRef<HTMLButtonElement>(null);
  const retryButton = useRef<HTMLButtonElement>(null);
  const loadMoreButton = useRef<HTMLButtonElement>(null);
  const appendFocus = useRef<{ key: string; jobId: string; button: HTMLButtonElement } | null>(
    null,
  );
  const focusListBeforeButtonRemoval = useCallback(() => {
    const button = loadMoreButton.current;
    if (button && button.ownerDocument.activeElement === button)
      section.current?.focus({ preventScroll: true });
  }, []);
  const current = useRef<WorkflowJobPageRequest | null>(null);
  const latestRead = useRef(read);
  useLayoutEffect(() => {
    latestRead.current = read;
  }, [read]);
  const key = workflowSessionKey(scope, `runs:${view}`);
  const load = useCallback(
    async (cursor: string | null = null, refreshMetadata = false, keyboardAppend = false) => {
      if (current.current?.key === key) return;
      const request = { key, cursor };
      const previous = latestRead.current.key === key ? latestRead.current : emptyRunsRead;
      const restoring = cursor === null ? pendingReturn.current : undefined;
      const legacyHistory =
        restoring?.view === "history" && restoring.historyBoundary === undefined;
      const historyBoundary =
        restoring?.historyBoundary ??
        previous.historyBoundary ??
        (refreshMetadata ? previous.firstHistoryPageEnd : undefined);
      const rejectedCursor =
        previous.pageFailure?.recovery === "refresh" &&
        previous.pageFailure.cursor === previous.nextCursor;
      const restoreRow = restoring?.row ?? (rejectedCursor ? previous.jobs?.at(-1) : undefined);
      // Only older return entries need a row count to reconstruct their History range.
      const minimumCount =
        cursor !== null || (view === "history" && !legacyHistory)
          ? 0
          : (restoring?.loadedCount ?? previous.jobs?.length ?? 0);
      const appendButton = keyboardAppend ? loadMoreButton.current : null;
      const appendScroll = appendButton
        ? section.current?.closest<HTMLElement>(runsScrollContainer)
        : null;
      const scrollBeforeAppend = appendScroll?.scrollTop;
      current.current = request;
      const retry = retryButton.current;
      if (pendingReturn.current && retry && retry.ownerDocument.activeElement === retry) {
        // Beginning a read removes the error and its retry button.
        selectedFilter.current?.focus({ preventScroll: true });
        returnFocusCancelled.current = false;
      }
      setRead((previous) => ({
        ...beginWorkflowJobPage(previous, request),
        historyBoundary: previous.key === key ? previous.historyBoundary : undefined,
        firstHistoryPageEnd: previous.key === key ? previous.firstHistoryPageEnd : undefined,
        manualRefresh: refreshMetadata,
        pageFailure:
          previous.key === key &&
          cursor === null &&
          (!refreshMetadata || previous.pageFailure?.recovery === "refresh")
            ? previous.pageFailure
            : null,
      }));
      try {
        let firstHistoryPageEnd: RunPosition | undefined;
        const [page] = await Promise.all([
          readWorkflowJobPages(
            async (pageCursor) => {
              const batch = await call((client, clerkToken) =>
                client.pageWorkflowJobs({
                  clerkToken,
                  repositoryId: scope.repositoryId,
                  query: { view, ...(pageCursor ? { cursor: pageCursor } : {}) },
                }),
              );
              if (view === "history" && pageCursor === null)
                firstHistoryPageEnd = batch.jobs.at(-1);
              return batch;
            },
            {
              cursor,
              minimumCount,
              isCurrent: () => current.current === request,
              continueWhile: (last) => {
                if (cursor !== null || (view === "active" && !rejectedCursor)) return false;
                if (historyBoundary && compareRunPosition(last, historyBoundary) > 0) return true;
                const tracked = attentionReturn.current;
                const row =
                  restoreRow ??
                  (view === "attention" &&
                  tracked &&
                  tracked.action.ownerDocument.activeElement === tracked.action
                    ? tracked.context.row
                    : undefined);
                if (row?.createdAt) {
                  const position = compareRunPosition(last, {
                    jobId: row.jobId,
                    createdAt: row.createdAt,
                  });
                  if (view === "history" ? position > 0 : position < 0) return true;
                }
                // A full page can extend past the requested History boundary. Keep those
                // additional rows when visible without permanently expanding the next poll.
                const loaded = latestRead.current.jobs;
                const oldest = loaded?.at(-1);
                if (
                  view !== "history" ||
                  pendingReturn.current ||
                  !oldest ||
                  compareRunPosition(last, oldest) <= 0
                )
                  return false;
                const visible = visibleHistoryAnchor(section.current, "last");
                const lastVisible = visible && loaded?.[visible.index];
                return !!lastVisible && compareRunPosition(last, lastVisible) > 0;
              },
            },
          ),
          refreshMetadata ? refreshWorkflows() : undefined,
        ]);
        if (current.current === request) {
          if (
            view === "history" &&
            cursor === null &&
            !pendingReturn.current &&
            latestRead.current.jobs?.some((job, i) => page.jobs[i]?.jobId !== job.jobId)
          ) {
            const list = section.current;
            historyScrollAnchor.current = visibleHistoryAnchor(list, "first");
            const focusedRunId = list?.querySelector<HTMLButtonElement>(
              "[data-workflow-run-id]:focus",
            )?.dataset.workflowRunId;
            if (focusedRunId && !page.jobs.some((job) => job.jobId === focusedRunId))
              list?.focus({ preventScroll: true });
          }
          const button = loadMoreButton.current;
          if (button && button.ownerDocument.activeElement === button) {
            if (button === appendButton && scrollBeforeAppend === appendScroll?.scrollTop) {
              const loadedIds = new Set(latestRead.current.jobs?.map(({ jobId }) => jobId));
              const firstAppended = page.jobs.find(({ jobId }) => !loadedIds.has(jobId));
              if (firstAppended) appendFocus.current = { key, jobId: firstAppended.jobId, button };
            }
            if (!page.nextCursor && !appendFocus.current) focusListBeforeButtonRemoval();
          }
          setRead((previous) => {
            if (previous.request !== request) return previous;
            const next = settleWorkflowJobPage(previous, request, page);
            return {
              ...next,
              manualRefresh: false,
              firstHistoryPageEnd:
                cursor === null ? firstHistoryPageEnd : previous.firstHistoryPageEnd,
              historyBoundary:
                view === "history" && cursor !== null
                  ? (next.jobs?.at(-1) ?? previous.historyBoundary)
                  : legacyHistory
                    ? page.jobs[Math.min(restoring.loadedCount, page.jobs.length) - 1]
                    : historyBoundary,
              pageFailure:
                previous.pageFailure?.cursor === next.nextCursor ? previous.pageFailure : null,
            };
          });
        }
      } catch (cause) {
        if (current.current === request) {
          const accessLost = workflowJobAccessLost(cause);
          const pageFailure: RunsPageFailure | null =
            !accessLost && cursor !== null
              ? { cursor, recovery: isRejectedCursor(cause) ? "refresh" : "retry" }
              : null;
          if (accessLost) focusListBeforeButtonRemoval();
          setRead((previous) => {
            if (previous.request !== request) return previous;
            const next = settleWorkflowJobPage(previous, request, workflowError(cause), accessLost);
            return {
              ...next,
              manualRefresh: false,
              historyBoundary: accessLost ? undefined : previous.historyBoundary,
              firstHistoryPageEnd: accessLost ? undefined : previous.firstHistoryPageEnd,
              error: pageFailure ? null : next.error,
              pageFailure: accessLost ? null : (pageFailure ?? previous.pageFailure),
            };
          });
        }
      } finally {
        if (current.current === request) current.current = null;
      }
    },
    [call, key, scope.repositoryId, view, refreshWorkflows, focusListBeforeButtonRemoval],
  );
  useEffect(() => {
    void load();
    return () => {
      current.current = null;
    };
  }, [load]);
  useEffect(() => {
    if (view === "history" || typeof window === "undefined" || typeof document === "undefined")
      return;
    const refreshVisible = () => {
      if (document.visibilityState === "hidden" || current.current) return;
      void load();
    };
    const timer = window.setInterval(refreshVisible, 5000);
    window.addEventListener("focus", refreshVisible);
    document.addEventListener("visibilitychange", refreshVisible);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener("focus", refreshVisible);
      document.removeEventListener("visibilitychange", refreshVisible);
    };
  }, [load, view]);
  const page = read.key === key ? read : emptyRunsRead;
  const busy = !!page.request;
  useLayoutEffect(() => {
    const anchor = historyScrollAnchor.current;
    historyScrollAnchor.current = null;
    if (page.jobs && anchor?.row.isConnected && anchor.scroll.scrollTop === anchor.scrollTop) {
      // A prepended History row can move the run the user is reading.
      anchor.scroll.scrollTop += anchor.row.getBoundingClientRect().top - anchor.top;
    }
  }, [page.jobs]);
  useLayoutEffect(() => {
    const pending = appendFocus.current;
    if (!pending || busy || !page.jobs) return;
    appendFocus.current = null;
    const list = section.current;
    if (!list || pending.key !== key) return;
    const { activeElement, body } = list.ownerDocument;
    if (activeElement && activeElement !== body && activeElement !== pending.button) return;
    const target = findRunAction(list, pending.jobId);
    (target ?? list).focus({ preventScroll: true });
    target?.scrollIntoView?.({ block: "nearest" });
  }, [busy, key, page.jobs]);
  useLayoutEffect(() => {
    const document = section.current?.ownerDocument;
    if (!document || !pendingReturn.current) return;
    // Focus may have moved while the repository catalog was still loading.
    if (document.activeElement && document.activeElement !== document.body)
      returnFocusCancelled.current = true;
    const cancelFocus = (event: FocusEvent) => {
      if (pendingReturn.current && event.target !== document.body)
        returnFocusCancelled.current = true;
    };
    document.addEventListener("focusin", cancelFocus);
    return () => document.removeEventListener("focusin", cancelFocus);
  }, []);
  useLayoutEffect(() => {
    const restored = pendingReturn.current;
    const list = section.current;
    if (!list || busy) return;
    const tracked = attentionReturn.current;
    let handoff: WorkflowRunsReturn | undefined;
    if (tracked && !tracked.action.isConnected) {
      attentionReturn.current = null;
      if (tracked.detachedWhileFocused) handoff = tracked.context;
    }
    const context = restored ?? handoff;
    if (!context || page.jobs === null || page.error) return;
    pendingReturn.current = undefined;
    if (entryKey && globalThis.window?.history && !currentRunsHistoryEntry(entryKey)) return;
    if (restored) {
      if (returnFocusCancelled.current) return;
      const scroll = list.closest<HTMLElement>(runsScrollContainer);
      if (scroll) scroll.scrollTop = restored.scrollTop;
    } else if (
      view !== "attention" ||
      list.ownerDocument.activeElement !== list.ownerDocument.body
    ) {
      return;
    }

    const jobId = returnedRunId(context, page.jobs);
    const target = jobId ? findRunAction(list, jobId) : undefined;
    (target ?? selectedFilter.current)?.focus({ preventScroll: true });
    if (
      restored?.view === "attention" &&
      restored.row?.jobId === jobId &&
      target &&
      target.ownerDocument.activeElement === target
    ) {
      attentionReturn.current = { context: restored, action: target, detachedWhileFocused: false };
    }
    target?.scrollIntoView?.({ block: "nearest" });
  }, [busy, entryKey, page.error, page.jobs, view]);

  const pageRecovery =
    page.pageFailure?.cursor === page.nextCursor ? page.pageFailure.recovery : undefined;
  const requiresFreshCursor = pageRecovery === "refresh";
  const refreshRuns = () => void load(null, true);
  const appending = page.request?.cursor != null;
  const refreshingCursor = busy && requiresFreshCursor && !page.manualRefresh;
  const paginationPending = appending || refreshingCursor;
  const showPageFailure = pageRecovery && !paginationPending && !page.manualRefresh;
  const pageSubject = view === "history" ? "older runs" : "more runs";
  const paginationLabel = appending
    ? `Loading ${pageSubject}…`
    : refreshingCursor
      ? "Refreshing runs…"
      : requiresFreshCursor
        ? "Refresh runs"
        : pageRecovery
          ? "Retry"
          : `Load ${pageSubject}`;
  const paginationActionName = paginationPending
    ? paginationLabel
    : requiresFreshCursor
      ? `Refresh runs to load ${pageSubject}`
      : pageRecovery
        ? `Retry loading ${pageSubject}`
        : paginationLabel;
  const loadedLabel = `${page.jobs?.length ?? 0} ${page.jobs?.length === 1 ? "run" : "runs"} loaded`;
  const openRun = (index: number) => {
    const { jobs } = page;
    const job = jobs?.[index];
    if (!job || !jobs) return;
    const { jobId, createdAt } = job;
    const nextJobId = jobs[index + 1]?.jobId;
    const previousJobId = jobs[index - 1]?.jobId;
    const workflowRunsReturn: WorkflowRunsReturn = {
      scopeKey,
      view,
      row: {
        jobId,
        createdAt,
        index,
        ...(nextJobId ? { nextJobId } : {}),
        ...(previousJobId ? { previousJobId } : {}),
      },
      ...(view === "history" && {
        historyBoundary: page.historyBoundary
          ? { jobId: page.historyBoundary.jobId, createdAt: page.historyBoundary.createdAt }
          : null,
      }),
      loadedCount: jobs.length,
      scrollTop: section.current?.closest<HTMLElement>(runsScrollContainer)?.scrollTop ?? 0,
    };
    const source = currentRunsHistoryEntry(entryKey);
    // Preserve the entry key and index so Browser Back can restore this exact list.
    if (source) window.history.replaceState({ ...source, workflowRunsReturn }, "");
    void navigate({
      to: "/workflows/$repositoryId/jobs/$jobId",
      params: { repositoryId: scope.repositoryId, jobId },
      state: { workflowRunsReturn },
    });
  };

  return (
    <section
      ref={section}
      tabIndex={-1}
      className="@container/workflow-runs space-y-4"
      aria-label="Workflow runs"
    >
      <div className="flex items-center justify-between gap-2">
        <div className="flex flex-wrap gap-1" role="group" aria-label="Filter runs">
          {(["active", "attention", "history"] as const).map((choice) => (
            <Button
              key={choice}
              ref={choice === view ? selectedFilter : undefined}
              variant={choice === view ? "secondary" : "ghost"}
              size="compact"
              aria-pressed={view === choice}
              onClick={() => {
                if (choice !== view) pendingReturn.current = undefined;
                setView(choice);
              }}
            >
              {choice === "active"
                ? "Active"
                : choice === "attention"
                  ? "Needs attention"
                  : "History"}
            </Button>
          ))}
        </div>
        <div className="flex shrink-0 items-center gap-2">
          <span
            role="status"
            className="sr-only text-xs text-muted-foreground @min-[34rem]/workflow-runs:not-sr-only"
          >
            {page.manualRefresh ? "Refreshing runs…" : null}
          </span>
          <Tooltip>
            <TooltipTrigger
              render={
                <Button
                  variant="ghost"
                  size={desktop ? "icon-sm" : "icon"}
                  aria-label="Refresh runs"
                  disabled={busy}
                  onClick={refreshRuns}
                />
              }
            >
              {page.manualRefresh ? (
                <Spinner aria-hidden aria-label={undefined} role={undefined} />
              ) : (
                <RefreshCwIcon aria-hidden />
              )}
            </TooltipTrigger>
            <TooltipPopup>Refresh runs</TooltipPopup>
          </Tooltip>
        </div>
      </div>
      {page.error ? (
        <WorkflowAlert
          title={page.jobs ? "Could not refresh runs" : "Could not load runs"}
          actions={
            <Button
              ref={retryButton}
              variant="outline"
              size="sm"
              disabled={busy}
              onClick={refreshRuns}
            >
              Retry loading runs
            </Button>
          }
        >
          {page.error}
          {page.jobs ? " Showing the last available runs. Refresh to retry." : ""}
        </WorkflowAlert>
      ) : null}
      {page.jobs === null && !page.error ? (
        <p>Loading runs…</p>
      ) : page.jobs?.length === 0 ? (
        <p className="text-sm text-muted-foreground">
          {view === "history"
            ? "No completed runs."
            : view === "attention"
              ? "No runs need attention."
              : "No active runs."}
        </p>
      ) : null}
      {page.jobs?.length ? (
        <div className="grid grid-cols-[minmax(0,1fr)_3.5rem_6.75rem] gap-x-2 @min-[34rem]/workflow-runs:grid-cols-[minmax(0,1fr)_8.5rem_4.5rem_7rem] @min-[34rem]/workflow-runs:gap-x-3">
          <div
            aria-hidden
            className="col-span-full hidden grid-cols-subgrid border-b pb-2 text-xs text-muted-foreground @min-[34rem]/workflow-runs:grid"
          >
            <span>Workflow</span>
            <span>Status</span>
            <span>Submitted</span>
          </div>
          <ul
            role="list"
            aria-label={view === "history" ? "Runs, newest first" : "Runs, oldest first"}
            className="col-span-full grid grid-cols-subgrid"
          >
            {page.jobs.map((job, index) => {
              const workflowName =
                job.originSummary?.workflowName ??
                workflows.find((workflow) => workflow.workflowId === job.workflowId)?.definition
                  .name ??
                "Workflow run";
              const vmRecovery = workflowVmRecoveryDisplay(job.vmRecovery);
              const runStatus = workflowRunStatus(job);
              const attentionRow =
                view === "attention"
                  ? runAttentionPresentation(job, vmRecovery, runStatus.label)
                  : null;
              const AttentionIcon = attentionRow?.icon;
              const needsAttention =
                vmRecovery || view === "attention" ? job.needsAttention : undefined;
              const pending =
                job.checkpointResponsePending ||
                job.cancellationState === "pending" ||
                job.manualPauseState ||
                job.completionState ||
                vmRecovery?.pending;
              const attentionStyle = attentionRow
                ? !!AttentionIcon
                : runStatus.kind === "blocked" ||
                  (!pending && (needsAttention ?? runStatus.kind === "checkpoint"));
              const statusLabel = attentionRow?.status ?? runStatus.label;
              const actionLabel =
                attentionRow?.action ??
                (view !== "attention" &&
                job.status === "awaiting_review" &&
                runStatus.kind === "checkpoint"
                  ? "Open review"
                  : "View run");
              const context =
                attentionRow?.context ??
                (attentionRow?.detail === undefined ? (vmRecovery?.title ?? job.detail) : null);

              return (
                <li
                  key={job.jobId}
                  className="col-span-full grid grid-cols-subgrid items-center gap-y-1.5 border-b py-3"
                >
                  <div className="col-span-full min-w-0 @min-[34rem]/workflow-runs:col-span-1">
                    <div className="flex flex-wrap items-baseline gap-x-2">
                      <p className="text-sm font-medium wrap-anywhere">{workflowName}</p>
                      {job.originSummary?.kind === "automation" ? (
                        <span className="text-xs text-muted-foreground">Started by workflow</span>
                      ) : null}
                      {(job.targetKind ?? job.runtime?.kind) === "vm" ? (
                        <span className="text-xs text-muted-foreground">Workflow VM</span>
                      ) : null}
                    </div>
                    <p className="line-clamp-2 text-xs wrap-anywhere text-muted-foreground">
                      {job.instruction}
                    </p>
                    {context ? (
                      <p className="text-xs wrap-anywhere text-muted-foreground">{context}</p>
                    ) : null}
                  </div>
                  <div className="min-w-0 space-y-0.5 text-xs">
                    <span
                      className={
                        attentionStyle
                          ? "flex items-start gap-1.5 font-medium text-warning-foreground"
                          : "block"
                      }
                    >
                      {AttentionIcon ? (
                        <AttentionIcon aria-hidden className="mt-0.5 size-3.5 shrink-0" />
                      ) : null}
                      {statusLabel}
                    </span>
                    {attentionRow?.detail ? (
                      <p className="text-xs wrap-anywhere text-muted-foreground">
                        {attentionRow.detail}
                      </p>
                    ) : null}
                  </div>
                  <span className="text-xs whitespace-nowrap text-muted-foreground tabular-nums">
                    <span className="sr-only">Submitted </span>
                    <time dateTime={job.createdAt}>{formatRelativeTimeLabel(job.createdAt)}</time>
                  </span>
                  <div className="justify-self-end">
                    <Button
                      variant={attentionStyle ? "outline" : "ghost"}
                      size="compact"
                      aria-label={`${actionLabel} for ${workflowName}: ${job.instruction}`}
                      data-workflow-run-id={job.jobId}
                      ref={
                        view === "attention" && returnContext?.row?.jobId === job.jobId
                          ? trackAttentionAction
                          : undefined
                      }
                      onClick={() => openRun(index)}
                    >
                      {actionLabel}
                    </Button>
                  </div>
                </li>
              );
            })}
          </ul>
        </div>
      ) : null}
      {page.jobs && (page.jobs.length > 0 || page.nextCursor) ? (
        <div className="flex flex-wrap items-center justify-between gap-2 [overflow-anchor:none]">
          <p
            role="status"
            className={
              showPageFailure
                ? "flex items-center gap-2 text-xs font-medium text-destructive-foreground"
                : "text-xs text-muted-foreground"
            }
          >
            {showPageFailure ? (
              <>
                <CircleAlertIcon aria-hidden className="size-4 shrink-0" />
                {`Couldn’t load ${pageSubject}`}
              </>
            ) : paginationPending ? (
              <>
                <span className="sr-only">{paginationLabel}</span>
                <span aria-hidden>{loadedLabel}</span>
              </>
            ) : (
              loadedLabel
            )}
          </p>
          {page.nextCursor ? (
            <Button
              ref={loadMoreButton}
              variant="outline"
              size="compact"
              aria-disabled={busy || undefined}
              aria-label={paginationActionName}
              onClick={(event) => {
                if (busy) return;
                if (requiresFreshCursor) void load();
                else void load(page.nextCursor, false, event.detail === 0);
              }}
            >
              {paginationPending ? (
                <Spinner aria-hidden aria-label={undefined} role={undefined} />
              ) : pageRecovery ? (
                <RefreshCwIcon aria-hidden />
              ) : (
                <ChevronDownIcon aria-hidden />
              )}
              {paginationLabel}
            </Button>
          ) : null}
        </div>
      ) : null}
    </section>
  );
}

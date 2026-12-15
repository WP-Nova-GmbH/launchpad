import { WorkflowSkillFeedback } from "./WorkflowSkillFeedback";
import { SavedWorkflowResults } from "./SavedWorkflowResults";
import { ErrorBanner } from "../../components/ErrorBanner";
import { MaterialButton } from "../../components/MaterialButton";
import { StatusPill } from "../../components/StatusPill";
import { SymbolView } from "../../components/AppSymbol";
import { WorkflowIssueDetails } from "./WorkflowIssueDetails";
import { WorkflowSourceHealth } from "./WorkflowSourceHealth";
import { WorkflowConversationQuestion } from "./WorkflowConversationQuestion";
import { useAtomValue } from "@effect/atom-react";
import {
  workflowDraftAtom,
  workflowJobReadAtom,
  workflowSessionKey,
  updateWorkflowDrafts,
  activateWorkflowJobView,
  beginWorkflowJobRequest,
  clearWorkflowActionError,
  recordWorkflowResponse,
  setWorkflowResponseDraft,
  settleWorkflowJobRequest,
  invalidateWorkflowJobRead,
  emptyWorkflowJobRead,
  workflowStepState,
  workflowStatusLabel,
  workflowAgentActivityView,
  workflowVmConversationThreadId,
  workflowActivityTimeLabel,
  workflowJobAccessLost,
  requireFreshWorkflowReviewRead,
  workflowReviewApprovalState,
  type WorkflowScope,
} from "@t3tools/client-runtime/relay/workflow-session";
import { appAtomRegistry } from "../../state/atom-registry";
import { useAuth } from "@clerk/expo";
import { useNavigation, useIsFocused, type StaticScreenProps } from "@react-navigation/native";
import { ManagedRelay, ManagedRelayTenancy } from "@t3tools/client-runtime/relay";
import {
  workflowManualControlState,
  workflowActionState,
  workflowManualSubmission,
  workflowViewerControls,
  workflowCanWriteCheckpoint,
  workflowApprovalPending,
  workflowConversationAnswer,
  workflowConversationAtLimit,
} from "@t3tools/client-runtime/relay/workflow-responses";
import type { RelayRepositorySummary, RelayOrganizationMembership } from "@t3tools/contracts/relay";
import {
  isAutomaticWorkflowStep,
  isTerminalWorkflowJob,
  workflowZones,
  type WorkflowJobProgress,
} from "@t3tools/contracts/workflows";
import * as Effect from "effect/Effect";
import * as Cause from "effect/Cause";
import * as Exit from "effect/Exit";
import {
  useCallback,
  useEffect,
  useState,
  useMemo,
  useRef,
  useLayoutEffect,
  type ReactNode,
} from "react";
import {
  AccessibilityInfo,
  Linking,
  Alert,
  AppState,
  Platform,
  Pressable,
  View,
  TextInput,
  type HostInstance,
  type ScrollView,
} from "react-native";
import { AppText as Text } from "../../components/AppText";
import { ScreenScrollView } from "../../components/ScreenScrollView";
import { runtime } from "../../lib/runtime";
import {
  boardCardDestination,
  isPreviousRoute,
  needsYouDestination,
} from "../../lib/adaptive-navigation";
import { uuidv4 } from "../../lib/uuid";
import { useAtomCommand } from "../../state/use-atom-command";
import { openPortableThreadChat } from "../../state/threads";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { managedRelaySessionAtom } from "@t3tools/client-runtime/relay";
import { hasCloudPublicConfig, resolveRelayClerkTokenOptions } from "../cloud/publicConfig";
import { SettingsScreen } from "./components/SettingsScreen";
import { SettingsSection } from "./components/SettingsSection";
import { SettingsActionRow } from "./components/SettingsActionRow";
import { SettingsRow } from "./components/SettingsRow";
import { BoardSignIn } from "../boards/BoardSignIn";
import { ReviewRouteChoice, useReviewRoute } from "../boards/ReviewRouteChoice";
import { issueLine, useBoardJobCardIssue } from "../boards/useBoardJobCard";

type Client = ManagedRelayTenancy.ManagedRelayTenancyClient["Service"];

type StepProgress = NonNullable<WorkflowJobProgress["steps"]>[number];

/** Picks the newest generation, as `workflowStepState` does. */
function latestStepProgress(steps: ReadonlyArray<StepProgress> | undefined, stepId: string) {
  let latest: StepProgress | undefined;
  for (const entry of steps ?? [])
    if (entry.stepId === stepId && (!latest || entry.generation > latest.generation))
      latest = entry;
  return latest;
}

function RunDetailsDisclosure({
  label,
  expandedLabel,
  icon,
  children,
}: {
  label: string;
  expandedLabel?: string;
  icon: "ellipsis" | "text.alignleft" | "clock";
  children: ReactNode;
}) {
  const [expanded, setExpanded] = useState(false);
  return (
    <SettingsSection>
      <Pressable
        accessibilityRole="button"
        accessibilityState={{ expanded }}
        className="min-h-11 flex-row items-center gap-3 px-4 py-2"
        onPress={() => setExpanded((open) => !open)}
      >
        <SymbolView name={icon} size={18} tintColorClassName="accent-foreground-muted" />
        <Text className="flex-1 text-foreground">
          {expanded && expandedLabel ? expandedLabel : label}
        </Text>
        <SymbolView
          name={expanded ? "chevron.up" : "chevron.down"}
          size={14}
          tintColorClassName="accent-foreground-muted"
        />
      </Pressable>
      {expanded ? <View className="border-t border-outline">{children}</View> : null}
    </SettingsSection>
  );
}

type Props = StaticScreenProps<
  | {
      repositoryId?: string;
      jobId?: string;
    }
  | undefined
>;
export function WorkflowJobsScreen(props: Props) {
  const navigation = useNavigation();
  return hasCloudPublicConfig() ? (
    <ConfiguredWorkflowJobsScreen {...props} />
  ) : (
    <SettingsScreen title="Workflow job">
      <ErrorBanner
        title="Workflows unavailable"
        message="Launchpad Connect is not configured."
        tone="warning"
      >
        <MaterialButton label="Back to settings" onPress={() => navigation.goBack()} />
      </ErrorBanner>
    </SettingsScreen>
  );
}

function ConfiguredWorkflowJobsScreen(props: Props) {
  const { userId } = useAuth({ treatPendingAsSignedOut: false });
  return (
    <WorkflowJobsContent
      key={
        (userId ?? "signed-out") +
        ":" +
        (props.route.params?.repositoryId ?? "") +
        ":" +
        (props.route.params?.jobId ?? "")
      }
      {...props}
    />
  );
}

function WorkflowJobsContent(props: Props) {
  const { getToken, isSignedIn, userId } = useAuth({ treatPendingAsSignedOut: false });
  const latestGetToken = useRef(getToken);
  useLayoutEffect(() => {
    latestGetToken.current = getToken;
  }, [getToken]);
  const navigation = useNavigation();
  const openPortableResult = useAtomCommand(openPortableThreadChat, { reportFailure: false });
  const focused = useIsFocused();
  const linkedRepositoryId = props.route.params?.repositoryId;
  const selectedJobId = (linkedRepositoryId && props.route.params?.jobId) || null;
  const [membership, setMembership] = useState<RelayOrganizationMembership | null>(null);
  const [selectedRepository, setSelectedRepository] = useState<RelayRepositorySummary | null>(null);
  const drafts = useAtomValue(workflowDraftAtom);
  const workflowAccountReady = !!userId && drafts.accountId === userId;
  const reads = useAtomValue(workflowJobReadAtom);
  const organizationId = selectedRepository?.repository.organizationId;
  const repositoryId = selectedRepository?.repository.repositoryId;
  const scope: WorkflowScope | null = useMemo(
    () =>
      userId && organizationId && repositoryId
        ? { accountId: userId, organizationId, repositoryId }
        : null,
    [userId, organizationId, repositoryId],
  );
  const jobKey = scope && selectedJobId ? workflowSessionKey(scope, selectedJobId) : "";
  const resultRequest = useRef<{ key: string; liveAttempt: string } | null>(null);
  const [openingResult, setOpeningResult] = useState<string | null>(null);
  useLayoutEffect(() => {
    return () => {
      if (resultRequest.current?.key !== jobKey) return;
      resultRequest.current = null;
      setOpeningResult(null);
    };
  }, [jobKey]);
  const read = reads.jobs[jobKey] ?? emptyWorkflowJobRead;
  const reviewApproval = workflowReviewApprovalState(drafts.reviews[jobKey], read);
  const checkingReturnedReview = reviewApproval === "checking";
  const selectedJob = read.job;
  const resultSaveRetryPending = selectedJob?.resultSaveRetryPending === true;
  const savingStep = selectedJob?.workflow?.definition.steps.find(
    (step) => step.id === selectedJob.progress?.resultSaving?.stepId,
  );
  // A Conversation turn's save leads to the agent's reply, not to the next step.
  const savingConversationTurn = savingStep?.kind === "agent" && !!savingStep.conversation;
  const agentActivity = workflowAgentActivityView(selectedJob);
  const liveThreadId = workflowVmConversationThreadId(selectedJob);
  const liveAttempt =
    focused && !read.error && liveThreadId && selectedJob?.progress
      ? JSON.stringify([
          jobKey,
          liveThreadId,
          selectedJob.progress.stepId,
          selectedJob.progress.generation,
          selectedJob.progress.agentRetryAttempt,
          selectedJob.progress.round,
        ])
      : null;
  useLayoutEffect(() => {
    if (!liveAttempt) return;
    const discard = () => {
      if (resultRequest.current?.liveAttempt !== liveAttempt) return;
      resultRequest.current = null;
      setOpeningResult(null);
    };
    const subscription = AppState.addEventListener("change", (state) => {
      if (state !== "active") discard();
    });
    return () => {
      subscription.remove();
      discard();
    };
  }, [liveAttempt]);
  const publicationOutcome =
    selectedJob?.status === "cancelled" && selectedJob.runtime?.kind === "vm"
      ? selectedJob.publicationOutcome
      : undefined;
  const publishedBranchUrl = publicationOutcome?.branchUrl;
  const publishedPullRequestUrl =
    publicationOutcome?.pullRequestUrl ?? selectedJob?.progress?.pullRequestUrl;
  const manualState = workflowManualControlState(selectedJob);
  const vmRecovery = manualState.recovery;
  const approvalPending = workflowApprovalPending(selectedJob);
  const actionState = workflowActionState(selectedJob);
  const detail = selectedJob?.detail ?? selectedJob?.progress?.detail ?? actionState.action?.detail;
  const terminal = !!selectedJob && isTerminalWorkflowJob(selectedJob.status);
  const responseDrafts = drafts.responses[jobKey] ?? {};
  const runScrollRef = useRef<ScrollView & { getInnerViewRef?: () => HostInstance | null }>(null);
  const checkReviewVisibility = useRef<(() => void) | null>(null);
  const reviewViewport = useMemo(
    () => ({ scroll: runScrollRef, check: checkReviewVisibility }),
    [],
  );
  const checkReviewViewport = useCallback(() => checkReviewVisibility.current?.(), []);
  const feedbackInputRef = useRef<TextInput>(null);
  const feedbackFocusRequest = useRef<{ key: string } | null>(null);
  const [feedbackView, setFeedbackView] = useState<{ key: string; open: boolean } | null>(null);
  const [inspectedReview, setInspectedReview] = useState<{ key: string; visit: string } | null>(
    null,
  );
  const checkpoint = selectedJob?.progress?.checkpoint;
  const feedbackKey = `${jobKey}:${checkpoint?.checkpointId ?? ""}`;
  const [savedTarget, setSavedTarget] = useState<{ key: string; current: boolean } | null>(null);
  const onCurrentTargetChange = useCallback(
    (current: boolean) => setSavedTarget({ key: feedbackKey, current }),
    [feedbackKey],
  );
  const reviewingCurrentResult = savedTarget?.key === feedbackKey && savedTarget.current;
  const conversationQuestion =
    checkpoint?.kind === "input" && checkpoint.result ? checkpoint : null;
  const [conversationChoice, setConversationChoice] = useState<{
    key: string;
    index: number;
  } | null>(null);
  // The agent's recommendation starts selected.
  const conversationSelection =
    conversationChoice?.key === feedbackKey
      ? conversationChoice.index
      : (conversationQuestion?.recommended ?? null);
  const feedbackOpen =
    feedbackView?.key === feedbackKey
      ? feedbackView.open
      : !!(checkpoint && responseDrafts[checkpoint.checkpointId]);
  const setResponseDrafts = (
    update: (previous: Record<string, string>) => Record<string, string>,
  ) => {
    if (!scope) return;
    updateWorkflowDrafts(appAtomRegistry, scope.accountId, (state) => ({
      ...state,
      responses: { ...state.responses, [jobKey]: update(state.responses[jobKey] ?? {}) },
    }));
  };
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [catalogRefresh, setCatalogRefresh] = useState(0);
  const [catalogRead, setCatalogRead] = useState<
    { status: "loading" | "loaded" } | { status: "error"; message: string }
  >({ status: "loading" });
  const refreshRepositories = () => {
    setCatalogRead({ status: "loading" });
    setCatalogRefresh((version) => version + 1);
    setError(null);
  };
  const call = useCallback(
    async <A,>(
      operation: (
        client: Client,
        clerkToken: string,
      ) => Effect.Effect<A, ManagedRelay.ManagedRelayClientError>,
    ) => {
      const token = await latestGetToken.current(resolveRelayClerkTokenOptions());
      if (!token || appAtomRegistry.get(workflowDraftAtom).accountId !== userId)
        throw new Error("Sign in to Launchpad to view repository jobs.");
      const result = await runtime.runPromiseExit(
        ManagedRelayTenancy.ManagedRelayTenancyClient.pipe(
          Effect.flatMap((client) => operation(client, token)),
        ),
      );
      if (Exit.isFailure(result)) throw Cause.squash(result.cause);
      return result.value;
    },
    [userId],
  );
  const reviewRoute = useReviewRoute(
    call,
    repositoryId,
    selectedJob,
    !!checkpoint && checkpoint.kind !== "input",
  );
  const boardOrigin = selectedJob?.origin?.kind === "board" ? selectedJob.origin : null;
  const boardIssue = useBoardJobCardIssue(call, repositoryId, boardOrigin?.cardId);
  const boardIssueLine = issueLine(
    boardIssue?.identifier || selectedJob?.board?.issueKey,
    boardIssue?.title,
  );
  const perform = async (operation: () => Promise<void>) => {
    setBusy(true);
    setError(null);
    try {
      await operation();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "The job request failed. Try refreshing.");
    } finally {
      setBusy(false);
    }
  };
  useEffect(() => {
    if (!isSignedIn || !workflowAccountReady || !selectedJobId) return;
    let disposed = false;
    void Promise.all([
      call((client, clerkToken) => client.listRepositories({ clerkToken })),
      call((client, clerkToken) => client.getOrganization({ clerkToken })),
    ]).then(
      ([entries, member]) => {
        if (!disposed) {
          setMembership(member);
          setCatalogRead({ status: "loaded" });
          const requested = entries.find(
            (entry) => entry.repository.repositoryId === linkedRepositoryId,
          );
          if (requested) setSelectedRepository(requested);
          else setError("This repository is unavailable or you no longer have access.");
        }
      },
      (cause) => {
        if (!disposed)
          setCatalogRead({
            status: "error",
            message:
              cause instanceof Error ? cause.message : "Check your connection and try again.",
          });
      },
    );
    return () => {
      disposed = true;
    };
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- An explicit recovery action increments catalogRefresh to retry this external read.
  }, [isSignedIn, workflowAccountReady, call, linkedRepositoryId, selectedJobId, catalogRefresh]);
  const refreshJob = useCallback(async () => {
    if (!scope || !selectedJobId) return;
    const request = beginWorkflowJobRequest(appAtomRegistry, scope, selectedJobId);
    if (!request) return;
    try {
      settleWorkflowJobRequest(
        appAtomRegistry,
        request,
        await call((client, token) =>
          client.getWorkflowJob({
            clerkToken: token,
            repositoryId: scope.repositoryId,
            jobId: selectedJobId,
          }),
        ),
      );
    } catch (cause) {
      settleWorkflowJobRequest(
        appAtomRegistry,
        request,
        cause instanceof Error ? cause.message : "Could not refresh this run.",
        workflowJobAccessLost(cause),
      );
    }
  }, [call, scope, selectedJobId]);
  useLayoutEffect(() => {
    if (scope && selectedJobId && focused) {
      activateWorkflowJobView(appAtomRegistry, scope, selectedJobId);
      requireFreshWorkflowReviewRead(appAtomRegistry, scope, selectedJobId);
    }
  }, [scope, selectedJobId, focused]);
  useLayoutEffect(() => {
    if (!scope || !selectedJobId) return;
    clearWorkflowActionError(appAtomRegistry, scope, selectedJobId);
    return () => clearWorkflowActionError(appAtomRegistry, scope, selectedJobId);
  }, [scope, selectedJobId]);
  useEffect(() => {
    if (!scope || !selectedJobId || read.mutation || !focused) return;
    void refreshJob();
    if (
      terminal &&
      selectedJob?.progress?.resultSaving?.state !== "saving" &&
      !resultSaveRetryPending
    )
      return;
    const timer = setInterval(() => {
      if (AppState.currentState === "active") void refreshJob();
    }, 5000);
    const subscription = AppState.addEventListener("change", (state) => {
      requireFreshWorkflowReviewRead(appAtomRegistry, scope, selectedJobId);
      if (state === "active") {
        checkReviewViewport();
        void refreshJob();
      }
    });
    return () => {
      clearInterval(timer);
      subscription.remove();
      invalidateWorkflowJobRead(appAtomRegistry, scope, selectedJobId);
    };
  }, [
    checkReviewViewport,
    refreshJob,
    terminal,
    selectedJob?.progress?.resultSaving?.state,
    resultSaveRetryPending,
    read.mutation,
    scope,
    selectedJobId,
    focused,
  ]);
  const canConfigure = membership?.role === "admin" || selectedRepository?.role === "maintainer";
  const viewerControls = workflowViewerControls(selectedJob, canConfigure);
  const canWrite =
    workflowCanWriteCheckpoint(selectedJob, canConfigure) &&
    !read.error &&
    !read.mutation &&
    !busy &&
    focused &&
    reviewingCurrentResult;
  const composingFeedback = canWrite && selectedJob?.status === "awaiting_review" && feedbackOpen;
  const composerOpen = canWrite && (checkpoint?.kind === "input" || composingFeedback);
  const activeComposer = useRef<string | null>(null);
  useLayoutEffect(() => {
    activeComposer.current = composerOpen ? feedbackKey : null;
    return () => {
      activeComposer.current = null;
    };
  }, [composerOpen, feedbackKey]);
  const retainedDrafts = Object.entries(responseDrafts).filter(
    ([id, text]) => (id !== checkpoint?.checkpointId || !canWrite) && !!text.trim(),
  );
  useLayoutEffect(() => {
    if (
      !focused ||
      !composingFeedback ||
      busy ||
      manualState.checkpointBlocked ||
      feedbackFocusRequest.current?.key !== feedbackKey
    ) {
      feedbackFocusRequest.current = null;
    }
  }, [focused, composingFeedback, busy, manualState.checkpointBlocked, feedbackKey]);
  const focusFeedbackInput = () => {
    const request = feedbackFocusRequest.current;
    const input = feedbackInputRef.current;
    const scroll = runScrollRef.current;
    if (request?.key !== feedbackKey || !input || !scroll) return;
    const focusAt = (y: number) => {
      if (feedbackFocusRequest.current !== request || feedbackInputRef.current !== input) return;
      feedbackFocusRequest.current = null;
      scroll.scrollTo({ y: Math.max(0, y - 16), animated: false });
      input.focus();
      AccessibilityInfo.sendAccessibilityEvent(input, "focus");
    };
    const content = scroll.getInnerViewRef?.();
    if (content)
      input.measureLayout(
        content,
        (_x, y) => focusAt(y),
        () => focusAt(0),
      );
    else focusAt(0);
  };
  const completed = selectedJob?.status === "done";
  const issue = selectedJob?.issueSnapshot ?? selectedJob?.event;
  const running = selectedJob?.status === "running";
  const needsInput = selectedJob?.status === "awaiting_input";
  const needsReview = selectedJob?.status === "awaiting_review";
  const vm = selectedJob?.runtime?.kind === "vm";
  const steps = selectedJob?.workflow?.definition.steps;
  const stepIndex =
    steps?.findIndex((step) => step.id === (checkpoint?.stepId ?? selectedJob?.progress?.stepId)) ??
    -1;
  const step = steps?.[stepIndex];
  const nextStep = running && stepIndex >= 0 ? steps?.[stepIndex + 1] : undefined;
  const manualHold =
    selectedJob?.status === "paused" && selectedJob.progress?.manualPause?.state === "paused";
  const pausedBeforeStep = manualHold && manualState.status === "waiting_capacity" && !checkpoint;
  const reviewKey =
    checkpoint && checkpoint.kind !== "input"
      ? JSON.stringify([
          jobKey,
          selectedJob?.progress?.threadId,
          checkpoint.checkpointId,
          checkpoint.turnId,
          checkpoint.checkpointRef,
          checkpoint.checkpointTurnCount,
        ])
      : null;
  const inspectReviewVisit =
    needsReview && inspectedReview?.key === reviewKey ? inspectedReview.visit : null;
  const canResume = canConfigure && manualState.canResume;
  const canPause = canConfigure && manualState.canPause;
  const canCancel = viewerControls.canCancel && !terminal;
  const cancelling = selectedJob?.status === "cancelling";
  const retryCancellation =
    selectedJob?.progress?.retryableCancellation && !manualState.responsePending;
  const confirmationPending =
    approvalPending || manualState.responsePending || !!selectedJob?.pendingManualControl;
  const reviewChanged = reviewApproval === "inspect";
  const respond = (
    operation:
      | "approve"
      | "input"
      | "finish"
      | "request_changes"
      | "cancel"
      | "retry_action"
      | "retry_saving"
      | "retry_preparation"
      | "retry_cancellation"
      | "pause"
      | "resume",
  ) =>
    void perform(async () => {
      if (
        !selectedJob ||
        !selectedRepository ||
        !scope ||
        (manualState.responsePending && operation !== "cancel")
      )
        return;
      const currentRead =
        appAtomRegistry.get(workflowJobReadAtom).jobs[jobKey] ?? emptyWorkflowJobRead;
      if (
        operation === "retry_saving" &&
        (!canConfigure ||
          currentRead.job !== selectedJob ||
          resultSaveRetryPending ||
          !selectedJob.progress?.resultSaving?.retryable)
      )
        return;
      const checkpoint = selectedJob.progress?.checkpoint;
      const currentDrafts = appAtomRegistry.get(workflowDraftAtom);
      const currentReview = currentDrafts.reviews[jobKey];
      const currentAnswer = checkpoint
        ? (currentDrafts.responses[jobKey]?.[checkpoint.checkpointId] ?? "")
        : "";
      const conversation = checkpoint?.kind === "input" && checkpoint.result ? checkpoint : null;
      const conversationAnswer = conversation
        ? workflowConversationAnswer(conversation, conversationSelection, currentAnswer)
        : null;
      if (
        (operation === "approve" &&
          (!viewerControls.canApprove ||
            reviewRoute?.loading ||
            currentRead.job !== selectedJob ||
            workflowReviewApprovalState(currentReview, currentRead) !== "allowed")) ||
        ((operation === "input" || operation === "finish" || operation === "request_changes") &&
          (!canWrite ||
            activeComposer.current !== feedbackKey ||
            currentRead.job !== selectedJob ||
            currentRead.error ||
            currentRead.mutation ||
            (operation !== "request_changes") !== (checkpoint?.kind === "input"))) ||
        (operation === "request_changes" && !currentAnswer.trim()) ||
        (operation === "input" &&
          (conversation
            ? !conversationAnswer ||
              !("text" in conversationAnswer) ||
              workflowConversationAtLimit(selectedJob.progress)
            : !currentAnswer.trim())) ||
        (operation === "finish" && !conversation) ||
        ((operation === "cancel" || operation === "retry_cancellation") &&
          !viewerControls.canCancel)
      )
        return;
      if (
        ["approve", "input", "finish", "request_changes"].includes(operation) &&
        (!checkpoint || manualState.checkpointBlocked)
      )
        return;
      const request = beginWorkflowJobRequest(appAtomRegistry, scope, selectedJob.jobId, uuidv4());
      if (!request) return;
      let intent = appAtomRegistry.get(workflowDraftAtom).manual[jobKey];
      if (operation === "pause" || operation === "resume") {
        intent = workflowManualSubmission(intent ?? null, selectedJob, operation, uuidv4);
        updateWorkflowDrafts(appAtomRegistry, scope.accountId, (state) => ({
          ...state,
          manual: { ...state.manual, [jobKey]: intent! },
        }));
      }
      const skills =
        operation === "request_changes" && checkpoint
          ? currentDrafts.responseContexts?.[jobKey]?.[checkpoint.checkpointId]?.organizationSkills
          : undefined;
      const payload =
        operation === "retry_saving"
          ? {
              operation,
              publicationId: selectedJob.progress!.resultSaving!.publicationId,
              expectedRevision: selectedJob.progress!.revision,
            }
          : operation === "pause" || operation === "resume"
            ? intent!.control
            : operation === "finish"
              ? {
                  operation: "input" as const,
                  checkpointId: checkpoint!.checkpointId,
                  expectedRevision: selectedJob.progress!.revision,
                  finish: true as const,
                }
              : operation === "input"
                ? {
                    operation,
                    checkpointId: checkpoint!.checkpointId,
                    expectedRevision: selectedJob.progress!.revision,
                    // Own text goes as drafted so its acknowledgement clears the draft; the
                    // relay trims it. Without own text, a Conversation sends the chosen option.
                    text:
                      !currentAnswer.trim() && conversationAnswer && "text" in conversationAnswer
                        ? conversationAnswer.text
                        : currentAnswer,
                  }
                : operation === "request_changes"
                  ? {
                      operation,
                      checkpointId: checkpoint!.checkpointId,
                      expectedRevision: selectedJob.progress!.revision,
                      text: currentAnswer,
                      ...(skills?.length ? { organizationSkills: skills } : {}),
                    }
                  : operation === "approve"
                    ? ({
                        operation,
                        checkpointId: checkpoint!.checkpointId,
                        expectedRevision: selectedJob.progress!.revision,
                        ...(reviewRoute?.selected ? { routeStageId: reviewRoute.selected } : {}),
                      } as const)
                    : operation === "retry_action"
                      ? {
                          operation,
                          actionId: actionState.action!.actionId,
                          expectedRevision: selectedJob.progress!.revision,
                        }
                      : operation === "retry_preparation" || operation === "retry_cancellation"
                        ? { operation, expectedRevision: selectedJob.progress!.revision }
                        : { operation };
      const submitted = {
        checkpointId: checkpoint?.checkpointId ?? null,
        operation: payload.operation,
        userId,
        text: "text" in payload ? (payload.text ?? null) : null,
        ...(skills?.length ? { organizationSkills: skills } : {}),
      };
      recordWorkflowResponse(appAtomRegistry, scope, selectedJob.jobId, submitted);
      try {
        const next = await call((client, clerkToken) =>
          client.respondToWorkflowJob({
            clerkToken,
            repositoryId: selectedRepository.repository.repositoryId,
            jobId: selectedJob.jobId,
            payload,
          }),
        );
        settleWorkflowJobRequest(appAtomRegistry, request, next);
      } catch (cause) {
        settleWorkflowJobRequest(
          appAtomRegistry,
          request,
          cause instanceof Error ? cause.message : "Could not confirm response.",
        );
      }
    });
  const openConversation = async () => {
    const progress = selectedJob?.progress;
    if (
      !progress ||
      progress.hasThread === false ||
      selectedJob.runtime?.kind !== "vm" ||
      !scope ||
      !liveAttempt ||
      resultRequest.current
    )
      return;
    const currentTarget = () => {
      const current = appAtomRegistry.get(workflowJobReadAtom);
      const latest = current.jobs[jobKey]?.job?.progress;
      return (
        AppState.currentState === "active" &&
        current.activeKey === jobKey &&
        current.accountId === scope.accountId &&
        !current.jobs[jobKey]?.error &&
        workflowVmConversationThreadId(current.jobs[jobKey]?.job) === progress.threadId &&
        latest?.stepId === progress.stepId &&
        latest?.generation === progress.generation &&
        latest?.agentRetryAttempt === progress.agentRetryAttempt &&
        latest?.round === progress.round
      );
    };
    if (!currentTarget()) return;
    const request = { key: jobKey, liveAttempt };
    resultRequest.current = request;
    setOpeningResult(jobKey);
    setError(null);
    const session = appAtomRegistry.get(managedRelaySessionAtom);
    try {
      const result = await openPortableResult({
        threadId: progress.threadId,
        title: selectedJob.workflow?.definition.name ?? "Workflow result",
        workflowResult: { ...scope, jobId: selectedJob.jobId },
      });
      if (
        resultRequest.current !== request ||
        appAtomRegistry.get(managedRelaySessionAtom) !== session ||
        !currentTarget()
      )
        return;
      if (result._tag === "Failure") throw squashAtomCommandFailure(result);
      const { environmentId, threadId, workflowVmGeneration } = result.value;
      if (threadId !== progress.threadId || workflowVmGeneration === undefined)
        throw new Error("The Agent conversation changed. Refresh the run and try again.");
      navigation.navigate("Thread", {
        environmentId,
        threadId,
        workflowOrigin: {
          ...scope,
          jobId: selectedJob.jobId,
          threadId,
          workflowVmResultReader: true as const,
        },
      });
    } catch (cause) {
      if (
        resultRequest.current === request &&
        appAtomRegistry.get(managedRelaySessionAtom) === session &&
        currentTarget()
      )
        setError(cause instanceof Error ? cause.message : "Could not open this result. Try again.");
    } finally {
      if (resultRequest.current === request) {
        resultRequest.current = null;
        setOpeningResult(null);
      }
    }
  };
  const requestError = error ? (
    <View className={selectedJob ? "mx-5 mb-3" : "mb-3"}>
      <ErrorBanner title="Workflow request failed" message={error}>
        <MaterialButton
          label={scope ? "Refresh run" : "Retry"}
          disabled={busy || read.reading}
          onPress={() => {
            setError(null);
            if (scope) void refreshJob();
            else refreshRepositories();
          }}
        />
        <MaterialButton label="Dismiss" tone="text" onPress={() => setError(null)} />
      </ErrorBanner>
    </View>
  ) : null;
  return (
    <SettingsScreen title="Workflow job">
      {requestError}
      {read.error && selectedJob ? (
        <View className="mx-5 mb-3">
          <ErrorBanner
            title="Could not refresh this run"
            message={`${read.error} Showing the last acknowledged state.`}
          >
            <MaterialButton
              label="Retry refresh"
              disabled={read.reading}
              onPress={() => void refreshJob()}
            />
          </ErrorBanner>
        </View>
      ) : null}
      {read.actionError && selectedJob ? (
        <View className="mx-5 mb-3">
          <ErrorBanner title="Workflow request failed" message={read.actionError.message} />
        </View>
      ) : null}
      {!isSignedIn ? (
        <BoardSignIn message="Sign in to Launchpad to see this job." />
      ) : !selectedJobId ? (
        <SettingsSection title="Workflow jobs">
          <Text className="p-4 text-foreground-muted">
            Jobs open from board cards. Cards that need you are listed in Needs you.
          </Text>
          <SettingsActionRow
            icon="exclamationmark.circle"
            label="Open Needs you"
            onPress={() => navigation.navigate("SettingsSheet", needsYouDestination())}
          />
        </SettingsSection>
      ) : selectedJob ? (
        <ScreenScrollView
          key={jobKey}
          ref={runScrollRef}
          className="flex-1"
          contentContainerClassName="gap-3 px-5 pt-2 pb-8"
          contentInsetAdjustmentBehavior="automatic"
          automaticallyAdjustKeyboardInsets={Platform.OS === "ios"}
          keyboardDismissMode={Platform.OS === "ios" ? "interactive" : "on-drag"}
          keyboardShouldPersistTaps="handled"
          nestedScrollEnabled
          onLayout={checkReviewViewport}
          onContentSizeChange={checkReviewViewport}
          onScroll={checkReviewViewport}
          onScrollEndDrag={checkReviewViewport}
          onMomentumScrollEnd={checkReviewViewport}
          scrollEventThrottle={64}
        >
          <View className="gap-2 px-1">
            <Text accessibilityRole="header" className="text-2xl font-t3-bold text-foreground">
              {selectedJob.workflow?.definition.name ?? "Workflow job"}
            </Text>
            <Text numberOfLines={2} className="text-foreground">
              {(selectedJob.origin?.kind === "automation" || boardOrigin) && issue
                ? `${issue.identifier}: ${issue.title}`
                : boardOrigin && boardIssueLine
                  ? boardIssueLine
                  : selectedJob.instruction}
            </Text>
            <View className="flex-row flex-wrap items-center gap-x-3 gap-y-1">
              {selectedJob.vmAdmission || vm ? (
                <View className="min-w-0 shrink flex-row items-center gap-1.5">
                  <SymbolView name="cloud" size={14} tintColorClassName="accent-foreground-muted" />
                  <Text className="shrink text-xs text-foreground-muted">Workflow VM</Text>
                </View>
              ) : null}
              <Text className="text-xs text-foreground-muted">
                Submitted {new Date(selectedJob.createdAt).toLocaleString()}
              </Text>
            </View>
          </View>
          {boardOrigin ? (
            <SettingsSection>
              <SettingsRow
                icon="ticket"
                label="Open card"
                value={boardIssue?.identifier || selectedJob.board?.issueKey}
                valuePosition="trailing"
                onPress={() => {
                  const card = {
                    repositoryId: boardOrigin.repositoryId,
                    cardId: boardOrigin.cardId,
                  };
                  if (isPreviousRoute(navigation.getState(), "SettingsBoardCard", card))
                    navigation.goBack();
                  else
                    navigation.navigate(
                      "SettingsSheet",
                      boardCardDestination(card.repositoryId, card.cardId),
                    );
                }}
              />
            </SettingsSection>
          ) : null}
          <SettingsSection {...(terminal ? { title: "Result" } : {})}>
            <View className="gap-2 p-4">
              <View className="flex-row flex-wrap items-center justify-between gap-x-3 gap-y-1">
                <StatusPill
                  label={workflowStatusLabel(selectedJob.status)}
                  pillClassName={
                    needsInput || needsReview ? "bg-warning" : running ? "bg-update" : "bg-card"
                  }
                  textClassName={
                    needsInput || needsReview
                      ? "text-warning-foreground"
                      : running
                        ? "text-update-foreground"
                        : "text-foreground"
                  }
                />
                {!terminal && step && steps ? (
                  <Text className="text-xs text-foreground-muted">
                    {pausedBeforeStep ? "Next step" : "Step"} {stepIndex + 1} of {steps.length}
                  </Text>
                ) : null}
              </View>
              {!terminal && step && step.title !== selectedJob.workflow?.definition.name ? (
                <Text accessibilityRole="header" className="text-lg font-t3-bold text-foreground">
                  {step.title}
                </Text>
              ) : null}
              {nextStep ? (
                <Text className="text-sm text-foreground-muted">Up next is {nextStep.title}.</Text>
              ) : null}
              {selectedJob.status === "queued" && !selectedJob.vmAdmission ? (
                <Text className="text-foreground-muted">
                  Waiting for an execution target. No steps have started.
                </Text>
              ) : null}
              {vmRecovery && (!cancelling || vmRecovery.warning) ? (
                vmRecovery.warning ? (
                  <ErrorBanner
                    title={vmRecovery.title}
                    message={vmRecovery.message}
                    tone="warning"
                  />
                ) : (
                  <View accessibilityLiveRegion="polite" className="gap-1">
                    <Text className="font-t3-medium text-sm text-foreground">
                      {vmRecovery.title}
                    </Text>
                    <Text className="text-sm text-foreground-muted">{vmRecovery.message}</Text>
                  </View>
                )
              ) : manualHold && !confirmationPending ? (
                <Text className="text-sm text-foreground-muted">
                  Setup and previews remain running.
                </Text>
              ) : manualState.message && confirmationPending ? (
                <Text className="text-foreground-muted">{manualState.message}</Text>
              ) : manualState.message ? (
                <ErrorBanner
                  title="Run needs attention"
                  message={manualState.message}
                  tone="warning"
                />
              ) : null}
              {selectedJob.status === "failed" ? (
                <ErrorBanner
                  title="Run failed"
                  message={
                    detail ??
                    "This run stopped before completing. Inspect the agent result for details."
                  }
                />
              ) : detail &&
                detail !== vmRecovery?.message &&
                !(pausedBeforeStep && detail === "Waiting for executor capacity.") ? (
                <Text className="text-foreground-muted">{detail}</Text>
              ) : null}
              {canResume ? (
                <MaterialButton
                  tone={selectedJob.status === "paused" ? "primary" : "secondary"}
                  fullWidth
                  label="Resume workflow"
                  disabled={busy}
                  onPress={() => respond("resume")}
                />
              ) : null}
              {agentActivity ? (
                <View className="gap-2">
                  {agentActivity.message ? (
                    <Text selectable numberOfLines={4} className="text-foreground">
                      {agentActivity.message}
                    </Text>
                  ) : null}
                  {agentActivity.tool ? (
                    <Text className="text-sm font-t3-medium text-foreground">
                      {agentActivity.tool}
                    </Text>
                  ) : null}
                  {!agentActivity.message && !agentActivity.tool && !agentActivity.updatedAt ? (
                    <Text className="text-sm text-foreground-muted">
                      {agentActivity.available
                        ? "Waiting for the Agent’s first update."
                        : "Live activity is unavailable."}
                    </Text>
                  ) : null}
                  {agentActivity.updatedAt ? (
                    <Text className="text-xs text-foreground-muted">
                      {workflowActivityTimeLabel(agentActivity.updatedAt)}
                    </Text>
                  ) : null}
                </View>
              ) : null}
              {liveThreadId ? (
                <MaterialButton
                  tone="secondary"
                  fullWidth
                  label="Open conversation"
                  disabled={busy || !!read.error || openingResult === jobKey}
                  onPress={() => void openConversation()}
                />
              ) : null}
              {vm && needsReview && reviewKey && !composingFeedback && reviewChanged ? (
                <MaterialButton
                  tone="primary"
                  fullWidth
                  label="Inspect saved diff"
                  onPress={() => setInspectedReview({ key: reviewKey, visit: uuidv4() })}
                />
              ) : null}
            </View>
            {scope && vm ? (
              <SavedWorkflowResults
                key={`${scope.accountId}:${scope.repositoryId}:${selectedJob.jobId}`}
                scope={scope}
                job={selectedJob}
                call={call}
                refresh={refreshJob}
                canConfigure={canConfigure}
                inspectReviewVisit={inspectReviewVisit}
                reviewViewport={reviewViewport}
                focused={focused}
                onCurrentTargetChange={onCurrentTargetChange}
              />
            ) : null}
            {needsInput && conversationQuestion ? (
              <WorkflowConversationQuestion
                key={feedbackKey}
                checkpoint={conversationQuestion}
                stepTitle={step?.title}
                round={selectedJob.progress?.round ?? 0}
                atLimit={workflowConversationAtLimit(selectedJob.progress)}
                canAnswer={composerOpen}
                selected={conversationSelection}
                text={responseDrafts[conversationQuestion.checkpointId] ?? ""}
                onSelect={(index) => {
                  setConversationChoice({ key: feedbackKey, index });
                  // A chosen option replaces own text, as in thread questions.
                  if (responseDrafts[conversationQuestion.checkpointId] !== undefined)
                    setResponseDrafts((previous) => {
                      const next = { ...previous };
                      delete next[conversationQuestion.checkpointId];
                      return next;
                    });
                }}
                onChangeText={(text) =>
                  setResponseDrafts((previous) => ({
                    ...previous,
                    [conversationQuestion.checkpointId]: text,
                  }))
                }
                onAnswer={() => respond("input")}
                onFinish={() => respond("finish")}
              />
            ) : needsInput && checkpoint?.kind === "input" ? (
              <Text className="px-4 pb-2 text-foreground">{checkpoint.question}</Text>
            ) : null}
            {checkpoint && composerOpen && !conversationQuestion ? (
              <View className="gap-2 px-4 pb-4">
                {manualState.status === "awaiting_review" ? (
                  <Text accessibilityRole="header" className="font-t3-medium text-foreground">
                    Request changes
                  </Text>
                ) : null}
                {needsInput ? (
                  <TextInput
                    accessibilityLabel="Checkpoint answer"
                    multiline
                    maxLength={8000}
                    className="min-h-24 rounded-lg border border-outline p-3 text-foreground"
                    value={responseDrafts[checkpoint.checkpointId] ?? ""}
                    onChangeText={(text) =>
                      setResponseDrafts((previous) => ({
                        ...previous,
                        [checkpoint.checkpointId]: text,
                      }))
                    }
                  />
                ) : (
                  <WorkflowSkillFeedback
                    key={feedbackKey}
                    organizationId={scope?.organizationId}
                    ref={composingFeedback ? feedbackInputRef : undefined}
                    onLayout={composingFeedback ? focusFeedbackInput : undefined}
                    accessibilityLabel="Rework feedback"
                    multiline
                    maxLength={8000}
                    className="min-h-24 rounded-lg border border-outline p-3 text-foreground"
                    value={responseDrafts[checkpoint.checkpointId] ?? ""}
                    skills={
                      drafts.responseContexts?.[jobKey]?.[checkpoint.checkpointId]
                        ?.organizationSkills
                    }
                    onEdit={(text, skills) => {
                      if (!scope || !selectedJob) return;
                      setWorkflowResponseDraft(
                        appAtomRegistry,
                        scope,
                        selectedJob.jobId,
                        checkpoint.checkpointId,
                        text,
                        {
                          workflowName: selectedJob.workflow?.definition.name ?? null,
                          stepTitle:
                            selectedJob.workflow?.definition.steps.find(
                              (step) => step.id === checkpoint.stepId,
                            )?.title ?? null,
                          kind: "review",
                          ...(skills.length ? { organizationSkills: skills } : {}),
                        },
                      );
                    }}
                  />
                )}
                <Text className="text-xs text-foreground-muted">
                  Draft kept until acknowledged.
                </Text>
                <MaterialButton
                  tone="primary"
                  fullWidth
                  label={needsInput ? "Submit answer" : "Send feedback"}
                  disabled={!(responseDrafts[checkpoint.checkpointId] ?? "").trim()}
                  onPress={() => respond(needsInput ? "input" : "request_changes")}
                />
                {manualState.status === "awaiting_review" ? (
                  <MaterialButton
                    tone="text"
                    label="Back to review"
                    onPress={() => setFeedbackView({ key: feedbackKey, open: false })}
                  />
                ) : null}
              </View>
            ) : null}
            {canCancel && cancelling ? (
              <SettingsActionRow
                icon="arrow.clockwise"
                label={retryCancellation ? "Retry cancellation" : "Cancellation pending"}
                tone="danger"
                disabled={busy || !retryCancellation}
                onPress={() => respond("retry_cancellation")}
              />
            ) : null}
            {canConfigure && actionState.canRetry ? (
              <SettingsActionRow
                icon="arrow.clockwise"
                label="Retry publishing action"
                disabled={busy}
                onPress={() => respond("retry_action")}
              />
            ) : null}
            {canConfigure &&
            manualState.status === "paused" &&
            selectedJob.progress?.retryablePreparation ? (
              <SettingsActionRow
                icon="arrow.clockwise"
                label={
                  selectedJob.progress?.skillPreparationFailed
                    ? "Retry loading skills"
                    : "Retry preparation"
                }
                disabled={busy || manualState.checkpointBlocked}
                onPress={() => respond("retry_preparation")}
              />
            ) : null}
            {completed && selectedJob.progress?.pullRequestUrl ? (
              <View className="p-4">
                <MaterialButton
                  tone="primary"
                  label="Open pull request"
                  onPress={() => void Linking.openURL(selectedJob.progress!.pullRequestUrl!)}
                />
              </View>
            ) : null}
            {checkingReturnedReview && read.error ? (
              <SettingsActionRow
                icon="arrow.clockwise"
                label="Refresh run"
                disabled={read.reading}
                onPress={() => void refreshJob()}
              />
            ) : null}
            {checkingReturnedReview && reviewingCurrentResult && !read.error ? (
              <View className="p-4">
                <ErrorBanner
                  title="Checking the current review"
                  tone="warning"
                  message="Checking the current review…"
                />
              </View>
            ) : null}
            {selectedJob.progress?.resultSaving ? (
              <View className="p-4">
                <Text accessibilityRole="header" className="font-t3-medium text-sm text-foreground">
                  {resultSaveRetryPending
                    ? "Save retry queued"
                    : selectedJob.progress.resultSaving.state === "failed"
                      ? "Couldn’t save result"
                      : "Saving result"}
                </Text>
                <Text className="text-sm text-foreground-muted">
                  {resultSaveRetryPending
                    ? "Waiting for the execution environment to retry saving."
                    : (selectedJob.progress.resultSaving.detail ??
                      (savingConversationTurn
                        ? "The agent’s reply appears once this turn is saved."
                        : "The next step starts after this result is saved."))}
                </Text>
                {canConfigure && selectedJob.progress.resultSaving.retryable ? (
                  <SettingsActionRow
                    icon="arrow.clockwise"
                    label="Retry saving"
                    disabled={busy || resultSaveRetryPending}
                    onPress={() => respond("retry_saving")}
                  />
                ) : null}
              </View>
            ) : null}
            {!terminal &&
            !composingFeedback &&
            reviewingCurrentResult &&
            selectedJob.progress?.checkpoint &&
            viewerControls.canApprove &&
            (manualState.status === "awaiting_review" ||
              (canConfigure &&
                selectedJob.status === "finishing" &&
                selectedJob.progress?.retryableApproval)) ? (
              <>
                {reviewRoute ? (
                  <ReviewRouteChoice route={reviewRoute} disabled={busy || approvalPending} />
                ) : null}
                <SettingsActionRow
                  icon="checkmark.circle"
                  label={
                    approvalPending
                      ? "Approval pending"
                      : manualState.responsePending
                        ? "Response pending"
                        : selectedJob.progress?.retryableApproval
                          ? selectedJob.status === "finishing"
                            ? "Retry completion"
                            : "Retry approval"
                          : "Approve result"
                  }
                  disabled={
                    busy ||
                    reviewChanged ||
                    checkingReturnedReview ||
                    manualState.checkpointBlocked ||
                    approvalPending ||
                    reviewRoute?.loading
                  }
                  onPress={() => respond("approve")}
                />
              </>
            ) : null}
            {canWrite && needsReview && !composingFeedback ? (
              <SettingsActionRow
                icon="pencil"
                label="Request changes"
                disabled={busy || manualState.checkpointBlocked}
                onPress={() => {
                  feedbackFocusRequest.current = { key: feedbackKey };
                  setFeedbackView({ key: feedbackKey, open: true });
                }}
              />
            ) : null}
          </SettingsSection>
          {publicationOutcome ? (
            <SettingsSection title="GitHub publishing">
              {publicationOutcome.state === "unknown" ? (
                <ErrorBanner
                  title="Publishing outcome unknown"
                  message="Launchpad could not verify whether GitHub received the last publishing action."
                  tone="warning"
                />
              ) : null}
              {publishedBranchUrl ? (
                <SettingsRow
                  icon="link"
                  label="Published branch"
                  external
                  onPress={() => void Linking.openURL(publishedBranchUrl)}
                />
              ) : null}
              {publishedPullRequestUrl ? (
                <SettingsRow
                  icon="link"
                  label="Pull request"
                  external
                  onPress={() => void Linking.openURL(publishedPullRequestUrl)}
                />
              ) : null}
            </SettingsSection>
          ) : null}
          {canPause ||
          (canCancel && !cancelling) ||
          (!completed && !publicationOutcome && publishedPullRequestUrl) ? (
            <RunDetailsDisclosure key={jobKey + ":actions"} label="Run actions" icon="ellipsis">
              {!completed && !publicationOutcome && publishedPullRequestUrl ? (
                <SettingsRow
                  icon="link"
                  label="Pull request"
                  external
                  value={publishedPullRequestUrl}
                  onPress={() => void Linking.openURL(publishedPullRequestUrl)}
                />
              ) : null}
              {canPause ? (
                <SettingsActionRow
                  icon="pause"
                  label={
                    ["preparing", "running", "waiting_capacity"].includes(manualState.status ?? "")
                      ? "Pause after current step"
                      : "Pause workflow"
                  }
                  disabled={busy}
                  onPress={() => respond("pause")}
                />
              ) : null}
              {canCancel && !cancelling ? (
                <SettingsActionRow
                  icon="xmark.circle.fill"
                  label="Cancel run"
                  tone="danger"
                  disabled={busy}
                  onPress={() =>
                    Alert.alert(
                      "Cancel run?",
                      issue?.identifier ??
                        (boardIssueLine || selectedJob.instruction).slice(0, 140),
                      [
                        { text: "Keep run", style: "cancel" },
                        {
                          text: "Cancel run",
                          style: "destructive",
                          onPress: () => void respond("cancel"),
                        },
                      ],
                    )
                  }
                />
              ) : null}
            </RunDetailsDisclosure>
          ) : null}
          {steps ? (
            <View className="gap-2">
              <Text
                accessibilityRole="header"
                className="px-2 text-sm font-t3-medium text-foreground-muted"
              >
                Run progress
              </Text>
              <RunDetailsDisclosure
                key={jobKey + ":steps"}
                label={terminal ? "View completed workflow steps" : "View workflow steps"}
                expandedLabel="Hide workflow steps"
                icon="text.alignleft"
              >
                <View className="gap-3 p-4">
                  {workflowZones(steps).map((zone) => (
                    <View
                      key={zone[0]!.id}
                      className={
                        isAutomaticWorkflowStep(zone[0]!)
                          ? "gap-2 border-l-2 border-outline pl-3"
                          : "gap-2 border-l-2 border-amber-500/40 pl-3"
                      }
                    >
                      <Text className="text-xs text-foreground-muted">
                        {isAutomaticWorkflowStep(zone[0]!)
                          ? "Automatic work"
                          : zone[0]!.kind === "agent"
                            ? "Conversation"
                            : zone[0]!.kind === "input"
                              ? "Human input"
                              : "Human review"}
                      </Text>
                      {zone.map((step) => {
                        const endedByAgent =
                          workflowStepState(selectedJob, step.id) === "completed"
                            ? latestStepProgress(selectedJob.progress?.steps, step.id)?.endedByAgent
                            : undefined;
                        return (
                          <View
                            key={step.id}
                            className={
                              selectedJob.progress?.stepId === step.id ||
                              selectedJob.progress?.checkpoint?.stepId === step.id
                                ? isAutomaticWorkflowStep(step)
                                  ? "gap-1 rounded-lg bg-grouped-card p-2"
                                  : "gap-1 rounded-lg bg-amber-500/5 p-2"
                                : "gap-1 p-2"
                            }
                          >
                            <Text className="font-semibold text-foreground">{step.title}</Text>
                            <Text className="text-foreground-muted">
                              {endedByAgent
                                ? "Skipped · agent had no questions"
                                : workflowStepState(selectedJob, step.id) === "completed"
                                  ? "Completed"
                                  : !terminal &&
                                      (selectedJob.progress?.stepId === step.id ||
                                        checkpoint?.stepId === step.id)
                                    ? workflowStatusLabel(selectedJob.status)
                                    : workflowStepState(selectedJob, step.id) === "pending"
                                      ? "Upcoming"
                                      : workflowStatusLabel(
                                          workflowStepState(selectedJob, step.id),
                                        )}
                            </Text>
                            {endedByAgent ? (
                              <Text selectable className="text-sm text-foreground-muted">
                                “{endedByAgent.reason}”
                              </Text>
                            ) : null}
                          </View>
                        );
                      })}
                    </View>
                  ))}
                </View>
              </RunDetailsDisclosure>
            </View>
          ) : null}
          {selectedJob.progress?.responses?.length ? (
            <RunDetailsDisclosure label="Checkpoint history" icon="clock">
              {selectedJob.progress.responses.map((response) => (
                <View key={`${response.checkpointId}:${response.operation}`} className="gap-1 p-4">
                  <View className="flex-row flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
                    <Text className="shrink font-semibold text-foreground">
                      {selectedJob.workflow?.definition.steps.find(
                        (step) => step.id === response.stepId,
                      )?.title ?? response.stepId}
                    </Text>
                    <Text className="text-xs text-foreground-muted">
                      Attempt {response.generation + 1}
                    </Text>
                  </View>
                  <Text className="text-foreground">
                    {response.operation === "input" && response.text === null
                      ? "Finished planning"
                      : response.operation.replaceAll("_", " ")}
                  </Text>
                  <View className="flex-row flex-wrap justify-between gap-x-4 gap-y-1">
                    <Text className="text-xs text-foreground-muted">{response.userId}</Text>
                    <Text className="text-xs text-foreground-muted">
                      {new Date(response.createdAt).toLocaleString()}
                    </Text>
                  </View>
                  {response.text ? <Text className="text-foreground">{response.text}</Text> : null}
                </View>
              ))}
            </RunDetailsDisclosure>
          ) : null}
          {retainedDrafts.length ? (
            <SettingsSection title="Retained checkpoint drafts">
              {retainedDrafts.map(([id, text]) => (
                <View key={id} className="gap-2 p-4">
                  <Text selectable className="text-foreground">
                    {text}
                  </Text>
                  <SettingsActionRow
                    icon="trash"
                    label="Discard previous draft"
                    disabled={
                      id === checkpoint?.checkpointId &&
                      (busy || manualState.responsePending || approvalPending)
                    }
                    onPress={() =>
                      Alert.alert("Discard this draft?", "This removes the unsent response.", [
                        { text: "Keep draft", style: "cancel" },
                        {
                          text: "Discard",
                          style: "destructive",
                          onPress: () =>
                            setResponseDrafts((previous) => {
                              const next = { ...previous };
                              delete next[id];
                              return next;
                            }),
                        },
                      ])
                    }
                  />
                </View>
              ))}
            </SettingsSection>
          ) : null}
          <RunDetailsDisclosure label="Run context" icon="text.alignleft">
            <View className="gap-2 p-4">
              <WorkflowIssueDetails key={jobKey} job={selectedJob} />
              {selectedJob.origin?.kind === "automation" ? (
                <Text className="text-xs text-foreground-muted">Started by workflow</Text>
              ) : null}
            </View>
          </RunDetailsDisclosure>
          {selectedRepository ? (
            <WorkflowSourceHealth
              key={(userId ?? "") + ":" + selectedRepository.repository.repositoryId}
              repositoryId={selectedRepository.repository.repositoryId}
              focused={focused}
            />
          ) : null}
        </ScreenScrollView>
      ) : (
        <SettingsSection title="Workflow run">
          {catalogRead.status === "error" ? (
            <View className="p-4">
              <ErrorBanner title="Couldn’t load repositories" message={catalogRead.message}>
                <MaterialButton label="Retry" onPress={refreshRepositories} />
              </ErrorBanner>
            </View>
          ) : read.error ? (
            <View className="p-4">
              <ErrorBanner title="Could not load this run" message={read.error}>
                <MaterialButton
                  label="Retry loading run"
                  disabled={read.reading}
                  onPress={() => void refreshJob()}
                />
              </ErrorBanner>
            </View>
          ) : selectedRepository || catalogRead.status === "loading" ? (
            <Text className="p-4 text-foreground-muted">Loading run…</Text>
          ) : null}
        </SettingsSection>
      )}
    </SettingsScreen>
  );
}

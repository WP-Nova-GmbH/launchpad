import type { WorkflowAttribution } from "@t3tools/contracts";
import {
  CurrentIssueTrackerAuthorization,
  readTurnAuthorization,
} from "../../mcp/IssueTrackerTurnAuthorization.ts";
import { readMcpProviderSession } from "../../mcp/McpProviderSession.ts";
import {
  hasPendingIssueWrite,
  isIssueWriteRequest,
  resolveIssueWrite,
} from "../../mcp/IssueTrackerApprovalBroker.ts";
import { withWorkspaceLease } from "../../workspace/workspaceLease.ts";
import { CheckoutAdmission, makeCheckoutCapture } from "../../persistence/CheckoutCapture.ts";
import {
  makeThreadExecutionFence,
  threadMoveSourceReopening,
} from "../../persistence/ThreadExecutionFence.ts";
import { checkoutCaptureReleases } from "../../workspace/CheckoutCaptureSignals.ts";
import { resolveCheckoutPath } from "../../workspace/CheckoutAccess.ts";
import {
  type ChatAttachment,
  type OrganizationSkillPaths,
  type AuthSessionUser,
  CheckpointRef,
  CommandId,
  EventId,
  MessageId,
  ModelSelection,
  type OrchestrationEvent,
  ProviderDriverKind,
  type ProjectId,
  type OrchestrationSession,
  ThreadId,
  type ProviderSession,
  type RuntimeMode,
  TurnId,
} from "@t3tools/contracts";
import { assistantCitationsToPlainText } from "@t3tools/shared/assistantCitations";
import { projectComposerContextForProvider } from "@t3tools/shared/composerContextReferences";
import { isTemporaryWorktreeBranch, WORKTREE_BRANCH_PREFIX } from "@t3tools/shared/git";
import * as Cache from "effect/Cache";
import * as Cause from "effect/Cause";
import * as Crypto from "effect/Crypto";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import { makeDrainableWorker } from "@t3tools/shared/DrainableWorker";

import { WorkflowRunStore, type WorkflowRun } from "../../jobs/WorkflowRunStore.ts";
import {
  CARD_CONVERSATION_CLOSED,
  cardJobConversationStarted,
  isLaterCardJob,
  workflowBaselineRef,
} from "../../jobs/workflowCard.ts";
import { readRelayProviderResponseActor } from "../../relay/ThreadCommandSync.ts";
import {
  CurrentWorkflowVmFollowUpActor,
  CurrentWorkflowVmFollowUpResponse,
  ThreadExecutionRelayError,
} from "../../relay/ThreadExecutionRelay.ts";
import {
  canContinueWorkflowVmInference,
  CurrentWorkflowVmAttemptEnvironment,
  WorkflowVmAttempts,
} from "../../relay/WorkflowVmAttempts.ts";
import { VmWorkloadTracking, WorkflowVmGuest } from "../../vmWorkloadCommand.ts";
import { vmTextGenerationSettings } from "../../textGeneration/vmTextGenerationSelection.ts";
import {
  activeWorkflowStep,
  canRecoverPausedWorkflowTurn,
  workflowPromptId,
  workflowAllowsPrompt,
} from "../../jobs/workflowSequence.ts";
import type { WorkflowProviderContinuation } from "../../provider/Services/ProviderService.ts";
import { resolveThreadWorkspaceCwd } from "../../checkpointing/Utils.ts";
import { CheckpointStore } from "../../checkpointing/CheckpointStore.ts";
import { increment, orchestrationEventsProcessedTotal } from "../../observability/Metrics.ts";
import {
  ProviderAdapterProcessError,
  ProviderAdapterRequestError,
  ProviderAdapterValidationError,
  ProviderAdapterSessionNotFoundError,
  ProviderValidationError,
  ProviderWorkspaceMissingError,
  ProviderExecutionError,
} from "../../provider/Errors.ts";
import type { ProviderServiceError } from "../../provider/Errors.ts";
import { TextGeneration } from "../../textGeneration/TextGeneration.ts";
import { ProviderAuthService } from "../../provider/Services/ProviderAuthService.ts";
import { ProviderService } from "../../provider/Services/ProviderService.ts";
import { ProviderRegistry } from "../../provider/Services/ProviderRegistry.ts";
import { OrchestrationEngineService } from "../Services/OrchestrationEngine.ts";
import { ProjectionSnapshotQuery } from "../Services/ProjectionSnapshotQuery.ts";
import { ThreadDeletionReactor } from "../Services/ThreadDeletionReactor.ts";
import {
  ProviderCommandReactor,
  type ProviderCommandReactorShape,
} from "../Services/ProviderCommandReactor.ts";
import { forkParked, ServerActivation } from "../../serverActivation.ts";
import {
  formatThreadTitleContext,
  type ThreadTitleMessage,
} from "../../textGeneration/ThreadTitleContext.ts";
import { canReplaceThreadTitle, DEFAULT_THREAD_TITLE } from "../threadTitles.ts";
import {
  resolveSourceControlWriterModelSelection,
  ServerSettingsService,
} from "../../serverSettings.ts";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import { VcsStatusBroadcaster } from "../../vcs/VcsStatusBroadcaster.ts";
import { GitWorkflowService } from "../../git/GitWorkflowService.ts";
const isProviderAdapterProcessError = Schema.is(ProviderAdapterProcessError);
const isProviderAdapterRequestError = Schema.is(ProviderAdapterRequestError);
const isProviderAdapterValidationError = Schema.is(ProviderAdapterValidationError);
const isProviderAdapterSessionNotFoundError = Schema.is(ProviderAdapterSessionNotFoundError);
const isProviderValidationError = Schema.is(ProviderValidationError);
const isProviderExecutionError = Schema.is(ProviderExecutionError);
const isThreadExecutionRelayError = Schema.is(ThreadExecutionRelayError);
const isProviderWorkspaceMissingError = Schema.is(ProviderWorkspaceMissingError);
const isProviderDriverKind = Schema.is(ProviderDriverKind);
const modelSelectionsEqual = Schema.toEquivalence(ModelSelection);

type ProviderIntentEvent = Extract<
  OrchestrationEvent,
  {
    type:
      | "thread.meta-updated"
      | "thread.runtime-mode-set"
      | "thread.turn-start-requested"
      | "thread.turn-interrupt-requested"
      | "thread.approval-response-requested"
      | "thread.user-input-response-requested"
      | "thread.session-stop-requested"
      | "thread.settled"
      | "thread.session-set"
      | "thread.prompt-queue-changed"
      | "thread.activity-appended";
  }
>;

type ProviderResponseEvent = Extract<
  ProviderIntentEvent,
  { type: "thread.approval-response-requested" | "thread.user-input-response-requested" }
>;

function isRetryableProviderResponseAdmission(error: unknown) {
  return (
    isProviderExecutionError(error) &&
    !error.uncertain &&
    isThreadExecutionRelayError(error.cause) &&
    error.cause.operation === "admit" &&
    error.cause.retryableAdmission === true
  );
}

function toNonEmptyProviderInput(value: string | undefined): string | undefined {
  const normalized = value?.trim();
  return normalized && normalized.length > 0 ? normalized : undefined;
}

function attributedPrompt(
  text: string,
  identities: {
    workflowOrigin?: WorkflowAttribution | undefined;
    author?: AuthSessionUser | undefined;
    editedBy?: AuthSessionUser | undefined;
    steeredBy?: AuthSessionUser | undefined;
  },
  shared = false,
) {
  if (
    (!shared && !identities.author && !identities.workflowOrigin) ||
    text.trimStart().startsWith("/")
  )
    return text;
  const label = (actor: AuthSessionUser) =>
    `${actor.displayName ?? actor.userId} (${actor.userId})`.replace(/[\r\n[\]]/g, " ");
  const labels = [
    identities.workflowOrigin
      ? `Started by workflow ${identities.workflowOrigin.workflowName.replace(/[\r\n[\]]/g, " ")}`
      : identities.author
        ? `Submitted by ${label(identities.author)}`
        : "Submitted by an unidentified teammate",
    identities.editedBy ? `edited by ${label(identities.editedBy)}` : undefined,
    identities.steeredBy ? `steered by ${label(identities.steeredBy)}` : undefined,
  ]
    .filter(Boolean)
    .join("; ");
  return `[Shared thread: ${labels}]\n${text}`;
}

const isCompactCommandMessage = (message: ThreadTitleMessage): boolean =>
  message.role === "user" &&
  (message.attachments?.length ?? 0) === 0 &&
  message.text.trim().toLowerCase() === "/compact";
function mapProviderSessionStatusToOrchestrationStatus(
  status: "connecting" | "ready" | "running" | "error" | "closed",
): OrchestrationSession["status"] {
  switch (status) {
    case "connecting":
      return "starting";
    case "running":
      return "running";
    case "error":
      return "error";
    case "closed":
      return "stopped";
    case "ready":
    default:
      return "ready";
  }
}

const turnStartKeyForEvent = (event: ProviderIntentEvent): string =>
  event.commandId !== null ? `command:${event.commandId}` : `event:${event.eventId}`;

const HANDLED_TURN_START_KEY_MAX = 10_000;
const HANDLED_TURN_START_KEY_TTL = Duration.minutes(30);
const DEFAULT_RUNTIME_MODE: RuntimeMode = "full-access";

function providerErrorLabel(value: string | undefined): string {
  const normalized = value?.trim();
  return normalized && normalized.length > 0 ? normalized : "unknown";
}

export function providerErrorLabelFromInstanceHint(input: {
  readonly instanceId?: string | undefined;
  readonly modelSelectionInstanceId?: string | undefined;
  readonly sessionProvider?: string | undefined;
}): string {
  return providerErrorLabel(
    input.instanceId ?? input.modelSelectionInstanceId ?? input.sessionProvider,
  );
}

function findProviderAdapterRequestError(
  cause: Cause.Cause<unknown>,
): ProviderAdapterRequestError | undefined {
  const failReason = cause.reasons.find(Cause.isFailReason);
  return isProviderAdapterRequestError(failReason?.error) ? failReason.error : undefined;
}

function isUnknownPendingApprovalRequestError(cause: Cause.Cause<unknown>): boolean {
  const error = findProviderAdapterRequestError(cause);
  if (error) {
    const detail = error.detail.toLowerCase();
    return (
      detail.includes("unknown pending approval request") ||
      detail.includes("unknown pending permission request") ||
      detail.includes("unknown pending codex approval request")
    );
  }
  const message = Cause.pretty(cause).toLowerCase();
  return (
    message.includes("unknown pending approval request") ||
    message.includes("unknown pending permission request") ||
    message.includes("unknown pending codex approval request")
  );
}

function isUnknownPendingUserInputRequestError(cause: Cause.Cause<unknown>): boolean {
  const error = findProviderAdapterRequestError(cause);
  if (error) {
    const detail = error.detail.toLowerCase();
    return (
      detail.includes("unknown pending user-input request") ||
      detail.includes("unknown pending user input request") ||
      detail.includes("unknown pending codex user input request")
    );
  }
  const message = Cause.pretty(cause).toLowerCase();
  return (
    message.includes("unknown pending user-input request") ||
    message.includes("unknown pending user input request") ||
    message.includes("unknown pending codex user input request")
  );
}

function stalePendingRequestDetail(
  requestKind: "approval" | "user-input",
  requestId: string,
): string {
  return `Stale pending ${requestKind} request: ${requestId}. Provider callback state does not survive app restarts or recovered sessions. Restart the turn to continue.`;
}

function buildGeneratedWorktreeBranchName(raw: string): string {
  const normalized = raw
    .trim()
    .toLowerCase()
    .replace(/^refs\/heads\//, "")
    .replace(/['"`]/g, "");

  const withoutPrefix = normalized.startsWith(`${WORKTREE_BRANCH_PREFIX}/`)
    ? normalized.slice(`${WORKTREE_BRANCH_PREFIX}/`.length)
    : normalized;

  const branchFragment = withoutPrefix
    .replace(/[^a-z0-9/_-]+/g, "-")
    .replace(/\/+/g, "/")
    .replace(/-+/g, "-")
    .replace(/^[./_-]+|[./_-]+$/g, "")
    .slice(0, 64)
    .replace(/[./_-]+$/g, "");

  const safeFragment = branchFragment.length > 0 ? branchFragment : "update";
  return `${WORKTREE_BRANCH_PREFIX}/${safeFragment}`;
}

const make = Effect.gen(function* () {
  const crypto = yield* Crypto.Crypto;
  const orchestrationEngine = yield* OrchestrationEngineService;
  const deletion = yield* ThreadDeletionReactor;
  const projectionSnapshotQuery = yield* ProjectionSnapshotQuery;
  const providerAuthService = yield* ProviderAuthService;
  const providerService = yield* ProviderService;
  const checkpoints = yield* CheckpointStore;
  const workflows = yield* WorkflowRunStore;
  const workflowVmAttempts = yield* WorkflowVmAttempts;
  const providerRegistry = yield* ProviderRegistry;
  const gitWorkflow = yield* GitWorkflowService;
  const reactorScope = yield* Effect.scope;
  const promptNow = Effect.map(DateTime.now, DateTime.formatIso);
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const sql = yield* SqlClient.SqlClient;
  const executionFence = makeThreadExecutionFence(sql);
  const vmMode = yield* VmWorkloadTracking;
  const captures = makeCheckoutCapture(sql);
  const vcsStatusBroadcaster = yield* VcsStatusBroadcaster;
  const textGeneration = yield* TextGeneration;
  const serverSettingsService = yield* ServerSettingsService;
  /** Environment settings with the thread's project overrides applied. */
  const projectSettingsForThread = Effect.fnUntraced(function* (threadId: ThreadId) {
    const settings = yield* serverSettingsService.getSettings;
    if (Object.keys(settings.projectSettingsOverrides).length === 0 && !vmMode) return settings;
    const thread = yield* projectionSnapshotQuery.getThreadShellById(threadId).pipe(
      Effect.map(Option.getOrUndefined),
      Effect.orElseSucceed(() => undefined),
    );
    return vmTextGenerationSettings(
      resolveProjectSettings(settings, thread?.projectId ?? null).settings,
      thread?.modelSelection,
      vmMode,
    );
  });
  const serverCommandId = (tag: string) =>
    crypto.randomUUIDv4.pipe(Effect.map((uuid) => CommandId.make(`server:${tag}:${uuid}`)));
  const serverEventId = () => crypto.randomUUIDv4.pipe(Effect.map(EventId.make));
  const handledTurnStartKeys = yield* Cache.make<string, true>({
    capacity: HANDLED_TURN_START_KEY_MAX,
    timeToLive: HANDLED_TURN_START_KEY_TTL,
    lookup: () => Effect.succeed(true),
  });

  const hasHandledTurnStartRecently = (key: string) =>
    Cache.getOption(handledTurnStartKeys, key).pipe(
      Effect.flatMap((cached) =>
        Cache.set(handledTurnStartKeys, key, true).pipe(Effect.as(Option.isSome(cached))),
      ),
    );

  const threadModelSelections = new Map<string, ModelSelection>();
  const compactingThreadIds = new Set<ThreadId>();
  type QueuedTurnStart = Extract<ProviderIntentEvent, { type: "thread.turn-start-requested" }>;
  const turnsAfterCheckoutCapture = new Map<string, QueuedTurnStart>();
  // Turn starts received while a thread compacts, replayed in order once its session is restored.
  const turnsAfterCompaction = new Map<ThreadId, Array<QueuedTurnStart>>();
  // Replay command id → the queued turn start it re-requests. `sent` settles once the replay's
  // provider send finishes, which is what lets the next queued turn follow it in order.
  const resumedTurnStarts = new Map<
    CommandId,
    {
      readonly event: QueuedTurnStart;
      readonly queued: Array<QueuedTurnStart>;
      readonly sent: Deferred.Deferred<void>;
    }
  >();
  const stoppingThreadIds = new Set<ThreadId>();
  const retryingWorkflowResponses = new Set<EventId>();

  const appendProviderFailureActivity = (input: {
    readonly threadId: ThreadId;
    readonly kind:
      | "provider.turn.start.failed"
      | "provider.turn.interrupt.failed"
      | "provider.approval.respond.failed"
      | "provider.user-input.respond.failed"
      | "provider.session.stop.failed";
    readonly summary: string;
    readonly detail: string;
    readonly turnId: TurnId | null;
    readonly createdAt: string;
    readonly requestId?: string;
    readonly stopCommandId?: string | undefined;
  }) =>
    Effect.all({
      commandId: serverCommandId("provider-failure-activity"),
      eventId: serverEventId(),
    }).pipe(
      Effect.flatMap(({ commandId, eventId }) =>
        orchestrationEngine.dispatch({
          type: "thread.activity.append",
          commandId,
          threadId: input.threadId,
          activity: {
            id: eventId,
            tone: "error",
            kind: input.kind,
            summary: input.summary,
            payload: {
              detail: input.detail,
              ...(input.requestId ? { requestId: input.requestId } : {}),
              ...(input.stopCommandId ? { stopCommandId: input.stopCommandId } : {}),
            },
            turnId: input.turnId,
            createdAt: input.createdAt,
          },
          createdAt: input.createdAt,
        }),
      ),
    );

  const cancelTurnsAfterCompaction = Effect.fn("cancelTurnsAfterCompaction")(function* (
    threadId: ThreadId,
    detail: string,
  ) {
    const queued = turnsAfterCompaction.get(threadId) ?? [];
    turnsAfterCompaction.delete(threadId);
    for (const event of queued) {
      const admission = yield* captures.lookupAdmission(
        threadId,
        `request:${event.commandId ?? event.eventId}`,
        "provider",
      );
      if (admission) yield* captures.completeUnboundRequest(admission.admissionId);
      yield* appendProviderFailureActivity({
        threadId,
        kind: "provider.turn.start.failed",
        summary: "Queued message was not sent",
        detail,
        turnId: null,
        createdAt: DateTime.formatIso(yield* DateTime.now),
        requestId: event.payload.messageId,
      }).pipe(Effect.ignore({ log: true, message: "failed to report canceled queued message" }));
    }
  });

  const resumeTurnsAfterCompaction = Effect.fn("resumeTurnsAfterCompaction")(function* (
    threadId: ThreadId,
  ) {
    const queued = turnsAfterCompaction.get(threadId) ?? [];
    while (queued.length > 0 && turnsAfterCompaction.get(threadId) === queued) {
      const event = queued[0]!;
      const turnStart = yield* projectionSnapshotQuery.getTurnStartMessage({
        threadId,
        messageId: event.payload.messageId,
      });
      if (turnsAfterCompaction.get(threadId) !== queued) return;
      // In flight from here on: a cancellation reports it when the replay runs, not from the queue.
      queued.shift();
      if (Option.isNone(turnStart)) {
        const admission = yield* captures.lookupAdmission(
          threadId,
          `request:${event.commandId ?? event.eventId}`,
          "provider",
        );
        if (admission) yield* captures.completeUnboundRequest(admission.admissionId);
        continue;
      }
      // Reissue the durable request after restoration clears compaction's
      // pending slot. Reusing the message id preserves a single user bubble.
      const commandId = yield* serverCommandId("after-compaction");
      const sent = yield* Deferred.make<void>();
      const accepted = yield* captures.lookupAdmission(
        threadId,
        `request:${event.commandId ?? event.eventId}`,
        "provider",
      );
      resumedTurnStarts.set(commandId, { event, queued, sent });
      const { messageId, organizationSkillPaths, ...request } = event.payload;
      yield* orchestrationEngine
        .dispatch(
          {
            type: "thread.turn.start",
            commandId,
            ...request,
            message: {
              messageId,
              role: "user",
              text: turnStart.value.message.text,
              ...(organizationSkillPaths !== undefined ? { organizationSkillPaths } : {}),
              attachments: turnStart.value.message.attachments ?? [],
            },
          },
          accepted ? { parentCheckoutAdmissionId: accepted.admissionId } : undefined,
        )
        .pipe(
          Effect.onError(() =>
            Effect.sync(() => {
              resumedTurnStarts.delete(commandId);
              queued.unshift(event);
            }),
          ),
        );
      yield* Deferred.await(sent);
      resumedTurnStarts.delete(commandId);
    }
    if (turnsAfterCompaction.get(threadId) === queued) turnsAfterCompaction.delete(threadId);
  });

  const formatFailureDetail = (cause: Cause.Cause<unknown>): string => {
    const failReason = cause.reasons.find(Cause.isFailReason);
    if (isProviderAdapterRequestError(failReason?.error)) {
      return failReason.error.detail;
    }
    if (isProviderAdapterProcessError(failReason?.error)) {
      return failReason.error.detail;
    }
    if (isProviderAdapterValidationError(failReason?.error)) {
      return failReason.error.issue;
    }
    if (isProviderExecutionError(failReason?.error)) return failReason.error.message;
    if (isProviderWorkspaceMissingError(failReason?.error)) {
      return failReason.error.message;
    }
    return Cause.pretty(cause);
  };

  const setThreadSession = (input: {
    readonly threadId: ThreadId;
    readonly session: OrchestrationSession;
    readonly createdAt: string;
    readonly expectedPromptTurnId?: TurnId;
  }) =>
    serverCommandId("provider-session-set").pipe(
      Effect.flatMap((commandId) =>
        orchestrationEngine.dispatch({
          type: "thread.session.set",
          commandId,
          threadId: input.threadId,
          session: input.session,
          ...(input.expectedPromptTurnId
            ? { expectedPromptTurnId: input.expectedPromptTurnId }
            : {}),
          createdAt: input.createdAt,
        }),
      ),
      Effect.catchTag("OrchestrationCommandInvariantError", (error) =>
        input.expectedPromptTurnId !== undefined &&
        error.detail === "The queued turn no longer owns this session."
          ? Effect.void
          : Effect.fail(error),
      ),
    );

  const setThreadSessionErrorOnTurnStartFailure = Effect.fnUntraced(function* (input: {
    readonly threadId: ThreadId;
    readonly detail: string;
    readonly createdAt: string;
    readonly expectedPromptTurnId?: TurnId;
  }) {
    const thread = yield* resolveThreadShell(input.threadId);
    if (!thread) {
      return;
    }
    const session = thread.session;
    yield* setThreadSession({
      threadId: input.threadId,
      ...(input.expectedPromptTurnId ? { expectedPromptTurnId: input.expectedPromptTurnId } : {}),
      session: {
        ...(session ?? {
          threadId: input.threadId,
          providerName: null,
          providerInstanceId: thread.modelSelection.instanceId,
          runtimeMode: thread.runtimeMode,
        }),
        status: session?.status === "stopped" ? "stopped" : "error",
        activeTurnId: null,
        lastError: input.detail,
        updatedAt: input.createdAt,
      },
      createdAt: input.createdAt,
    });
  });

  const restoreCompaction = Effect.fnUntraced(function* (
    threadId: ThreadId,
    fromRunning = false,
    expectedPromptTurnId?: TurnId,
  ) {
    if (stoppingThreadIds.has(threadId)) {
      compactingThreadIds.delete(threadId);
      return;
    }
    const thread = yield* resolveThreadShell(threadId);
    if (!thread?.session) return;
    if (
      thread.session.status !== "starting" &&
      thread.session.status !== "ready" &&
      (!fromRunning || thread.session.status !== "running")
    )
      return;
    const completedAt = DateTime.formatIso(yield* DateTime.now);
    if (stoppingThreadIds.has(threadId)) {
      compactingThreadIds.delete(threadId);
      return;
    }
    yield* setThreadSession({
      threadId,
      ...(expectedPromptTurnId ? { expectedPromptTurnId } : {}),
      session: {
        ...thread.session,
        status: "ready",
        activeTurnId: null,
        lastError: null,
        updatedAt: completedAt,
      },
      createdAt: completedAt,
    });
  });

  const resolveProject = Effect.fnUntraced(function* (projectId: ProjectId) {
    return yield* projectionSnapshotQuery
      .getProjectShellById(projectId)
      .pipe(Effect.map(Option.getOrUndefined));
  });

  /**
   * Recreates a thread's worktree from its branch when the directory has
   * disappeared. Provider sessions resume into the persisted cwd, so a missing
   * worktree makes every later turn fail as a bogus "session not found".
   * Best-effort: on failure the turn proceeds and reports the real error.
   */
  const ensureThreadWorktree = Effect.fnUntraced(function* (thread: {
    readonly id: ThreadId;
    readonly projectId: ProjectId;
    readonly branch: string | null;
    readonly worktreePath: string | null;
  }) {
    const { worktreePath, branch } = thread;
    if (!worktreePath || !branch) {
      return;
    }
    yield* deletion.drainThrough(yield* orchestrationEngine.latestSequence, thread.id);
    const exists = yield* fileSystem.exists(worktreePath).pipe(Effect.orElseSucceed(() => true));
    if (exists) {
      return;
    }
    const project = yield* resolveProject(thread.projectId);
    if (!project) {
      return;
    }
    const cwd = project.workspaceRoot;
    yield* Effect.logWarning("provider command reactor recreating missing worktree", {
      threadId: thread.id,
      worktreePath,
      branch,
    });
    // A directory deleted without `git worktree remove` leaves an admin entry
    // that makes `git worktree add` refuse the path; prune clears it.
    // Best effort like the rest of this recovery: a settings read failure
    // falls back to the checkout's launchpad.json.
    const submodules = yield* projectSettingsForThread(thread.id).pipe(
      Effect.map((settings) => settings.worktreeSubmodules),
      Effect.orElseSucceed(() => null),
    );
    yield* gitWorkflow.pruneWorktrees({ cwd }).pipe(
      Effect.andThen(
        gitWorkflow.createWorktree({ cwd, refName: branch, path: worktreePath }, { submodules }),
      ),
      Effect.catchCauseIf(
        (cause) => !Cause.hasInterruptsOnly(cause),
        (cause) =>
          Effect.logWarning("provider command reactor failed to recreate worktree", {
            threadId: thread.id,
            worktreePath,
            cause: Cause.pretty(cause),
          }),
      ),
    );
  });

  const resolveThreadShell = Effect.fnUntraced(function* (threadId: ThreadId) {
    return yield* projectionSnapshotQuery
      .getThreadShellById(threadId)
      .pipe(Effect.map(Option.getOrUndefined));
  });

  const threadCheckoutScope = Effect.fnUntraced(function* (thread: {
    readonly projectId: ProjectId;
    readonly worktreePath: string | null;
  }) {
    const project = yield* resolveProject(thread.projectId);
    if (!project) return;
    const checkoutRoot = yield* resolveCheckoutPath(
      thread.worktreePath ?? project.workspaceRoot,
      fileSystem,
      path,
    );
    return { checkoutRoot, gitCommonRoot: checkoutRoot };
  });

  const resolveThreadDetail = Effect.fnUntraced(function* (threadId: ThreadId) {
    return yield* projectionSnapshotQuery
      .getThreadDetailById(threadId, { activityKinds: [] })
      .pipe(Effect.map(Option.getOrUndefined));
  });

  const rejectStartedThreadModelChangeIfRequired = Effect.fnUntraced(function* (input: {
    readonly threadId: ThreadId;
    readonly currentModelSelection: ModelSelection;
    readonly requestedModelSelection: ModelSelection | undefined;
  }) {
    const requestedModelSelection = input.requestedModelSelection;
    if (
      requestedModelSelection === undefined ||
      (input.currentModelSelection.instanceId === requestedModelSelection.instanceId &&
        input.currentModelSelection.model === requestedModelSelection.model)
    ) {
      return;
    }
    const providers = yield* providerRegistry.getProviders;
    const requiresNewThread =
      providers.find((snapshot) => snapshot.instanceId === input.currentModelSelection.instanceId)
        ?.requiresNewThreadForModelChange === true ||
      providers.find((snapshot) => snapshot.instanceId === requestedModelSelection.instanceId)
        ?.requiresNewThreadForModelChange === true;
    if (!requiresNewThread) {
      return;
    }
    return yield* new ProviderAdapterRequestError({
      provider: providerErrorLabelFromInstanceHint({
        instanceId: String(requestedModelSelection.instanceId),
        modelSelectionInstanceId: String(input.currentModelSelection.instanceId),
      }),
      method: "thread.turn.start",
      detail: `Thread '${input.threadId}' cannot switch models after the conversation has started. Start a new thread to use '${requestedModelSelection.model}'.`,
    });
  });

  const workflowAttempt = Effect.fnUntraced(function* (
    threadId: ThreadId,
    messageId: MessageId,
    capturedJobId?: string,
  ) {
    const run = capturedJobId
      ? yield* workflows.get(capturedJobId)
      : yield* workflows.getByThread(threadId);
    if (!run && !capturedJobId) return undefined;
    if (
      !run ||
      run.progress.threadId !== threadId ||
      !run.executionReserved ||
      !workflowAllowsPrompt(run, messageId) ||
      !["preparing", "running"].includes(run.progress.status) ||
      activeWorkflowStep(run)?.kind !== "agent" ||
      workflowPromptId(run) !== messageId ||
      !run.providerContinuation
    )
      return yield* new ProviderAdapterValidationError({
        provider: "unknown",
        operation: "sendTurn",
        issue:
          "The workflow prompt no longer owns the current Agent step, or its original provider identity is unavailable.",
      });
    const info = yield* providerService.getInstanceInfo(run.modelSelection.instanceId).pipe(
      Effect.mapError(
        (cause) =>
          new ProviderAdapterValidationError({
            provider: run.providerContinuation!.driver,
            operation: "sendTurn",
            issue: cause.message,
          }),
      ),
    );
    if (
      !info.enabled ||
      info.driverKind !== run.providerContinuation.driver ||
      info.continuationIdentity.continuationKey !== run.providerContinuation.continuationKey
    )
      return yield* new ProviderAdapterValidationError({
        provider: run.providerContinuation.driver,
        operation: "sendTurn",
        issue:
          "The Agent provider's continuation identity changed or is unavailable. Cancel this job before starting again.",
      });
    const thread = yield* projectionSnapshotQuery
      .getThreadDetailById(threadId)
      .pipe(Effect.map(Option.getOrUndefined), Effect.orDie);
    const queued = thread?.promptQueue?.entries.find((prompt) => prompt.messageId === messageId);
    const selection = queued?.kind === "prompt" ? queued.modelSelection : undefined;
    if (!selection || !modelSelectionsEqual(selection, run.modelSelection))
      return yield* new ProviderAdapterValidationError({
        provider: run.providerContinuation.driver,
        operation: "sendTurn",
        issue: "The queued prompt no longer matches the workflow's frozen Agent model selection.",
      });
    const firstSession =
      isLaterCardJob(run) && run.runtime.kind === "vm"
        ? !cardJobConversationStarted(run, thread) &&
          !(yield* workflows.hasCapturedTurn(run.runtime))
        : thread?.session === null &&
          thread.latestTurn === null &&
          !thread.messages.some((message) => message.role === "user") &&
          (thread.promptQueue?.admissions.length ?? 0) === 0 &&
          thread.promptQueue?.pauseReason?.code !== "delivery-unknown" &&
          !run.sequence?.completed.some((step) => step.checkpoint !== null);
    return {
      jobId: run.jobId,
      ...run.providerContinuation,
      firstSession,
      messageId,
    } satisfies WorkflowProviderContinuation;
  });

  const workflowBaselineAvailable = Effect.fnUntraced(function* (
    binding: Extract<WorkflowRun["runtime"], { kind: "vm" }>,
    checkpointRef: CheckpointRef,
    cwd: string | null,
    preparationAttemptId: CommandId | null,
  ) {
    if (cwd === null) return false;
    const pin = yield* workflows.getCheckpointPinForRun(
      binding,
      "",
      checkpointRef,
      preparationAttemptId,
    );
    if (!pin || !(yield* workflows.getWorkflowIgnoreRules(binding))) return false;
    return yield* checkpoints
      .resolvePinnedTree({ cwd, checkpointRef: CheckpointRef.make(pin.commitId) })
      .pipe(Effect.map((tree) => tree === pin.treeId))
      .pipe(Effect.orElseSucceed(() => false));
  });
  const unavailableWorkflowBaseline =
    "The workflow has no trusted review baseline. Cancel the run and start again.";

  const ensureSessionForThread = Effect.fn("ensureSessionForThread")(function* (
    threadId: ThreadId,
    createdAt: string,
    options?: {
      readonly modelSelection?: ModelSelection;
      readonly pendingTurnStart?: boolean;
      readonly personalTurn?: boolean;
      readonly workflowContinuation?: WorkflowProviderContinuation;
    },
  ) {
    yield* deletion.drainThrough(yield* orchestrationEngine.latestSequence, threadId);
    const thread = yield* resolveThreadShell(threadId);
    if (!thread) {
      return yield* Effect.die(new Error(`Thread '${threadId}' was not found in read model.`));
    }

    const ownedWorkflow = yield* workflows.getByThread(threadId);
    const workflowContinuation =
      options?.workflowContinuation ??
      (ownedWorkflow?.providerContinuation
        ? { jobId: ownedWorkflow.jobId, ...ownedWorkflow.providerContinuation }
        : undefined);
    const desiredRuntimeMode = thread.runtimeMode;
    const requestedModelSelection = options?.modelSelection;
    const resolveActiveSession = (threadId: ThreadId) =>
      providerService
        .listSessions()
        .pipe(Effect.map((sessions) => sessions.find((session) => session.threadId === threadId)));

    const activeSession = yield* resolveActiveSession(threadId);
    const rotatePersonalSession =
      options?.personalTurn === true &&
      Boolean(
        (yield* CurrentIssueTrackerAuthorization) ||
        readMcpProviderSession(threadId)?.issueTrackerAuthorizationId,
      );
    if (
      rotatePersonalSession &&
      activeSession &&
      (activeSession.status === "running" || activeSession.activeTurnId)
    ) {
      return yield* new ProviderAdapterRequestError({
        provider: providerErrorLabel(activeSession.provider),
        method: "thread.turn.start",
        detail:
          "Personal connection access cannot change during an active turn. Leave this prompt queued for its own turn.",
      });
    }
    const activeThreadSession =
      thread.session !== null && thread.session.status !== "stopped" && activeSession
        ? thread.session
        : null;
    if (
      activeThreadSession !== null &&
      activeSession !== undefined &&
      (activeThreadSession.providerInstanceId === undefined ||
        activeSession.providerInstanceId === undefined)
    ) {
      return yield* new ProviderAdapterRequestError({
        provider: providerErrorLabel(activeThreadSession.providerName ?? undefined),
        method: "thread.turn.start",
        detail: `Thread '${threadId}' has an active provider session without a provider instance id.`,
      });
    }
    const currentInstanceId =
      activeThreadSession !== null &&
      activeSession !== undefined &&
      activeSession.providerInstanceId !== undefined
        ? activeSession.providerInstanceId
        : thread.modelSelection.instanceId;
    const desiredModelSelection = requestedModelSelection ?? thread.modelSelection;
    const desiredInstanceId = desiredModelSelection.instanceId;
    const desiredInfo = yield* providerService.getInstanceInfo(desiredInstanceId).pipe(
      Effect.mapError(
        () =>
          new ProviderAdapterRequestError({
            provider: providerErrorLabelFromInstanceHint({
              instanceId: String(desiredModelSelection.instanceId),
            }),
            method: "thread.turn.start",
            detail: `Requested provider instance '${desiredInstanceId}' is not configured in this build.`,
          }),
      ),
    );
    const currentInfo =
      workflowContinuation && !activeSession
        ? {
            ...desiredInfo,
            driverKind: workflowContinuation.driver,
            continuationIdentity: {
              driverKind: workflowContinuation.driver,
              continuationKey: workflowContinuation.continuationKey,
            },
          }
        : yield* providerService.getInstanceInfo(currentInstanceId).pipe(
            Effect.mapError(
              () =>
                new ProviderAdapterRequestError({
                  provider: providerErrorLabelFromInstanceHint({
                    instanceId: String(currentInstanceId),
                    modelSelectionInstanceId: String(thread.modelSelection.instanceId),
                    sessionProvider: thread.session?.providerName ?? undefined,
                  }),
                  method: "thread.turn.start",
                  detail: `Thread '${threadId}' references unknown provider instance '${currentInstanceId}'. The instance is not configured in this build.`,
                }),
            ),
          );
    const desiredDriverKind = desiredInfo.driverKind;
    if (!isProviderDriverKind(desiredDriverKind)) {
      return yield* new ProviderAdapterRequestError({
        provider: providerErrorLabel(String(desiredDriverKind)),
        method: "thread.turn.start",
        detail: `Requested provider instance '${desiredInstanceId}' uses unknown provider driver '${desiredDriverKind}'. The driver is not installed in this build.`,
      });
    }
    const preferredProvider: ProviderDriverKind = desiredDriverKind;
    if (options?.pendingTurnStart === true && thread.session?.status !== "running") {
      yield* setThreadSession({
        threadId,
        session: {
          threadId,
          status: "starting",
          providerName: activeSession?.provider ?? preferredProvider,
          providerInstanceId: activeSession?.providerInstanceId ?? desiredInstanceId,
          runtimeMode: desiredRuntimeMode,
          activeTurnId: null,
          lastError: null,
          updatedAt: createdAt,
        },
        createdAt,
      });
    }
    if (thread.session !== null && options?.workflowContinuation?.firstSession !== true) {
      yield* rejectStartedThreadModelChangeIfRequired({
        threadId,
        currentModelSelection:
          activeSession?.model !== undefined
            ? {
                ...thread.modelSelection,
                instanceId: currentInstanceId,
                model: activeSession.model,
              }
            : thread.modelSelection,
        requestedModelSelection,
      });
    }
    if (
      thread.session !== null &&
      options?.workflowContinuation?.firstSession !== true &&
      requestedModelSelection !== undefined &&
      requestedModelSelection.instanceId !== currentInstanceId
    ) {
      if (currentInfo.driverKind !== desiredInfo.driverKind) {
        return yield* new ProviderAdapterRequestError({
          provider: preferredProvider,
          method: "thread.turn.start",
          detail: `Thread '${threadId}' is bound to driver '${currentInfo.driverKind}' and cannot switch to '${desiredInfo.driverKind}'.`,
        });
      }
      if (
        currentInfo.continuationIdentity.continuationKey !==
        desiredInfo.continuationIdentity.continuationKey
      ) {
        return yield* new ProviderAdapterRequestError({
          provider: preferredProvider,
          method: "thread.turn.start",
          detail: `Thread '${threadId}' cannot switch from instance '${currentInstanceId}' to '${desiredInstanceId}' because their provider resume state is incompatible.`,
        });
      }
    }
    const project = yield* resolveProject(thread.projectId);
    const effectiveCwd = resolveThreadWorkspaceCwd({
      thread,
      projects: project ? [project] : [],
    });
    const refreshWorkspaceSnapshot = effectiveCwd
      ? providerRegistry
          .refreshWorkspaceSnapshot({ instanceId: desiredInstanceId, cwd: effectiveCwd })
          .pipe(Effect.forkDetach)
      : Effect.void;

    const startProviderSession = (input?: {
      readonly resumeCursor?: unknown;
      readonly provider?: ProviderDriverKind;
    }) =>
      providerService
        .startSession(
          threadId,
          {
            threadId,
            ...(preferredProvider ? { provider: preferredProvider } : {}),
            providerInstanceId: desiredInstanceId,
            ...(effectiveCwd ? { cwd: effectiveCwd } : {}),
            ...(thread.title ? { title: thread.title } : {}),
            modelSelection: desiredModelSelection,
            ...(input?.resumeCursor !== undefined ? { resumeCursor: input.resumeCursor } : {}),
            runtimeMode: desiredRuntimeMode,
          },
          workflowContinuation ? { workflowContinuation } : undefined,
        )
        .pipe(Effect.tap(() => refreshWorkspaceSnapshot));

    const bindSessionToThread = (session: ProviderSession) =>
      Effect.gen(function* () {
        if (session.providerInstanceId === undefined) {
          return yield* new ProviderAdapterRequestError({
            provider: providerErrorLabel(session.provider),
            method: "thread.turn.start",
            detail: `Provider session '${session.threadId}' started without a provider instance id.`,
          });
        }
        yield* setThreadSession({
          threadId,
          session: {
            threadId,
            status:
              options?.pendingTurnStart === true && session.status === "ready"
                ? "starting"
                : mapProviderSessionStatusToOrchestrationStatus(session.status),
            providerName: session.provider,
            providerInstanceId: session.providerInstanceId,
            runtimeMode: desiredRuntimeMode,
            // Provider turn ids are not orchestration turn ids.
            activeTurnId: null,
            lastError: session.lastError ?? null,
            updatedAt: session.updatedAt,
          },
          createdAt,
        });
      });

    const existingSessionThreadId =
      thread.session && thread.session.status !== "stopped" && activeSession ? thread.id : null;
    if (existingSessionThreadId) {
      const rotateWorkflowPermit = yield* WorkflowVmGuest;
      const runtimeModeChanged = thread.runtimeMode !== thread.session?.runtimeMode;
      const cwdChanged = effectiveCwd !== activeSession?.cwd;
      const sessionModelSwitch = (yield* providerService.getCapabilities(desiredInstanceId))
        .sessionModelSwitch;
      const modelChanged =
        requestedModelSelection !== undefined &&
        requestedModelSelection.model !== activeSession?.model;
      const instanceChanged =
        requestedModelSelection !== undefined &&
        activeSession?.providerInstanceId !== requestedModelSelection.instanceId;
      const shouldRestartForModelChange = modelChanged && sessionModelSwitch === "unsupported";
      const previousModelSelection = threadModelSelections.get(threadId);
      const shouldRestartForModelSelectionChange =
        preferredProvider === "claudeAgent" &&
        requestedModelSelection !== undefined &&
        !Equal.equals(previousModelSelection, requestedModelSelection);

      if (
        !runtimeModeChanged &&
        !rotateWorkflowPermit &&
        !rotatePersonalSession &&
        !cwdChanged &&
        !instanceChanged &&
        !shouldRestartForModelChange &&
        !shouldRestartForModelSelectionChange
      ) {
        yield* refreshWorkspaceSnapshot;
        return existingSessionThreadId;
      }

      const resumeCursor = shouldRestartForModelChange
        ? undefined
        : (activeSession?.resumeCursor ?? undefined);
      yield* Effect.logInfo("provider command reactor restarting provider session", {
        threadId,
        existingSessionThreadId,
        currentProvider: activeSession?.provider,
        currentInstanceId,
        desiredInstanceId,
        desiredProvider: desiredModelSelection.instanceId,
        currentRuntimeMode: thread.session?.runtimeMode,
        desiredRuntimeMode: thread.runtimeMode,
        runtimeModeChanged,
        previousCwd: activeSession?.cwd,
        desiredCwd: effectiveCwd,
        cwdChanged,
        modelChanged,
        instanceChanged,
        shouldRestartForModelChange,
        shouldRestartForModelSelectionChange,
        hasResumeCursor: resumeCursor !== undefined,
      });
      const restartedSession = yield* startProviderSession(
        resumeCursor !== undefined ? { resumeCursor } : undefined,
      );
      yield* Effect.logInfo("provider command reactor restarted provider session", {
        threadId,
        previousSessionId: existingSessionThreadId,
        restartedSessionThreadId: restartedSession.threadId,
        provider: restartedSession.provider,
        runtimeMode: restartedSession.runtimeMode,
        cwd: restartedSession.cwd,
      });
      yield* bindSessionToThread(restartedSession);
      return restartedSession.threadId;
    }

    const startedSession = yield* startProviderSession(undefined);
    yield* bindSessionToThread(startedSession);
    return startedSession.threadId;
  });

  const buildSendTurnRequestForThread = Effect.fnUntraced(function* (input: {
    readonly workflowContinuation?: WorkflowProviderContinuation;
    readonly issueTrackerAuthorizationId?: string | undefined;
    readonly organizationSkillPaths?: OrganizationSkillPaths | undefined;
    readonly requirePersonalAuthorization?: boolean;
    readonly allowPersonalSteer?: boolean;
    readonly threadId: ThreadId;
    readonly messageText: string;
    readonly attachments?: ReadonlyArray<ChatAttachment>;
    readonly modelSelection?: ModelSelection;
    readonly interactionMode?: "default" | "plan";
    readonly createdAt: string;
  }) {
    const thread = yield* resolveThreadShell(input.threadId);
    if (!thread) {
      return yield* Effect.die(
        new Error(`Thread '${input.threadId}' was not found in read model.`),
      );
    }
    const grant = yield* readTurnAuthorization(input.issueTrackerAuthorizationId, input.threadId);
    if (!grant && input.requirePersonalAuthorization) {
      return yield* new ProviderAdapterRequestError({
        provider: providerErrorLabel(thread.session?.providerName ?? undefined),
        method: "thread.turn.start",
        detail:
          "Personal connection authorization expired. Edit and save the queued prompt to authorize it again.",
      });
    }
    const current = readMcpProviderSession(input.threadId);
    if (input.allowPersonalSteer && (grant || current?.issueTrackerAuthorizationId)) {
      const runtime = (yield* providerService.listSessions()).find(
        (session) => session.threadId === input.threadId,
      );
      if (runtime?.status === "running" || runtime?.activeTurnId) {
        const previous = yield* readTurnAuthorization(
          current?.issueTrackerAuthorizationId,
          input.threadId,
        );
        if (
          !grant ||
          !previous ||
          !runtime.activeTurnId ||
          current?.issueTrackerTurnComplete ||
          current?.issueTrackerTurnId !== runtime.activeTurnId ||
          current?.providerInstanceId !== runtime.providerInstanceId ||
          previous.claims.ownerUserId !== grant.claims.ownerUserId ||
          previous.claims.connections.jira !== grant.claims.connections.jira ||
          previous.claims.connections.linear !== grant.claims.connections.linear ||
          runtime.runtimeMode !== thread.runtimeMode
        ) {
          return yield* new ProviderAdapterRequestError({
            provider: providerErrorLabel(runtime.provider),
            method: "thread.turn.start",
            detail:
              "This prompt cannot use the running turn's personal connections. Send it after the turn finishes.",
          });
        }
        return {
          threadId: input.threadId,
          input: toNonEmptyProviderInput(input.messageText),
          ...(input.organizationSkillPaths !== undefined
            ? { organizationSkillPaths: input.organizationSkillPaths }
            : {}),
          attachments: input.attachments ?? [],
          ...(input.modelSelection ? { modelSelection: input.modelSelection } : {}),
          ...(input.interactionMode ? { interactionMode: input.interactionMode } : {}),
          delivery: {
            attemptId: grant.claims.commandId,
            mode: "steer" as const,
            expectedTurnId: runtime.activeTurnId,
          },
        };
      }
    }
    yield* ensureSessionForThread(input.threadId, input.createdAt, {
      ...(input.modelSelection !== undefined ? { modelSelection: input.modelSelection } : {}),
      ...(input.workflowContinuation ? { workflowContinuation: input.workflowContinuation } : {}),
      pendingTurnStart: true,
      personalTurn: true,
    }).pipe(
      Effect.provideService(
        CurrentIssueTrackerAuthorization,
        grant ? input.issueTrackerAuthorizationId : undefined,
      ),
    );
    if (input.modelSelection !== undefined) {
      threadModelSelections.set(input.threadId, input.modelSelection);
    }
    const normalizedInput = toNonEmptyProviderInput(input.messageText);
    const normalizedAttachments = input.attachments ?? [];
    const activeSession = yield* providerService
      .listSessions()
      .pipe(
        Effect.map((sessions) => sessions.find((session) => session.threadId === input.threadId)),
      );
    const sessionModelSwitch =
      activeSession === undefined
        ? "in-session"
        : activeSession.providerInstanceId === undefined
          ? yield* new ProviderAdapterRequestError({
              provider: providerErrorLabel(activeSession.provider),
              method: "thread.turn.start",
              detail: `Active provider session '${activeSession.threadId}' is missing a provider instance id.`,
            })
          : (yield* providerService.getCapabilities(activeSession.providerInstanceId))
              .sessionModelSwitch;
    const requestedModelSelection =
      input.modelSelection ?? threadModelSelections.get(input.threadId) ?? thread.modelSelection;
    const modelForTurn =
      sessionModelSwitch === "unsupported" && input.modelSelection === undefined
        ? activeSession?.model !== undefined
          ? {
              ...requestedModelSelection,
              model: activeSession.model,
            }
          : requestedModelSelection
        : input.modelSelection;

    return {
      threadId: input.threadId,
      ...(normalizedInput ? { input: normalizedInput } : {}),
      ...(input.organizationSkillPaths !== undefined
        ? { organizationSkillPaths: input.organizationSkillPaths }
        : {}),
      ...(normalizedAttachments.length > 0 ? { attachments: normalizedAttachments } : {}),
      ...(modelForTurn !== undefined ? { modelSelection: modelForTurn } : {}),
      ...(input.interactionMode !== undefined ? { interactionMode: input.interactionMode } : {}),
    };
  });

  const maybeGenerateAndRenameWorktreeBranchForFirstTurn = Effect.fn(
    "maybeGenerateAndRenameWorktreeBranchForFirstTurn",
  )(function* (input: {
    readonly threadId: ThreadId;
    readonly branch: string | null;
    readonly worktreePath: string | null;
    readonly messageText: string;
    readonly attachments?: ReadonlyArray<ChatAttachment>;
  }) {
    if (!input.branch || !input.worktreePath) {
      return;
    }
    if (!isTemporaryWorktreeBranch(input.branch)) {
      return;
    }

    const oldBranch = input.branch;
    const cwd = input.worktreePath;
    const attachments = input.attachments ?? [];
    yield* Effect.gen(function* () {
      const settings = yield* projectSettingsForThread(input.threadId);
      const modelSelection =
        settings.sourceControlWriterModelSelection === null
          ? settings.textGenerationModelSelection
          : resolveSourceControlWriterModelSelection(
              settings,
              yield* providerRegistry.getProviders,
            );

      const generated = yield* textGeneration.generateBranchName({
        cwd,
        message: input.messageText,
        ...(attachments.length > 0 ? { attachments } : {}),
        modelSelection,
      });
      if (!generated) return;

      const targetBranch = buildGeneratedWorktreeBranchName(generated.branch);
      if (targetBranch === oldBranch) return;

      const renamed = yield* gitWorkflow.renameBranch({ cwd, oldBranch, newBranch: targetBranch });
      yield* orchestrationEngine.dispatch({
        type: "thread.meta.update",
        commandId: yield* serverCommandId("worktree-branch-rename"),
        threadId: input.threadId,
        branch: renamed.branch,
        worktreePath: cwd,
      });
      yield* vcsStatusBroadcaster.refreshStatus(cwd).pipe(Effect.ignoreCause({ log: true }));
    }).pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("provider command reactor failed to generate or rename worktree branch", {
          threadId: input.threadId,
          cwd,
          oldBranch,
          cause: Cause.pretty(cause),
        }),
      ),
    );
  });

  const maybeGenerateThreadTitleForFirstTurn = Effect.fn("maybeGenerateThreadTitleForFirstTurn")(
    function* (input: {
      readonly threadId: ThreadId;
      readonly cwd: string;
      readonly messageText: string;
      readonly attachments?: ReadonlyArray<ChatAttachment>;
      readonly titleSeed?: string;
      readonly expectedTitle: string;
      readonly expectedVersion: CommandId | null;
    }) {
      const attachments = input.attachments ?? [];
      yield* Effect.gen(function* () {
        const { textGenerationModelSelection: modelSelection } = yield* projectSettingsForThread(
          input.threadId,
        );

        const generated = yield* textGeneration
          .generateThreadTitle({
            cwd: input.cwd,
            message: input.messageText,
            ...(attachments.length > 0 ? { attachments } : {}),
            modelSelection,
          })
          .pipe(
            Effect.retry({
              times: 2,
              schedule: Schedule.exponential("2 seconds"),
            }),
          );
        if (!generated) return;

        const thread = yield* resolveThreadShell(input.threadId);
        if (!thread) return;
        if (!canReplaceThreadTitle(thread.title, input.titleSeed)) {
          return;
        }

        yield* orchestrationEngine.dispatch({
          type: "thread.title.generate.complete",
          commandId: yield* serverCommandId("thread-title-rename"),
          threadId: input.threadId,
          title: generated.title === DEFAULT_THREAD_TITLE ? input.expectedTitle : generated.title,
          expectedTitle: input.expectedTitle,
          expectedVersion: input.expectedVersion,
          needsRefinement:
            generated.needsRefinement === true || generated.title === DEFAULT_THREAD_TITLE,
        });
      }).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("provider command reactor failed to generate or rename thread title", {
            threadId: input.threadId,
            cwd: input.cwd,
            cause: Cause.pretty(cause),
          }),
        ),
      );
    },
  );

  const maybeRefineThreadTitle = Effect.fn("maybeRefineThreadTitle")(function* (
    threadId: ThreadId,
  ) {
    const thread = yield* resolveThreadShell(threadId);
    if (
      !thread?.titleState?.needsRefinement ||
      thread.titleState.source !== "generated" ||
      thread.titleRegeneration != null ||
      thread.latestTurn?.state !== "completed" ||
      thread.session?.status !== "ready"
    )
      return;
    const detail = yield* resolveThreadDetail(threadId);
    if (!detail || detail.messages.filter((message) => message.role === "user").length !== 1)
      return;
    yield* orchestrationEngine.dispatch({
      type: "thread.title.refine",
      commandId: yield* serverCommandId("thread-title-refine"),
      threadId,
      expectedVersion: thread.titleState.version,
    });
  });

  const regenerateThreadTitle = Effect.fn("regenerateThreadTitle")(function* (
    event: Extract<ProviderIntentEvent, { type: "thread.meta-updated" }>,
    requestId: CommandId,
  ) {
    if (event.payload.regenerateTitle !== true) {
      return { _tag: "Superseded" } as const;
    }

    const thread = yield* resolveThreadDetail(event.payload.threadId);
    if (!thread || thread.titleRegeneration?.requestId !== requestId) {
      return { _tag: "Superseded" } as const;
    }

    const { message, attachments } = formatThreadTitleContext(thread.messages);
    if (message.length === 0) {
      return { _tag: "Completed", title: undefined } as const;
    }

    const previousTitle = event.payload.previousTitle ?? thread.title;
    if (thread.title !== previousTitle) {
      return { _tag: "Superseded" } as const;
    }
    const project = yield* resolveProject(thread.projectId);
    const cwd =
      resolveThreadWorkspaceCwd({
        thread,
        projects: project ? [project] : [],
      }) ?? process.cwd();
    const { textGenerationModelSelection: modelSelection } = vmTextGenerationSettings(
      resolveProjectSettings(yield* serverSettingsService.getSettings, thread.projectId).settings,
      thread.modelSelection,
      vmMode,
    );
    const generated = yield* textGeneration.generateThreadTitle({
      cwd,
      message,
      previousTitle,
      ...(attachments.length > 0 ? { attachments } : {}),
      modelSelection,
    });
    if (generated.title === DEFAULT_THREAD_TITLE || generated.title === previousTitle) {
      return { _tag: "Completed", title: undefined } as const;
    }

    const latestThread = yield* resolveThreadShell(event.payload.threadId);
    if (
      !latestThread ||
      latestThread.titleRegeneration?.requestId !== requestId ||
      latestThread.title !== previousTitle
    ) {
      return { _tag: "Superseded" } as const;
    }

    return { _tag: "Completed", title: generated.title } as const;
  });
  const dispatchThreadTitleRegenerationCompletion = Effect.fn(
    "dispatchThreadTitleRegenerationCompletion",
  )(function* (input: {
    readonly threadId: ThreadId;
    readonly requestId: CommandId;
    readonly title?: string;
  }) {
    yield* orchestrationEngine.dispatch({
      type: "thread.title.regeneration.complete",
      commandId: yield* serverCommandId("thread-title-regeneration-complete"),
      threadId: input.threadId,
      requestId: input.requestId,
      ...(input.title !== undefined ? { title: input.title } : {}),
    });
  });
  const findPendingThreadTitles = Effect.fn("findPendingThreadTitles")(function* () {
    const readModel = yield* projectionSnapshotQuery.getCommandReadModel();
    return {
      interruptedRegenerations: readModel.threads.flatMap((thread) => {
        const requestId = thread.titleRegeneration?.requestId;
        return requestId === undefined ? [] : [{ threadId: thread.id, requestId }];
      }),
      refinementThreadIds: readModel.threads
        .filter((thread) => thread.titleState?.needsRefinement)
        .map((thread) => thread.id),
    };
  });
  const clearInterruptedThreadTitleRegenerations = Effect.fn(
    "clearInterruptedThreadTitleRegenerations",
  )(function* (
    interrupted: ReadonlyArray<{ readonly threadId: ThreadId; readonly requestId: CommandId }>,
  ) {
    yield* Effect.forEach(
      interrupted,
      ({ threadId, requestId }) => {
        return dispatchThreadTitleRegenerationCompletion({
          threadId,
          requestId,
        }).pipe(
          Effect.catchCause((cause) => {
            if (Cause.hasInterruptsOnly(cause)) {
              return Effect.interrupt;
            }
            return Effect.logWarning(
              "provider command reactor failed to clear interrupted title regeneration",
              {
                threadId,
                cause: Cause.pretty(cause),
              },
            );
          }),
        );
      },
      { discard: true },
    );
  });
  const processThreadTitleRegenerationSafely = Effect.fn("processThreadTitleRegenerationSafely")(
    function* (event: Extract<ProviderIntentEvent, { type: "thread.meta-updated" }>) {
      if (event.payload.regenerateTitle !== true) {
        return;
      }

      const requestId = event.payload.titleRegeneration?.requestId ?? event.commandId;
      if (requestId === null) {
        return;
      }
      const result = yield* regenerateThreadTitle(event, requestId).pipe(
        Effect.catchCauseIf(
          (cause) => !Cause.hasInterruptsOnly(cause),
          (cause) =>
            Effect.logWarning("provider command reactor failed to regenerate thread title", {
              threadId: event.payload.threadId,
              cause: Cause.pretty(cause),
            }).pipe(Effect.as({ _tag: "Completed", title: undefined } as const)),
        ),
      );
      if (result._tag === "Superseded") {
        return;
      }

      const completion = {
        threadId: event.payload.threadId,
        requestId,
        ...(result.title !== undefined ? { title: result.title } : {}),
      };
      yield* dispatchThreadTitleRegenerationCompletion(completion).pipe(
        Effect.catchCauseIf(
          (cause) => !Cause.hasInterruptsOnly(cause),
          (cause) =>
            Effect.logWarning("provider command reactor retrying title regeneration completion", {
              threadId: event.payload.threadId,
              cause: Cause.pretty(cause),
            }).pipe(Effect.andThen(dispatchThreadTitleRegenerationCompletion(completion))),
        ),
      );
    },
    (effect, event) =>
      effect.pipe(
        Effect.catchCauseIf(
          (cause) => !Cause.hasInterruptsOnly(cause),
          (cause) =>
            Effect.logWarning("provider command reactor failed to complete title regeneration", {
              threadId: event.payload.threadId,
              cause: Cause.pretty(cause),
            }),
        ),
      ),
  );
  const threadTitleRegenerationWorker = yield* makeDrainableWorker(
    processThreadTitleRegenerationSafely,
  );

  const processTurnStartRequested = Effect.fn("processTurnStartRequested")(function* (
    receivedEvent: Extract<ProviderIntentEvent, { type: "thread.turn-start-requested" }>,
  ) {
    const resumed =
      receivedEvent.commandId !== null ? resumedTurnStarts.get(receivedEvent.commandId) : undefined;
    const event = resumed ? { ...receivedEvent, payload: resumed.event.payload } : receivedEvent;
    const key = turnStartKeyForEvent(event);
    const parentAdmissionId = yield* CheckoutAdmission;
    const completeAcceptedStart = Effect.gen(function* () {
      let id = parentAdmissionId;
      while (id) {
        const admitted = yield* captures.getAdmission(id);
        if (!admitted) break;
        yield* captures.completeUnboundRequest(id);
        id = admitted.parentAdmissionId ?? undefined;
      }
    });
    let crossedProviderBoundary = false;
    if (yield* hasHandledTurnStartRecently(key)) {
      return;
    }

    const thread = yield* resolveThreadShell(event.payload.threadId);
    if (!thread) {
      return;
    }
    const turnStart = yield* projectionSnapshotQuery.getTurnStartMessage({
      threadId: thread.id,
      messageId: event.payload.messageId,
    });
    if (Option.isNone(turnStart) || turnStart.value.message.role !== "user") {
      yield* completeAcceptedStart;
      yield* appendProviderFailureActivity({
        threadId: event.payload.threadId,
        kind: "provider.turn.start.failed",
        summary: "Provider turn start failed",
        detail: `User message '${event.payload.messageId}' was not found for turn start request.`,
        turnId: null,
        createdAt: event.payload.createdAt,
        requestId: event.payload.messageId,
      });
      return;
    }
    const { message, hasOtherUserMessages } = turnStart.value;
    const appendTurnStartFailure = (summary: string, detail: string) =>
      (!crossedProviderBoundary && parentAdmissionId ? completeAcceptedStart : Effect.void).pipe(
        Effect.andThen(
          appendProviderFailureActivity({
            threadId: event.payload.threadId,
            kind: "provider.turn.start.failed",
            summary,
            detail,
            turnId: null,
            createdAt: event.payload.createdAt,
            requestId: event.payload.messageId,
          }),
        ),
      );
    if (resumed && turnsAfterCompaction.get(event.payload.threadId) !== resumed.queued) {
      return yield* appendTurnStartFailure(
        "Queued message was not sent",
        "The queued message was canceled before it could resume. Send it again to continue.",
      );
    }

    const handleTurnStartFailure = Effect.fnUntraced(function* (cause: Cause.Cause<unknown>) {
      if (Cause.hasInterruptsOnly(cause)) {
        return;
      }
      const failure = Cause.findErrorOption(cause);
      const executionFailure =
        Option.isSome(failure) && isProviderExecutionError(failure.value)
          ? failure.value
          : undefined;
      if (executionFailure?.waitingForCheckout && !executionFailure.uncertain) {
        turnsAfterCheckoutCapture.set(key, event);
        yield* Cache.invalidate(handledTurnStartKeys, key);
        return;
      }
      if (
        parentAdmissionId &&
        (!crossedProviderBoundary ||
          executionFailure?.uncertain === false ||
          (Option.isSome(failure) &&
            (isProviderAdapterValidationError(failure.value) ||
              isProviderAdapterSessionNotFoundError(failure.value) ||
              isProviderValidationError(failure.value))))
      )
        yield* completeAcceptedStart;
      const detail = formatFailureDetail(cause);
      // Preserve the turn this follow-up targeted, even if it finished while
      // the steer was being rejected. A failed new turn still needs an error state.
      yield* (
        thread.session?.status === "running" || thread.session?.activeTurnId != null
          ? Effect.void
          : setThreadSessionErrorOnTurnStartFailure({
              threadId: event.payload.threadId,
              detail,
              createdAt: event.payload.createdAt,
            })
      ).pipe(
        Effect.flatMap(() => appendTurnStartFailure("Provider turn start failed", detail)),
        Effect.asVoid,
      );
    });

    const recoverTurnStartFailure = (cause: Cause.Cause<unknown>) =>
      handleTurnStartFailure(cause).pipe(
        Effect.catchCause((recoveryCause) =>
          Effect.logWarning("provider command reactor failed to recover turn start failure", {
            eventType: event.type,
            threadId: event.payload.threadId,
            cause: Cause.pretty(recoveryCause),
            originalCause: Cause.pretty(cause),
          }),
        ),
      );

    const authCommandHandled = yield* Effect.gen(function* () {
      // Native account commands belong to the thread's existing provider session.
      const instanceId =
        thread.session?.providerInstanceId ??
        event.payload.modelSelection?.instanceId ??
        thread.modelSelection.instanceId;
      const handled = yield* providerAuthService.tryHandlePromptCommand({
        instanceId,
        text: message.text,
        hasAttachments: (message.attachments?.length ?? 0) > 0,
      });
      if (!handled) {
        return false;
      }

      const instanceInfo = yield* providerService.getInstanceInfo(instanceId);
      yield* setThreadSession({
        threadId: thread.id,
        session: {
          threadId: thread.id,
          status: "stopped",
          providerName: instanceInfo.driverKind,
          providerInstanceId: instanceId,
          runtimeMode: thread.runtimeMode,
          activeTurnId: null,
          lastError: null,
          updatedAt: event.payload.createdAt,
        },
        createdAt: event.payload.createdAt,
      });
      yield* orchestrationEngine.dispatch({
        type: "thread.activity.append",
        commandId: yield* serverCommandId("provider-sign-out"),
        threadId: thread.id,
        activity: {
          id: yield* serverEventId(),
          tone: "info",
          kind: "provider.auth.signed-out",
          summary: "Provider signed out",
          payload: { providerInstanceId: instanceId },
          turnId: null,
          createdAt: event.payload.createdAt,
        },
        createdAt: event.payload.createdAt,
      });
      return true;
    }).pipe(Effect.catchCause((cause) => recoverTurnStartFailure(cause).pipe(Effect.as(true))));
    if (authCommandHandled) {
      if (parentAdmissionId) yield* captures.complete(parentAdmissionId);
      return;
    }

    yield* ensureThreadWorktree(thread);

    const isCompactCommand =
      !event.payload.organizationSkillPaths?.length && isCompactCommandMessage(message);
    if (!hasOtherUserMessages && !isCompactCommand) {
      const project = yield* resolveProject(thread.projectId);
      const generationCwd =
        resolveThreadWorkspaceCwd({
          thread,
          projects: project ? [project] : [],
        }) ?? process.cwd();
      const generationInput = {
        messageText: assistantCitationsToPlainText(message.text),
        ...(message.attachments !== undefined ? { attachments: message.attachments } : {}),
        ...(event.payload.titleSeed !== undefined ? { titleSeed: event.payload.titleSeed } : {}),
      };

      yield* maybeGenerateAndRenameWorktreeBranchForFirstTurn({
        threadId: event.payload.threadId,
        branch: thread.branch,
        worktreePath: thread.worktreePath,
        ...generationInput,
      }).pipe(Effect.forkScoped);

      if (
        thread.titleState?.source !== "manual" &&
        canReplaceThreadTitle(thread.title, event.payload.titleSeed)
      ) {
        yield* maybeGenerateThreadTitleForFirstTurn({
          threadId: event.payload.threadId,
          cwd: generationCwd,
          expectedTitle: thread.title,
          expectedVersion: thread.titleState?.version ?? null,
          ...generationInput,
        }).pipe(Effect.forkScoped);
      }
    }

    let compactionSessionEnsured = false;
    let nativeCompactionCompleted = false;
    const handleCompactionFailure = (cause: Cause.Cause<unknown>) => {
      if (Cause.hasInterruptsOnly(cause)) {
        return Effect.void;
      }
      const detail = formatFailureDetail(cause);
      if (!compactionSessionEnsured) {
        return setThreadSessionErrorOnTurnStartFailure({
          threadId: event.payload.threadId,
          detail,
          createdAt: event.payload.createdAt,
        }).pipe(
          Effect.flatMap(() => appendTurnStartFailure("Context compaction failed", detail)),
          Effect.asVoid,
        );
      }
      return appendTurnStartFailure("Context compaction failed", detail).pipe(
        Effect.ensuring(
          restoreCompaction(event.payload.threadId).pipe(
            Effect.catchCause((restoreCause) =>
              Effect.logWarning("failed to restore provider session after compaction failure", {
                threadId: event.payload.threadId,
                cause: Cause.pretty(restoreCause),
              }),
            ),
          ),
        ),
        Effect.asVoid,
      );
    };
    const recoverCompactionFailure = (cause: Cause.Cause<unknown>) => {
      const failure = Cause.findErrorOption(cause);
      const rejected =
        parentAdmissionId &&
        Option.isSome(failure) &&
        (isProviderAdapterValidationError(failure.value) ||
          isProviderAdapterSessionNotFoundError(failure.value) ||
          isProviderValidationError(failure.value))
          ? captures
              .getAdmission(parentAdmissionId)
              .pipe(
                Effect.flatMap((admission) =>
                  admission?.turnId === null ? captures.complete(parentAdmissionId) : Effect.void,
                ),
              )
          : Effect.void;
      return rejected.pipe(
        Effect.andThen(handleCompactionFailure(cause)),
        Effect.catchCause((recoveryCause) =>
          Effect.logWarning("provider command reactor failed to recover compaction failure", {
            eventType: event.type,
            threadId: event.payload.threadId,
            cause: Cause.pretty(recoveryCause),
            originalCause: Cause.pretty(cause),
          }),
        ),
      );
    };
    if (isCompactCommand) {
      if (!hasOtherUserMessages) {
        return yield* appendTurnStartFailure(
          "Context compaction failed",
          "Context compaction requires an existing conversation.",
        );
      }
      const latestThread = yield* resolveThreadShell(event.payload.threadId);
      if (
        compactingThreadIds.has(event.payload.threadId) ||
        turnsAfterCompaction.has(event.payload.threadId) ||
        latestThread?.session?.status === "starting" ||
        latestThread?.session?.status === "running"
      ) {
        yield* appendTurnStartFailure(
          "Context compaction failed",
          "Context compaction is unavailable while a provider turn is running.",
        );
        return;
      }
      compactingThreadIds.add(event.payload.threadId);
      const clearCompacting = Effect.sync(
        () => void compactingThreadIds.delete(event.payload.threadId),
      );
      yield* Effect.gen(function* () {
        yield* ensureSessionForThread(
          event.payload.threadId,
          event.payload.createdAt,
          event.payload.modelSelection !== undefined
            ? { modelSelection: event.payload.modelSelection, pendingTurnStart: true }
            : { pendingTurnStart: true },
        );
        compactionSessionEnsured = true;
        if (event.payload.modelSelection !== undefined) {
          threadModelSelections.set(event.payload.threadId, event.payload.modelSelection);
        }
        crossedProviderBoundary = true;
        const result = yield* providerService.compactThread(
          event.payload.threadId,
          event.payload.modelSelection,
          event.payload.messageId,
        );
        nativeCompactionCompleted = result.type === "native";
        if (result.type === "turn" && result.outcome !== "completed") {
          return yield* new ProviderAdapterRequestError({
            provider: "unknown",
            method: "turn/start",
            detail: `Context compaction ended with ${result.outcome}.`,
          });
        }
      }).pipe(
        Effect.andThen(restoreCompaction(event.payload.threadId, true)),
        Effect.andThen(
          Effect.suspend(() =>
            nativeCompactionCompleted && parentAdmissionId
              ? captures.complete(parentAdmissionId)
              : Effect.void,
          ),
        ),
        Effect.andThen(clearCompacting),
        Effect.andThen(resumeTurnsAfterCompaction(event.payload.threadId)),
        Effect.catchCause((cause) =>
          recoverCompactionFailure(cause).pipe(
            Effect.ensuring(clearCompacting),
            Effect.andThen(
              cancelTurnsAfterCompaction(
                event.payload.threadId,
                "Context compaction failed. Send this message again to continue.",
              ),
            ),
          ),
        ),
        Effect.forkScoped,
      );
      return;
    }
    if (
      !resumed &&
      (compactingThreadIds.has(event.payload.threadId) ||
        turnsAfterCompaction.has(event.payload.threadId))
    ) {
      const queued = turnsAfterCompaction.get(event.payload.threadId) ?? [];
      queued.push(event);
      turnsAfterCompaction.set(event.payload.threadId, queued);
      return;
    }
    const sendTurnRequest = yield* buildSendTurnRequestForThread({
      allowPersonalSteer: true,
      issueTrackerAuthorizationId: event.payload.issueTrackerAuthorizationId,
      organizationSkillPaths: event.payload.organizationSkillPaths,
      requirePersonalAuthorization: Boolean(event.payload.issueTrackerAuthorizationId),
      threadId: event.payload.threadId,
      messageText: attributedPrompt(
        projectComposerContextForProvider({
          text: message.text,
          records: message.context?.records ?? [],
        }),
        message,
      ),
      ...(message.attachments !== undefined ? { attachments: message.attachments } : {}),
      ...(event.payload.modelSelection !== undefined
        ? { modelSelection: event.payload.modelSelection }
        : {}),
      interactionMode: event.payload.interactionMode,
      createdAt: event.payload.createdAt,
    }).pipe(
      Effect.asSome,
      Effect.catchCause((cause) => handleTurnStartFailure(cause).pipe(Effect.as(Option.none()))),
    );

    if (Option.isNone(sendTurnRequest)) {
      return;
    }

    crossedProviderBoundary = true;
    const send = providerService
      .sendTurn({
        ...sendTurnRequest.value,
        ...(message.workflowOrigin ? { literalSkillMentions: true } : {}),
      })
      .pipe(Effect.asVoid, Effect.catchCause(recoverTurnStartFailure));
    // The forked send settles `sent` from here on, so drop the entry the post-processing hook uses.
    if (resumed && event.commandId !== null) resumedTurnStarts.delete(event.commandId);
    yield* send.pipe(
      Effect.ensuring(resumed ? Deferred.succeed(resumed.sent, undefined) : Effect.void),
      Effect.forkScoped,
    );
  });

  const startTurnWithCheckoutAdmission = Effect.fnUntraced(function* (event: QueuedTurnStart) {
    const thread = yield* resolveThreadShell(event.payload.threadId);
    if (!thread) return;
    const workId = `request:${event.commandId ?? event.eventId}`;
    const prior = yield* captures.lookupAdmission(thread.id, workId, "provider");
    let admissionId = prior?.admissionId;
    if (!admissionId) {
      const scope = yield* threadCheckoutScope(thread);
      if (!scope) return;
      const admitted = yield* captures
        .admit({ ...scope, threadId: thread.id, workId, kind: "provider" })
        .pipe(
          Effect.catchTag("CheckoutCaptureError", (error) => {
            if (!error.waitingForCheckout) return Effect.fail(error);
            turnsAfterCheckoutCapture.set(turnStartKeyForEvent(event), event);
            return Effect.void;
          }),
        );
      if (!admitted) return;
      admissionId = admitted.admissionId;
    }
    turnsAfterCheckoutCapture.delete(turnStartKeyForEvent(event));
    const start = processTurnStartRequested(event).pipe(
      Effect.provideService(CheckoutAdmission, admissionId),
    );
    yield* thread.worktreePath
      ? withWorkspaceLease(path.resolve(thread.worktreePath), start)
      : start;
  });

  // This set owns only live fibers. The engine owns every durable queue transition.
  const executingPromptAttempts = new Set<CommandId>();
  const readPromptThread = (threadId: ThreadId) =>
    projectionSnapshotQuery.getThreadDetailById(threadId).pipe(Effect.map(Option.getOrUndefined));
  const deliverPrompt = Effect.fn("deliverPrompt")(function* (
    threadId: ThreadId,
    attemptId: CommandId,
  ) {
    const parent = yield* captures.lookupAdmission(threadId, `request:${attemptId}`, "provider");
    let crossedProviderBoundary = false;
    let secretBearing = false;
    let observedCompactionTerminal = false;
    let admittedTurnId: TurnId | undefined;
    const terminalTurns = new Set<TurnId>();
    yield* providerService.streamEvents.pipe(
      Stream.runForEach((event) =>
        Effect.sync(() => {
          if (
            event.threadId === threadId &&
            event.turnId !== undefined &&
            (event.type === "turn.completed" || event.type === "turn.aborted")
          )
            terminalTurns.add(event.turnId);
        }),
      ),
      Effect.forkScoped({ startImmediately: true }),
    );
    const run = Effect.gen(function* () {
      yield* deletion.drainThrough(yield* orchestrationEngine.latestSequence, threadId);
      const thread = yield* readPromptThread(threadId);
      const queue = thread?.promptQueue;
      const handoff = queue?.handoff;
      const prompt = queue?.entries.find((entry) => entry.messageId === handoff?.messageId);
      if (
        !thread ||
        !queue ||
        !handoff ||
        handoff.attemptId !== attemptId ||
        !prompt ||
        prompt.kind === "move"
      )
        return;
      const release = (detail: string, pause = false) =>
        Effect.flatMap(promptNow, (createdAt) =>
          orchestrationEngine.dispatch({
            type: "thread.prompt.release",
            commandId: CommandId.make(`${attemptId}:release`),
            threadId,
            attemptId,
            detail,
            pause,
            createdAt,
          }),
        );
      if (prompt.expectedVmPlacement) {
        const owner = yield* executionFence.get(threadId);
        if (
          !vmMode ||
          owner?.environmentId !== prompt.expectedVmPlacement.environmentId ||
          owner.generation !== prompt.expectedVmPlacement.generation
        ) {
          yield* release("This prompt can only run in the private VM it was sent to.", true);
          return;
        }
      }
      if (
        (queue.preparation !== undefined && queue.preparation.state !== "ready") ||
        queue.revision !== handoff.controlRevision ||
        (handoff.mode === "next-turn" && !queue.enabled)
      ) {
        yield* release("Stopped before provider handoff.");
        return;
      }
      const continuation = yield* workflowAttempt(threadId, prompt.messageId);
      const followUpBinding =
        !continuation && (yield* WorkflowVmGuest)
          ? yield* workflows.getVmBindingForThread(threadId)
          : null;
      const followUpUserId = followUpBinding
        ? (prompt.editedBy ?? prompt.author)?.userId
        : undefined;
      const resolveFollowUp = workflowVmAttempts.resolveFollowUp;
      const followUpEnvironment =
        followUpBinding && followUpUserId && resolveFollowUp
          ? yield* resolveFollowUp(followUpBinding, followUpUserId)
          : null;
      if (followUpBinding && !followUpEnvironment) {
        const cardClosed =
          followUpBinding.cardId !== undefined && followUpUserId !== undefined && !!resolveFollowUp;
        yield* release(
          cardClosed
            ? CARD_CONVERSATION_CLOSED
            : "This workflow VM follow-up prompt is no longer authorized.",
        );
        yield* orchestrationEngine.dispatch({
          type: "thread.prompt.remove",
          commandId: CommandId.make(`${attemptId}:not-authorized`),
          threadId,
          messageId: prompt.messageId,
          expectedRevision: prompt.revision,
          createdAt: yield* promptNow,
        });
        yield* appendProviderFailureActivity({
          threadId,
          kind: "provider.turn.start.failed",
          summary: cardClosed ? "Message not sent" : "Follow-up prompt rejected",
          detail: cardClosed
            ? CARD_CONVERSATION_CLOSED
            : "The sender no longer has access to continue this workflow VM.",
          turnId: null,
          createdAt: yield* promptNow,
        });
        return;
      }
      if (followUpBinding && handoff.mode !== "next-turn") {
        yield* release("This workflow prompt must wait for its own turn.");
        return;
      }
      const withFollowUpActor = Effect.provideService(
        CurrentWorkflowVmFollowUpActor,
        followUpUserId,
      );
      const workflowRun = continuation ? yield* workflows.get(continuation.jobId) : null;
      if (
        workflowRun?.runtime.kind === "vm" &&
        !(yield* workflowBaselineAvailable(
          workflowRun.runtime,
          workflowBaselineRef(workflowRun),
          workflowRun.worktreePath,
          queue.preparation?.attemptId ?? null,
        ))
      ) {
        return yield* new ProviderAdapterValidationError({
          provider: "codex",
          operation: "sendTurn",
          issue: unavailableWorkflowBaseline,
        });
      }
      const isCompact =
        !prompt.organizationSkillPaths?.length &&
        prompt.attachments.length === 0 &&
        prompt.text.trim().toLowerCase() === "/compact";
      if (
        handoff.mode === "steer" &&
        (isCompact ||
          prompt.runtimeMode !== thread.runtimeMode ||
          prompt.interactionMode !== thread.interactionMode ||
          thread.session?.status !== "running" ||
          thread.session.activeTurnId !== handoff.expectedTurnId)
      ) {
        yield* release("Steer target or settings changed. This prompt remains queued.");
        return;
      }
      if (handoff.mode === "next-turn") {
        if (!followUpBinding) yield* ensureThreadWorktree(thread);
        if (
          !followUpBinding &&
          !isCompact &&
          !thread.messages.some((message) => message.role === "user")
        ) {
          const project = yield* resolveProject(thread.projectId);
          const cwd =
            resolveThreadWorkspaceCwd({ thread, projects: project ? [project] : [] }) ??
            process.cwd();
          const generationInput = {
            messageText: assistantCitationsToPlainText(prompt.text),
            attachments: prompt.attachments,
            ...(prompt.titleSeed ? { titleSeed: prompt.titleSeed } : {}),
          };
          yield* maybeGenerateAndRenameWorktreeBranchForFirstTurn({
            threadId,
            branch: thread.branch,
            worktreePath: thread.worktreePath,
            ...generationInput,
          }).pipe(Effect.forkIn(reactorScope));
          if (
            thread.titleState?.source !== "manual" &&
            canReplaceThreadTitle(thread.title, prompt.titleSeed)
          )
            yield* maybeGenerateThreadTitleForFirstTurn({
              threadId,
              cwd,
              expectedTitle: thread.title,
              expectedVersion: thread.titleState?.version ?? null,
              ...generationInput,
            }).pipe(Effect.forkIn(reactorScope));
        }
        if (thread.runtimeMode !== prompt.runtimeMode)
          yield* orchestrationEngine.dispatch({
            type: "thread.runtime-mode.set",
            commandId: CommandId.make(`${attemptId}:runtime`),
            threadId,
            runtimeMode: prompt.runtimeMode,
            createdAt: prompt.createdAt,
          });
        if (thread.interactionMode !== prompt.interactionMode)
          yield* orchestrationEngine.dispatch({
            type: "thread.interaction-mode.set",
            commandId: CommandId.make(`${attemptId}:interaction`),
            threadId,
            interactionMode: prompt.interactionMode,
            createdAt: prompt.createdAt,
          });
      }
      const contextText = projectComposerContextForProvider({
        text: prompt.text,
        records: prompt.context?.records ?? [],
      });
      // Native slash commands must remain the first token. Attribution labels are data,
      // never conversation roles, and are assembled only from server-stamped identities.
      const inputText = attributedPrompt(
        contextText,
        { ...prompt, steeredBy: handoff.steeredBy },
        true,
      );
      if (handoff.mode === "next-turn") {
        const beforeCommand = yield* readPromptThread(threadId);
        if (beforeCommand?.promptQueue?.handoff?.attemptId !== attemptId) return;
        if (
          (beforeCommand.promptQueue.preparation !== undefined &&
            beforeCommand.promptQueue.preparation.state !== "ready") ||
          beforeCommand.promptQueue.revision !== handoff.controlRevision ||
          !beforeCommand.promptQueue.enabled
        ) {
          yield* release("Stopped before provider command handoff.");
          return;
        }
        const instanceId = prompt.modelSelection?.instanceId ?? thread.modelSelection.instanceId;
        crossedProviderBoundary = true;
        const handled = yield* providerAuthService.tryHandlePromptCommand({
          instanceId,
          text: prompt.text,
          hasAttachments: prompt.attachments.length > 0,
        });
        if (!handled) crossedProviderBoundary = false;
        if (handled) {
          const turnId = TurnId.make(`local-command:${attemptId}`);
          yield* orchestrationEngine.dispatch({
            type: "thread.prompt.admit",
            commandId: CommandId.make(`${attemptId}:admit`),
            threadId,
            attemptId,
            turnId,
            evidence: "local-command",
            createdAt: yield* promptNow,
          });
          yield* orchestrationEngine.dispatch({
            type: "thread.queue.finalize",
            commandId: CommandId.make(`${attemptId}:local-finalized`),
            threadId,
            turnId,
            outcome: "completed",
            checkpoint: "skipped",
            createdAt: yield* promptNow,
          });
          const createdAt = yield* promptNow;
          yield* orchestrationEngine.dispatch({
            type: "thread.activity.append",
            commandId: CommandId.make(`${attemptId}:signed-out`),
            threadId,
            createdAt,
            activity: {
              id: yield* serverEventId(),
              kind: "provider.auth.signed-out",
              tone: "info",
              summary: "Provider signed out",
              turnId: null,
              createdAt,
              payload: { providerInstanceId: instanceId },
            },
          });
          crossedProviderBoundary = false;
          return;
        }
      }
      // A steer shares the running process. Only the same owner with the same
      // connection generations may add instructions to an authorized turn.
      if (handoff.mode === "steer") {
        const active = readMcpProviderSession(threadId);
        if (prompt.issueTrackerAuthorizationId || active?.issueTrackerAuthorizationId) {
          const previous = yield* readTurnAuthorization(
            active?.issueTrackerAuthorizationId,
            threadId,
          );
          const incoming = yield* readTurnAuthorization(
            prompt.issueTrackerAuthorizationId,
            threadId,
          );
          if (
            !previous ||
            !incoming ||
            active?.issueTrackerTurnComplete ||
            active?.issueTrackerTurnId !== handoff.expectedTurnId ||
            handoff.steeredBy?.userId !== previous.claims.ownerUserId ||
            previous.claims.ownerUserId !== incoming.claims.ownerUserId ||
            previous.claims.connections.jira !== incoming.claims.connections.jira ||
            previous.claims.connections.linear !== incoming.claims.connections.linear
          ) {
            yield* release(
              "This prompt uses different personal connections. Leave it queued for its own turn.",
            );
            return;
          }
        }
      }
      const workflowEnvironment = Effect.gen(function* () {
        if (!continuation) return null;
        const run = yield* workflows.get(continuation.jobId);
        if (run?.runtime.kind !== "vm") return null;
        const step = activeWorkflowStep(run);
        if (
          step?.kind !== "agent" ||
          handoff.mode !== "next-turn" ||
          !(yield* workflows.isVmFenceActive(run.runtime))
        )
          return yield* new ProviderAdapterValidationError({
            provider: "codex",
            operation: "sendTurn",
            issue: "This workflow VM no longer owns this Agent step.",
          });
        const binding = run.runtime;
        const stepGeneration = run.sequence?.generation ?? 0;
        const environment = yield* workflowVmAttempts
          .resolve(binding, {
            purpose: "agent",
            attemptId,
            commandId: attemptId,
            stepId: step.id,
            stepGeneration,
          })
          .pipe(
            Effect.mapError(
              (error) =>
                new ProviderAdapterValidationError({
                  provider: "codex",
                  operation: "sendTurn",
                  issue: error.message,
                }),
            ),
          );
        return {
          ...environment,
          authorizeInference: Effect.gen(function* () {
            const current = yield* workflows.get(binding.jobId);
            if (
              !current ||
              current.cancellationAttempt ||
              activeWorkflowStep(current)?.id !== step.id ||
              (current.sequence?.generation ?? 0) !== stepGeneration ||
              !(yield* workflows.isVmFenceActive(binding))
            )
              return false;
            return canContinueWorkflowVmInference(
              (yield* readPromptThread(threadId))?.promptQueue,
              handoff,
            );
          }).pipe(Effect.orElseSucceed(() => false)),
        };
      });
      const environment = followUpEnvironment ?? (yield* workflowEnvironment);
      secretBearing = environment?.hasSecrets === true;
      if (environment) {
        const beforeSession = (yield* readPromptThread(threadId))?.promptQueue;
        if (beforeSession?.handoff?.attemptId !== attemptId) return;
        if (
          (beforeSession.preparation !== undefined &&
            beforeSession.preparation.state !== "ready") ||
          beforeSession.preparation?.attemptId !== queue.preparation?.attemptId ||
          beforeSession.revision !== handoff.controlRevision ||
          !beforeSession.enabled
        ) {
          yield* release("Stopped before provider session handoff.");
          return;
        }
        yield* workflowAttempt(threadId, prompt.messageId, continuation?.jobId);
        if (
          workflowRun?.runtime.kind === "vm" &&
          !(yield* workflows.isVmFenceActive(workflowRun.runtime))
        ) {
          return yield* new ProviderAdapterValidationError({
            provider: "codex",
            operation: "sendTurn",
            issue: "This workflow VM no longer owns this Agent step.",
          });
        }
      }
      const request =
        handoff.mode === "steer"
          ? {
              threadId,
              input: inputText,
              organizationSkillPaths: prompt.organizationSkillPaths,
              attachments: prompt.attachments,
              modelSelection: prompt.modelSelection,
              interactionMode: prompt.interactionMode,
            }
          : yield* buildSendTurnRequestForThread({
              ...(continuation ? { workflowContinuation: continuation } : {}),
              issueTrackerAuthorizationId: prompt.issueTrackerAuthorizationId,
              organizationSkillPaths: prompt.organizationSkillPaths,
              requirePersonalAuthorization: Boolean(prompt.issueTrackerAuthorizationId),
              threadId,
              messageText: inputText,
              attachments: prompt.attachments,
              ...(prompt.modelSelection ? { modelSelection: prompt.modelSelection } : {}),
              interactionMode: prompt.interactionMode,
              createdAt: prompt.createdAt,
            }).pipe(
              Effect.provideService(CurrentWorkflowVmAttemptEnvironment, environment),
              withFollowUpActor,
            );
      const latest = yield* readPromptThread(threadId);
      if (latest?.promptQueue?.handoff?.attemptId !== attemptId) return;
      if (
        (latest.promptQueue.preparation !== undefined &&
          latest.promptQueue.preparation.state !== "ready") ||
        latest.promptQueue.revision !== handoff.controlRevision ||
        (handoff.mode === "next-turn" && !latest.promptQueue.enabled)
      ) {
        yield* release("Stopped before provider handoff.");
        return;
      }
      const onAdmitted = (
        result: { turnId: TurnId },
        evidence: "provider-ack" | "harness-dispatch",
      ) =>
        Effect.gen(function* () {
          yield* orchestrationEngine
            .dispatch({
              type: "thread.prompt.admit",
              commandId: CommandId.make(`${attemptId}:admit`),
              threadId,
              attemptId,
              turnId: result.turnId,
              evidence,
              createdAt: yield* promptNow,
            })
            .pipe(Effect.orDie);
          admittedTurnId = result.turnId;
          const current = yield* readPromptThread(threadId).pipe(Effect.orDie);
          if (
            current?.promptQueue &&
            ((current.promptQueue.preparation !== undefined &&
              current.promptQueue.preparation.state !== "ready") ||
              current.promptQueue.revision !== handoff.controlRevision ||
              (handoff.mode === "next-turn" && !current.promptQueue.enabled))
          ) {
            // Never wait on interrupt inside an adapter's admission lock.
            yield* providerService
              .interruptTurn({ threadId, turnId: result.turnId })
              .pipe(Effect.ignoreCause({ log: true }), Effect.forkIn(reactorScope));
          }
        });
      const beforeDispatch = Effect.gen(function* () {
        const current = yield* readPromptThread(threadId).pipe(Effect.orDie);
        const currentQueue = current?.promptQueue;
        if (
          !current ||
          currentQueue?.handoff?.attemptId !== attemptId ||
          currentQueue.revision !== handoff.controlRevision ||
          (currentQueue.preparation !== undefined && currentQueue.preparation.state !== "ready") ||
          (handoff.mode === "next-turn" && !currentQueue.enabled) ||
          (handoff.mode === "steer" &&
            (current.session?.status !== "running" ||
              current.session.activeTurnId !== handoff.expectedTurnId))
        ) {
          return yield* new ProviderAdapterValidationError({
            provider: current?.session?.providerName ?? "unknown",
            operation: "sendTurn",
            issue:
              "The prompt was stopped or its target changed before dispatch. It remains queued.",
          });
        }
        yield* workflowAttempt(threadId, prompt.messageId, continuation?.jobId);
        if (followUpEnvironment?.authorizeInference) {
          if (!(yield* followUpEnvironment.authorizeInference))
            return yield* new ProviderAdapterValidationError({
              provider: "codex",
              operation: "sendTurn",
              issue: "Workflow VM follow-up access changed.",
            });
        } else if (environment) yield* workflowEnvironment;
      });
      crossedProviderBoundary = true;
      if (isCompact) {
        if (
          handoff.mode === "steer" ||
          !thread.messages.some((message) => message.role === "user")
        ) {
          crossedProviderBoundary = false;
          yield* release("Compaction requires an idle existing conversation.", true);
          return;
        }
        compactingThreadIds.add(threadId);
        const compaction = yield* providerService
          .compactThread(threadId, prompt.modelSelection, prompt.messageId, {
            beforeDispatch,
            onAdmitted: (result, evidence) =>
              onAdmitted(result, evidence).pipe(
                Effect.tap(() =>
                  Effect.sync(() => {
                    admittedTurnId = result.turnId;
                  }),
                ),
              ),
          })
          .pipe(
            Effect.provideService(CurrentWorkflowVmAttemptEnvironment, environment),
            withFollowUpActor,
            Effect.ensuring(Effect.sync(() => void compactingThreadIds.delete(threadId))),
          );
        observedCompactionTerminal = true;
        if (compaction.type === "turn" && compaction.outcome !== "completed") {
          yield* appendProviderFailureActivity({
            threadId,
            kind: "provider.turn.start.failed",
            summary: "Context compaction failed",
            detail: `Context compaction ended with ${compaction.outcome}.`,
            turnId: compaction.turnId,
            createdAt: yield* promptNow,
          });
        }
        // Slash compaction is a real turn; CheckpointReactor owns its finalization.
        if (compaction.type === "native" && admittedTurnId)
          yield* orchestrationEngine.dispatch({
            type: "thread.queue.finalize",
            commandId: CommandId.make(`${attemptId}:compact-finalized`),
            threadId,
            turnId: admittedTurnId,
            outcome: "completed",
            checkpoint: "skipped",
            createdAt: yield* promptNow,
          });
        yield* restoreCompaction(threadId, true, admittedTurnId);
        if (compaction.type === "native" && parent) yield* captures.complete(parent.admissionId);
      } else {
        yield* providerService
          .sendTurn(
            {
              ...request,
              ...(continuation || prompt.workflowOrigin ? { literalSkillMentions: true } : {}),
              delivery: {
                attemptId,
                mode: handoff.mode,
                ...(handoff.expectedTurnId ? { expectedTurnId: handoff.expectedTurnId } : {}),
              },
            },
            { beforeDispatch, onAdmitted },
          )
          .pipe(
            Effect.provideService(CurrentWorkflowVmAttemptEnvironment, environment),
            withFollowUpActor,
          );
      }
    });
    yield* run.pipe(
      Effect.provideService(CheckoutAdmission, parent?.admissionId),
      Effect.catchCause((cause) =>
        Effect.gen(function* () {
          const detail = secretBearing
            ? "The managed Agent attempt failed. See the workflow's run status."
            : formatFailureDetail(cause);
          if (
            observedCompactionTerminal ||
            (admittedTurnId !== undefined && terminalTurns.has(admittedTurnId))
          ) {
            yield* setThreadSessionErrorOnTurnStartFailure({
              threadId,
              detail,
              ...(admittedTurnId ? { expectedPromptTurnId: admittedTurnId } : {}),
              createdAt: yield* promptNow,
            });
            yield* appendProviderFailureActivity({
              threadId,
              kind: "provider.turn.start.failed",
              summary: observedCompactionTerminal
                ? "Could not restore the session after compaction"
                : "The provider turn failed",
              detail,
              turnId: admittedTurnId ?? null,
              createdAt: yield* promptNow,
            });
            return;
          }
          const failure = Cause.findErrorOption(cause);
          const executionFailure =
            Option.isSome(failure) && isProviderExecutionError(failure.value)
              ? failure.value
              : undefined;
          const provenRejected =
            executionFailure !== undefined
              ? !executionFailure.uncertain
              : !crossedProviderBoundary ||
                (Option.isSome(failure) &&
                  (isProviderAdapterValidationError(failure.value) ||
                    isProviderAdapterSessionNotFoundError(failure.value) ||
                    isProviderValidationError(failure.value)));
          const waitingForCheckout =
            executionFailure?.waitingForCheckout === true && !executionFailure.uncertain;
          if (provenRejected && parent) yield* captures.complete(parent.admissionId);
          const current = yield* readPromptThread(threadId);
          if (provenRejected && current?.promptQueue?.handoff?.attemptId === attemptId) {
            yield* orchestrationEngine.dispatch({
              type: "thread.prompt.release",
              commandId: CommandId.make(`${attemptId}:release`),
              threadId,
              attemptId,
              detail,
              pause:
                !waitingForCheckout &&
                current.promptQueue.enabled &&
                current.promptQueue.handoff.mode === "next-turn",
              createdAt: yield* promptNow,
            });
          } else {
            yield* orchestrationEngine.dispatch({
              type: "thread.prompt.unknown",
              commandId: CommandId.make(`${attemptId}:unknown`),
              threadId,
              attemptId,
              detail,
              createdAt: yield* promptNow,
            });
          }
          if (waitingForCheckout) return;
          yield* appendProviderFailureActivity({
            threadId,
            kind: "provider.turn.start.failed",
            summary: provenRejected ? "Prompt remains queued" : "Prompt delivery needs review",
            detail,
            turnId: null,
            createdAt: yield* promptNow,
          });
        }),
      ),
      Effect.ensuring(
        Effect.suspend(() =>
          !crossedProviderBoundary && parent
            ? captures.complete(parent.admissionId).pipe(Effect.orDie)
            : Effect.void,
        ),
      ),
      Effect.ensuring(Effect.sync(() => void executingPromptAttempts.delete(attemptId))),
    );
  }, Effect.scoped);

  let startupQueuesRead = false;
  const startupQueueWakes = new Set<ThreadId>();
  const startupPromptAttempts = new Map<ThreadId, ReadonlyArray<CommandId>>();
  const advancePromptQueue = Effect.fn("advancePromptQueue")(function* (threadId: ThreadId) {
    if (!startupQueuesRead) {
      startupQueueWakes.add(threadId);
      return;
    }
    if (startupPromptAttempts.has(threadId)) return;
    const shell = yield* resolveThreadShell(threadId);
    if (!shell?.promptQueueSummary) return;
    const thread = yield* readPromptThread(threadId);
    const queue = thread?.promptQueue;
    if (!thread || !queue || thread.archivedAt !== null) return;
    // Move cancellation may remove the local head before the relay permits execution.
    if (
      (queue.handoff || (queue.entries.length > 0 && queue.entries[0]?.kind !== "move")) &&
      (yield* threadMoveSourceReopening(sql, threadId))
    )
      return;
    if (queue.handoff) {
      if (
        queue.entries.some((entry) => entry.state === "unknown") ||
        executingPromptAttempts.has(queue.handoff.attemptId)
      )
        return;
      executingPromptAttempts.add(queue.handoff.attemptId);
      const delivery = deliverPrompt(threadId, queue.handoff.attemptId);
      // Steer uses an existing session and must stay available while a provider
      // waits for the original turn to finish. Only startup owns the checkout.
      yield* (
        thread.worktreePath && queue.handoff.mode === "next-turn"
          ? withWorkspaceLease(path.resolve(thread.worktreePath), delivery)
          : delivery
      ).pipe(Effect.ignoreCause({ log: true }), Effect.forkIn(reactorScope));
      return;
    }
    const head = queue.entries[0];
    if (
      !head ||
      head.kind === "move" ||
      !queue.enabled ||
      (queue.preparation !== undefined && queue.preparation.state !== "ready") ||
      head.state !== "pending" ||
      queue.awaitingTurnId ||
      thread.session?.status === "running" ||
      thread.session?.status === "starting" ||
      compactingThreadIds.has(threadId)
    )
      return;
    const scope = yield* threadCheckoutScope(thread);
    if (scope) {
      const accepting = yield* captures.assertAccepting(scope).pipe(
        Effect.as(true),
        Effect.catchTag("CheckoutCaptureError", (error) =>
          error.waitingForCheckout ? Effect.succeed(false) : Effect.fail(error),
        ),
      );
      if (!accepting) return;
    }
    const run = yield* workflows.getByThread(threadId);
    const vmWorkflow = run?.runtime.kind === "vm";
    const expectedPreparation = queue.preparation
      ? { attemptId: queue.preparation.attemptId, revision: queue.preparation.revision }
      : null;
    const expected = {
      threadId,
      messageId: head.messageId,
      expectedRevision: head.revision,
      expectedControlRevision: queue.revision,
      ...(vmWorkflow ? { expectedPreparation } : {}),
    };
    const reject = Effect.fnUntraced(function* (detail: string) {
      yield* orchestrationEngine
        .dispatch({
          type: "thread.prompt.reject",
          commandId: yield* serverCommandId("prompt-reject"),
          ...expected,
          detail,
          createdAt: yield* promptNow,
        })
        .pipe(Effect.catchTag("ThreadExecutionFenceError", () => Effect.void));
    });
    const claim = Effect.gen(function* () {
      yield* orchestrationEngine
        .dispatch({
          type: "thread.prompt.claim",
          commandId: yield* serverCommandId("prompt-claim"),
          ...expected,
          createdAt: yield* promptNow,
        })
        .pipe(
          Effect.catchTags({
            OrchestrationCommandInvariantError: (error) =>
              error.reason === "queue-placement" ||
              (vmWorkflow && error.reason === "queue-provider")
                ? reject(error.detail)
                : Effect.void,
            ThreadExecutionFenceError: () => Effect.void,
          }),
        );
    });
    if (run?.runtime.kind !== "vm") return yield* claim;

    const binding = run.runtime;
    const cwd = run.worktreePath;
    if (!cwd) return yield* reject(unavailableWorkflowBaseline);
    // Startup, checkout releases and live queue events can all wake this thread.
    // Keep baseline capture and claim under the same lease so a stale wake cannot
    // overwrite the ref after another wake pinned it and handed off the prompt.
    yield* withWorkspaceLease(
      path.resolve(cwd),
      Effect.gen(function* () {
        const current = (yield* readPromptThread(threadId))?.promptQueue;
        if (
          !current ||
          !current.enabled ||
          current.handoff ||
          current.awaitingTurnId ||
          current.revision !== queue.revision ||
          current.entries[0]?.messageId !== head.messageId ||
          current.entries[0].revision !== head.revision ||
          current.preparation?.attemptId !== expectedPreparation?.attemptId ||
          current.preparation?.revision !== expectedPreparation?.revision
        )
          return;
        const checkpointRef = workflowBaselineRef(run);
        const attempt = yield* workflowAttempt(threadId, head.messageId, run.jobId).pipe(
          Effect.result,
        );
        if (attempt._tag === "Failure") {
          yield* reject(attempt.failure.issue);
          return;
        }
        const preparationAttemptId = expectedPreparation?.attemptId ?? null;
        if (
          !(yield* workflows.getCheckpointPinForRun(
            binding,
            "",
            checkpointRef,
            preparationAttemptId,
          ))
        ) {
          // A saved handoff may have reached Codex. Only a fresh run may capture a baseline.
          if (
            attempt.success?.firstSession &&
            (yield* workflows.canPinInitialCheckpoint(binding))
          ) {
            const captured = yield* checkpoints
              .captureCheckpoint({ cwd, checkpointRef, strictWorkflowCapture: true })
              .pipe(Effect.option);
            if (Option.isSome(captured) && captured.value.workflowIgnoreRules !== undefined) {
              yield* workflows.saveCheckpointPin(
                binding,
                "",
                0,
                {
                  ...captured.value,
                  checkpointRef,
                  baselineCommitId: captured.value.commitId,
                },
                preparationAttemptId,
                expectedPreparation?.revision ?? null,
                captured.value.workflowIgnoreRules,
              );
            }
          }
        }
        if (
          !(yield* workflowBaselineAvailable(binding, checkpointRef, cwd, preparationAttemptId))
        ) {
          yield* reject(unavailableWorkflowBaseline);
          return;
        }
        yield* claim;
      }),
    );
  });

  const processTurnInterruptRequested = Effect.fn("processTurnInterruptRequested")(function* (
    event: Extract<ProviderIntentEvent, { type: "thread.turn-interrupt-requested" }>,
  ) {
    yield* cancelTurnsAfterCompaction(
      event.payload.threadId,
      "Context compaction was interrupted. Send this message again to continue.",
    );
    const thread = yield* resolveThreadShell(event.payload.threadId);
    if (!thread) {
      return;
    }
    const session = thread.session;
    if (!session || session.status === "stopped") {
      // Queue pause also requests an interrupt when the provider is already stopped.
      return;
    }
    if (
      session.status === "ready" &&
      session.activeTurnId === null &&
      event.payload.turnId === undefined &&
      !thread.hasPendingApprovals &&
      !thread.hasPendingUserInput &&
      !thread.backgroundLiveness &&
      !compactingThreadIds.has(thread.id)
    ) {
      const current = yield* resolveThreadDetail(thread.id);
      const queue = current?.promptQueue;
      if (
        current?.session?.status === "ready" &&
        current.session.activeTurnId === null &&
        (!current.latestTurn ||
          (current.latestTurn.state !== "running" && current.latestTurn.completedAt !== null)) &&
        !compactingThreadIds.has(thread.id) &&
        !queue?.handoff &&
        !queue?.awaitingTurnId &&
        !queue?.admissions.length &&
        (!queue?.preparation || queue.preparation.settled) &&
        (!queue || queue.entries.every((entry) => entry.state === "pending"))
      ) {
        // Interrupting a missing idle runtime would recover it just to stop no turn.
        return;
      }
    }

    const recoverInterruptFailure = (cause: Cause.Cause<unknown>) => {
      if (Cause.hasInterruptsOnly(cause)) {
        return Effect.interrupt;
      }

      const detail = formatFailureDetail(cause);
      return Effect.gen(function* () {
        const latestThread = yield* resolveThreadShell(event.payload.threadId);
        const latestSession = latestThread?.session;
        if (
          !latestSession ||
          latestSession.status === "stopped" ||
          latestSession.status === "ready" ||
          (event.payload.turnId !== undefined &&
            latestSession.activeTurnId !== null &&
            latestSession.activeTurnId !== event.payload.turnId)
        ) {
          return;
        }

        yield* providerService.stopSession({ threadId: event.payload.threadId }).pipe(
          Effect.catchCause((stopCause) => {
            if (Cause.hasInterruptsOnly(stopCause)) {
              return Effect.interrupt;
            }
            return Effect.logWarning(
              "provider command reactor failed to stop session after interrupt failure",
              {
                threadId: event.payload.threadId,
                cause: Cause.pretty(stopCause),
                originalCause: Cause.pretty(cause),
              },
            );
          }),
        );
        const stoppedThread = yield* resolveThreadShell(event.payload.threadId);
        const stoppedSession = stoppedThread?.session;
        if (
          !stoppedSession ||
          stoppedSession.status === "stopped" ||
          stoppedSession.status === "ready" ||
          (event.payload.turnId !== undefined &&
            stoppedSession.activeTurnId !== null &&
            stoppedSession.activeTurnId !== event.payload.turnId)
        ) {
          return;
        }

        yield* setThreadSession({
          threadId: event.payload.threadId,
          session: {
            ...stoppedSession,
            status: "stopped",
            activeTurnId: null,
            lastError: detail,
            updatedAt: event.payload.createdAt,
          },
          createdAt: event.payload.createdAt,
        });
        yield* appendProviderFailureActivity({
          threadId: event.payload.threadId,
          kind: "provider.turn.interrupt.failed",
          summary: "Provider turn interrupt failed",
          detail,
          turnId: event.payload.turnId ?? null,
          createdAt: event.payload.createdAt,
        });
      });
    };

    // Orchestration turn ids are not provider turn ids, so interrupt by session.
    yield* providerService
      .interruptTurn({ threadId: event.payload.threadId })
      .pipe(Effect.catchCause(recoverInterruptFailure));
  });

  const deliverProviderResponse = Effect.fnUntraced(function* <E, R>(
    event: ProviderResponseEvent,
    activeTurnId: TurnId | null,
    send: (options?: {
      readonly liveSessionOnly: boolean;
    }) => Effect.Effect<void, ProviderServiceError>,
    onFailure: (cause: Cause.Cause<unknown>) => Effect.Effect<unknown, E, R>,
  ) {
    if (retryingWorkflowResponses.has(event.eventId)) return;
    const threadId = event.payload.threadId;
    const commandId = event.commandId;
    const supervisor = commandId?.startsWith("server:supervisor:");
    const run = supervisor ? yield* workflows.getByThread(threadId) : null;
    const actor =
      !supervisor && commandId && (yield* WorkflowVmGuest)
        ? yield* readRelayProviderResponseActor(sql, {
            commandId,
            threadId,
            requestId: event.payload.requestId,
            type:
              event.type === "thread.approval-response-requested"
                ? "thread.approval.respond"
                : "thread.user-input.respond",
          })
        : undefined;
    const operation =
      event.type === "thread.approval-response-requested" ? "approval" : "user-input";
    const followUpResponse =
      commandId && actor
        ? {
            threadId,
            workId: `provider:${operation}:${event.payload.requestId}`,
            userId: actor,
            commandId,
          }
        : undefined;
    const liveSessionOnly =
      followUpResponse || run?.runtime.kind === "vm" ? { liveSessionOnly: true } : undefined;
    yield* send(liveSessionOnly).pipe(
      Effect.provideService(CurrentWorkflowVmFollowUpResponse, followUpResponse),
      Effect.catchCause((cause) =>
        Effect.gen(function* () {
          if (Cause.hasInterruptsOnly(cause)) return yield* Effect.interrupt;
          const failure = Cause.findErrorOption(cause);
          if (
            run?.runtime.kind !== "vm" ||
            Option.isNone(failure) ||
            !isRetryableProviderResponseAdmission(failure.value)
          )
            return yield* onFailure(cause);
          // Retry the accepted response with its original provider work ID, outside the
          // serial reactor so session stops and cancellation can still make progress.
          retryingWorkflowResponses.add(event.eventId);
          const runtime = run.runtime;
          const promptId = workflowPromptId(run);
          yield* Effect.gen(function* () {
            const current = yield* workflows.getByThread(threadId);
            if (
              !current ||
              current.jobId !== run.jobId ||
              current.runtime.kind !== "vm" ||
              current.runtime.environmentId !== runtime.environmentId ||
              current.runtime.generation !== runtime.generation ||
              current.runtime.allocationId !== runtime.allocationId ||
              current.runtime.operationId !== runtime.operationId ||
              !current.executionReserved ||
              (current.progress.status !== "preparing" &&
                current.progress.status !== "running" &&
                !canRecoverPausedWorkflowTurn(current)) ||
              workflowPromptId(current) !== promptId ||
              !workflowAllowsPrompt(current, promptId) ||
              stoppingThreadIds.has(threadId)
            )
              return;
            const thread = yield* resolveThreadShell(threadId);
            if (
              !thread?.session ||
              thread.session.status === "stopped" ||
              (activeTurnId !== null &&
                thread.session.activeTurnId !== null &&
                thread.session.activeTurnId !== activeTurnId)
            )
              return;
            yield* send({ liveSessionOnly: true });
          }).pipe(
            Effect.retry({
              while: isRetryableProviderResponseAdmission,
              schedule: Schedule.spaced("5 seconds"),
            }),
            Effect.catchCause((retryCause) =>
              Cause.hasInterruptsOnly(retryCause) ? Effect.interrupt : onFailure(retryCause),
            ),
            Effect.ignoreCause({ log: true }),
            Effect.ensuring(
              Effect.sync(() => void retryingWorkflowResponses.delete(event.eventId)),
            ),
            Effect.forkIn(reactorScope),
          );
        }),
      ),
    );
  });

  const processApprovalResponseRequested = Effect.fn("processApprovalResponseRequested")(function* (
    event: Extract<ProviderIntentEvent, { type: "thread.approval-response-requested" }>,
  ) {
    if (isIssueWriteRequest(event.payload.requestId)) {
      const wasPending = hasPendingIssueWrite(event.payload.requestId, event.payload.threadId);
      const resolved = yield* resolveIssueWrite(
        event.payload.requestId,
        event.payload.threadId,
        event.payload.actorUserId,
        event.payload.decision,
      );
      if (!resolved)
        yield* appendProviderFailureActivity({
          threadId: event.payload.threadId,
          kind: "provider.approval.respond.failed",
          summary: "Issue write approval failed",
          detail: wasPending
            ? "Could not verify the connection owner's decision for this issue change. Try again while the approval request is pending."
            : stalePendingRequestDetail("approval", event.payload.requestId),
          turnId: null,
          createdAt: event.payload.createdAt,
          requestId: event.payload.requestId,
        });
      return;
    }
    const thread = yield* resolveThreadShell(event.payload.threadId);
    if (!thread) {
      return;
    }
    const session = thread.session;
    if (!session || session.status === "stopped") {
      return yield* appendProviderFailureActivity({
        threadId: event.payload.threadId,
        kind: "provider.approval.respond.failed",
        summary: "Provider approval response failed",
        detail: "No active provider session is bound to this thread.",
        turnId: null,
        createdAt: event.payload.createdAt,
        requestId: event.payload.requestId,
      });
    }

    yield* deliverProviderResponse(
      event,
      session.activeTurnId,
      (options) =>
        providerService.respondToRequest(
          {
            threadId: event.payload.threadId,
            requestId: event.payload.requestId,
            decision: event.payload.decision,
          },
          options,
        ),
      (cause) =>
        appendProviderFailureActivity({
          threadId: event.payload.threadId,
          kind: "provider.approval.respond.failed",
          summary: "Provider approval response failed",
          detail: isUnknownPendingApprovalRequestError(cause)
            ? stalePendingRequestDetail("approval", event.payload.requestId)
            : Cause.pretty(cause),
          turnId: null,
          createdAt: event.payload.createdAt,
          requestId: event.payload.requestId,
        }),
    );
  });

  const processUserInputResponseRequested = Effect.fn("processUserInputResponseRequested")(
    function* (
      event: Extract<ProviderIntentEvent, { type: "thread.user-input-response-requested" }>,
    ) {
      const thread = yield* resolveThreadShell(event.payload.threadId);
      if (!thread) {
        return;
      }
      const session = thread.session;
      if (!session || session.status === "stopped") {
        return yield* appendProviderFailureActivity({
          threadId: event.payload.threadId,
          kind: "provider.user-input.respond.failed",
          summary: "Provider user input response failed",
          detail: "No active provider session is bound to this thread.",
          turnId: null,
          createdAt: event.payload.createdAt,
          requestId: event.payload.requestId,
        });
      }

      yield* deliverProviderResponse(
        event,
        session.activeTurnId,
        (options) =>
          providerService.respondToUserInput(
            {
              threadId: event.payload.threadId,
              requestId: event.payload.requestId,
              answers: event.payload.answers,
              ...(event.payload.attachmentsByQuestionId
                ? { attachmentsByQuestionId: event.payload.attachmentsByQuestionId }
                : {}),
            },
            options,
          ),
        (cause) =>
          appendProviderFailureActivity({
            threadId: event.payload.threadId,
            kind: "provider.user-input.respond.failed",
            summary: "Provider user input response failed",
            detail: isUnknownPendingUserInputRequestError(cause)
              ? stalePendingRequestDetail("user-input", event.payload.requestId)
              : Cause.pretty(cause),
            turnId: null,
            createdAt: event.payload.createdAt,
            requestId: event.payload.requestId,
          }),
      );
    },
  );

  const processSessionStopRequested = Effect.fn("processSessionStopRequested")(function* (
    event: Extract<ProviderIntentEvent, { type: "thread.session-stop-requested" }>,
  ) {
    const thread = yield* resolveThreadShell(event.payload.threadId);
    if (!thread) {
      return;
    }

    const now = event.payload.createdAt;
    const wasCompacting = compactingThreadIds.has(thread.id);
    stoppingThreadIds.add(thread.id);
    const clearStopping = Effect.sync(() => void stoppingThreadIds.delete(thread.id));
    yield* cancelTurnsAfterCompaction(
      thread.id,
      "The session was stopped during context compaction. Send this message again to continue.",
    ).pipe(
      Effect.andThen(
        (thread.session && thread.session.status !== "stopped") ||
          (yield* workflows.getByThread(thread.id))
          ? providerService.stopSession({ threadId: thread.id })
          : Effect.void,
      ),
      Effect.matchCauseEffect({
        onFailure: (cause) => {
          if (Cause.hasInterruptsOnly(cause)) {
            return Effect.interrupt;
          }
          const detail = formatFailureDetail(cause);
          return Effect.sync(() => {
            stoppingThreadIds.delete(thread.id);
            return wasCompacting && !compactingThreadIds.has(thread.id);
          }).pipe(
            Effect.flatMap((compactionSettled) =>
              compactionSettled ? restoreCompaction(thread.id) : Effect.void,
            ),
            Effect.andThen(
              appendProviderFailureActivity({
                threadId: thread.id,
                kind: "provider.session.stop.failed",
                summary: "Provider session stop failed",
                detail,
                stopCommandId: event.commandId ?? undefined,
                turnId: null,
                createdAt: now,
              }),
            ),
          );
        },
        onSuccess: () =>
          setThreadSession({
            threadId: thread.id,
            session: {
              threadId: thread.id,
              status: "stopped",
              providerName: thread.session?.providerName ?? null,
              ...(thread.session?.providerInstanceId !== undefined
                ? { providerInstanceId: thread.session.providerInstanceId }
                : {}),
              runtimeMode: thread.session?.runtimeMode ?? DEFAULT_RUNTIME_MODE,
              activeTurnId: null,
              lastError: thread.session?.lastError ?? null,
              updatedAt: now,
            },
            createdAt: now,
          }),
      }),
      Effect.ensuring(clearStopping),
    );
  });

  const processDomainEvent = Effect.fn("processDomainEvent")(function* (
    event: ProviderIntentEvent,
  ) {
    yield* Effect.annotateCurrentSpan({
      "orchestration.event_type": event.type,
      "orchestration.thread_id": event.payload.threadId,
      ...(event.commandId ? { "orchestration.command_id": event.commandId } : {}),
    });
    yield* increment(orchestrationEventsProcessedTotal, {
      eventType: event.type,
    });
    switch (event.type) {
      case "thread.meta-updated":
        if (event.payload.regenerateTitle) yield* threadTitleRegenerationWorker.enqueue(event);
        else if (event.payload.titleState?.needsRefinement)
          yield* maybeRefineThreadTitle(event.payload.threadId);
        return;
      case "thread.prompt-queue-changed":
      case "thread.activity-appended":
        yield* advancePromptQueue(event.payload.threadId);
        return;
      case "thread.session-set":
        yield* advancePromptQueue(event.payload.threadId);
        if (event.payload.session.status === "ready")
          yield* maybeRefineThreadTitle(event.payload.threadId);
        return;
      case "thread.runtime-mode-set": {
        const thread = yield* resolveThreadShell(event.payload.threadId);
        if (
          thread?.promptQueueSummary &&
          (yield* readPromptThread(event.payload.threadId))?.promptQueue?.handoff
        )
          return;
        if (!thread?.session || thread.session.status === "stopped") {
          return;
        }
        const cachedModelSelection = threadModelSelections.get(event.payload.threadId);
        const resume = ensureSessionForThread(
          event.payload.threadId,
          event.occurredAt,
          cachedModelSelection !== undefined ? { modelSelection: cachedModelSelection } : {},
        );
        yield* thread.worktreePath
          ? withWorkspaceLease(path.resolve(thread.worktreePath), resume)
          : resume;
        return;
      }
      case "thread.turn-start-requested": {
        if (event.metadata.queueAdmission === true) return;
        yield* startTurnWithCheckoutAdmission(event);
        return;
      }
      case "thread.turn-interrupt-requested":
        yield* processTurnInterruptRequested(event);
        return;
      case "thread.approval-response-requested":
        yield* processApprovalResponseRequested(event);
        return;
      case "thread.user-input-response-requested":
        yield* processUserInputResponseRequested(event);
        return;
      case "thread.session-stop-requested":
        yield* processSessionStopRequested(event);
        return;
      case "thread.settled": {
        const thread = yield* projectionSnapshotQuery.getThreadShellById(event.payload.threadId);
        if (
          Option.isNone(thread) ||
          thread.value.session == null ||
          thread.value.session.status === "stopped"
        ) {
          return;
        }
        yield* orchestrationEngine.dispatch({
          type: "thread.session.stop",
          commandId: CommandId.make(`session-stop-for-settle:${event.commandId ?? event.eventId}`),
          threadId: event.payload.threadId,
          createdAt: event.occurredAt,
          onlyIfSettled: true,
        });
        return;
      }
    }
  });

  const processDomainEventSafely = (event: ProviderIntentEvent) =>
    processDomainEvent(event).pipe(
      // A replay that returned before forking its send still holds its entry; settle it so
      // the compaction queue moves on. Forked sends drop the entry first and settle it themselves.
      Effect.ensuring(
        Effect.suspend(() => {
          const resumed = event.commandId !== null && resumedTurnStarts.get(event.commandId);
          return resumed ? Deferred.succeed(resumed.sent, undefined) : Effect.void;
        }),
      ),
      Effect.catchCause((cause) => {
        if (Cause.hasInterruptsOnly(cause)) {
          return Effect.interrupt;
        }
        return Effect.logWarning("provider command reactor failed to process event", {
          eventType: event.type,
          cause: Cause.pretty(cause),
        });
      }),
    );

  const worker = yield* makeDrainableWorker(processDomainEventSafely);

  const resumeAfterCheckoutCapture = Effect.fnUntraced(function* (checkoutRoot: string) {
    const threads = yield* sql<{ threadId: ThreadId; checkoutRoot: string }>`
      SELECT t.thread_id AS "threadId", COALESCE(t.worktree_path, p.workspace_root) AS "checkoutRoot"
      FROM projection_threads t JOIN projection_projects p ON p.project_id=t.project_id
      WHERE t.deleted_at IS NULL AND p.deleted_at IS NULL
    `;
    for (const thread of threads) {
      const root = yield* resolveCheckoutPath(thread.checkoutRoot, fileSystem, path).pipe(
        Effect.catchTag("PlatformError", (cause) =>
          Effect.logWarning("provider command reactor could not resolve a checkout after capture", {
            threadId: thread.threadId,
            checkoutRoot: thread.checkoutRoot,
            cause: cause.message,
          }).pipe(Effect.as(undefined)),
        ),
      );
      if (root === undefined) continue;
      const contains = (parent: string, child: string) => {
        const relative = path.relative(parent, child);
        return (
          relative === "" ||
          (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative))
        );
      };
      if (!contains(root, checkoutRoot) && !contains(checkoutRoot, root)) continue;
      for (const event of turnsAfterCheckoutCapture.values())
        if (event.payload.threadId === thread.threadId) yield* worker.enqueue(event);
      yield* worker.drain;
      yield* advancePromptQueue(thread.threadId);
    }
  });

  const start: ProviderCommandReactorShape["start"] = Effect.fn("start")(function* () {
    yield* checkoutCaptureReleases(sql).pipe(
      Stream.runForEach((root) =>
        forkParked(resumeAfterCheckoutCapture(root).pipe(Effect.ignoreCause({ log: true }))),
      ),
      Effect.forkScoped({ startImmediately: true }),
    );
    const pendingTitles = yield* findPendingThreadTitles().pipe(
      Effect.catchCause((cause) => {
        if (Cause.hasInterruptsOnly(cause)) {
          return Effect.interrupt;
        }
        return Effect.logWarning("provider command reactor failed to find pending thread titles", {
          failureKind: Cause.hasDies(cause) ? "defect" : "failure",
          reasonCount: cause.reasons.length,
        }).pipe(Effect.as({ interruptedRegenerations: [], refinementThreadIds: [] }));
      }),
    );
    const processEvent = Effect.fn("processEvent")(function* (event: OrchestrationEvent) {
      if (
        (event.type === "thread.meta-updated" &&
          (event.payload.regenerateTitle === true ||
            event.payload.titleState?.needsRefinement === true)) ||
        event.type === "thread.session-set" ||
        event.type === "thread.prompt-queue-changed" ||
        (event.type === "thread.activity-appended" &&
          ["approval.resolved", "user-input.resolved"].includes(event.payload.activity.kind)) ||
        event.type === "thread.runtime-mode-set" ||
        event.type === "thread.turn-start-requested" ||
        event.type === "thread.turn-interrupt-requested" ||
        event.type === "thread.approval-response-requested" ||
        event.type === "thread.user-input-response-requested" ||
        event.type === "thread.session-stop-requested" ||
        event.type === "thread.settled"
      ) {
        return yield* worker.enqueue(event);
      }
    });

    // Both domain events and checkout releases pass through the delivery gate.
    // Keep consuming live commands while unresolved startup attempts are retried.
    const logRecoveryFailure = (cause: Cause.Cause<unknown>, threadId?: ThreadId) =>
      Cause.hasInterruptsOnly(cause)
        ? Effect.interrupt
        : Effect.logWarning("provider command reactor could not recover queued work", {
            threadId,
            reasonCount: cause.reasons.length,
          });
    const recoverPromptQueues = Effect.gen(function* () {
      while (!startupQueuesRead) {
        const snapshot = yield* projectionSnapshotQuery
          .getCommandReadModel()
          .pipe(Effect.catchCause((cause) => logRecoveryFailure(cause).pipe(Effect.as(null))));
        if (!snapshot) {
          yield* Effect.sleep("5 seconds");
          continue;
        }
        for (const thread of snapshot.threads) {
          const queue = thread.promptQueue;
          if (!queue) continue;
          const attempts = queue.handoff
            ? [queue.handoff.attemptId]
            : queue.admissions.map((admission) => admission.attemptId);
          if (attempts.length) startupPromptAttempts.set(thread.id, attempts);
          else startupQueueWakes.add(thread.id);
        }
        startupQueuesRead = true;
      }
      const ready = [...startupQueueWakes];
      startupQueueWakes.clear();
      yield* Effect.forEach(
        ready,
        (threadId) =>
          advancePromptQueue(threadId).pipe(
            Effect.catchCause((cause) => logRecoveryFailure(cause, threadId)),
          ),
        { discard: true },
      );
      while (startupPromptAttempts.size > 0) {
        for (const [threadId, attempts] of startupPromptAttempts) {
          yield* Effect.gen(function* () {
            const queue = (yield* readPromptThread(threadId))?.promptQueue;
            for (const attemptId of attempts) {
              if (
                queue?.handoff?.attemptId !== attemptId &&
                !queue?.admissions.some((admission) => admission.attemptId === attemptId)
              )
                continue;
              yield* orchestrationEngine.dispatch({
                type: "thread.prompt.unknown",
                commandId: yield* serverCommandId("prompt-recovery"),
                threadId,
                attemptId,
                detail:
                  "The server restarted during provider work. Review provider history, then explicitly resolve delivery before resuming.",
                createdAt: yield* promptNow,
              });
            }
            startupPromptAttempts.delete(threadId);
            yield* advancePromptQueue(threadId);
          }).pipe(
            Effect.catchTag("ThreadExecutionFenceError", () => Effect.void),
            Effect.catchCause((cause) => logRecoveryFailure(cause, threadId)),
          );
        }
        if (startupPromptAttempts.size > 0) yield* Effect.sleep("5 seconds");
      }
    });
    const domainEvents = yield* orchestrationEngine.subscribeDomainEvents;
    yield* forkParked(Stream.runForEach(domainEvents, processEvent));
    yield* forkParked(recoverPromptQueues);

    // Earlier events do not replay. Clear interrupted requests by their captured
    // IDs, then schedule persisted refinements after subscribing to their events.
    const recoverTitles = clearInterruptedThreadTitleRegenerations(
      pendingTitles.interruptedRegenerations,
    ).pipe(
      Effect.andThen(
        Effect.forEach(pendingTitles.refinementThreadIds, maybeRefineThreadTitle, {
          discard: true,
        }),
      ),
      Effect.catchCause((cause) => {
        if (Cause.hasInterruptsOnly(cause)) {
          return Effect.interrupt;
        }
        return Effect.logWarning(
          "provider command reactor failed to recover pending thread titles",
          {
            failureKind: Cause.hasDies(cause) ? "defect" : "failure",
            reasonCount: cause.reasons.length,
          },
        );
      }),
    );
    const activation = yield* ServerActivation;
    if (activation === undefined) {
      yield* recoverTitles;
    } else {
      yield* forkParked(recoverTitles);
    }
  });

  return {
    start,
    drain: Effect.gen(function* () {
      yield* worker.drain;
      yield* threadTitleRegenerationWorker.drain;
    }),
  } satisfies ProviderCommandReactorShape;
});

export const ProviderCommandReactorLive = Layer.effect(ProviderCommandReactor, make);

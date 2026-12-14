import { threadExecutionTestLayer } from "../../provider/testUtils/threadExecutionTestLayer.ts";
import { makeThreadExecutionFence } from "../../persistence/ThreadExecutionFence.ts";
import { CheckoutAdmission, makeCheckoutCapture } from "../../persistence/CheckoutCapture.ts";
import { notifyCheckoutCaptureReleased } from "../../workspace/CheckoutCaptureSignals.ts";
import * as WorkspaceLease from "../../workspace/workspaceLease.ts";
import {
  RepositoryWorkflowRunner,
  layer as WorkflowRunnerLayer,
  reconcileWorkflowRun,
} from "../../jobs/RepositoryWorkflowRunner.ts";
import {
  WorkflowRun,
  WorkflowRunStore,
  layer as WorkflowRunStoreLayer,
} from "../../jobs/WorkflowRunStore.ts";
import { ServerSecretStore } from "../../auth/ServerSecretStore.ts";
import { WorkflowVmAttempts } from "../../relay/WorkflowVmAttempts.ts";
import { ThreadExecution } from "../../relay/ThreadExecution.ts";
import {
  makeThreadExecutionRelay,
  type ThreadExecutionAuthority,
  ThreadExecutionRelayError,
} from "../../relay/ThreadExecutionRelay.ts";
import { workflowPromptId } from "../../jobs/workflowSequence.ts";
import { WorkflowVmGuest } from "../../vmWorkloadCommand.ts";
import { TerminalManager } from "../../terminal/Manager.ts";
import { SetupProcessJournal } from "../../terminal/SetupProcessJournal.ts";
import { GitVcsDriver } from "../../vcs/GitVcsDriver.ts";
import { checkpointRefForThreadTurn } from "../../checkpointing/Utils.ts";
import { workflowBaselineRef } from "../../jobs/workflowCard.ts";
import {
  setMcpProviderSession,
  clearAllMcpProviderSessions,
} from "../../mcp/McpProviderSession.ts";
import { registerIssueWrite, releaseIssueWrite } from "../../mcp/IssueTrackerApprovalBroker.ts";
import { HttpClient, HttpClientResponse } from "effect/unstable/http";
// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import {
  ModelSelection,
  OrchestrationCommand,
  ProviderRuntimeEvent,
  ProviderSession,
  type ProviderTurnStartResult,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSetupError,
  ServerProvider,
  VcsProcessSpawnError,
} from "@t3tools/contracts";
import { createModelSelection } from "@t3tools/shared/model";
import {
  ApprovalRequestId,
  type CheckpointRef,
  CommandId,
  ComposerContextId,
  DEFAULT_PROVIDER_INTERACTION_MODE,
  EnvironmentId,
  EventId,
  MessageId,
  ProjectId,
  ThreadId,
  TurnId,
} from "@t3tools/contracts";
import { serializeAssistantCitation } from "@t3tools/shared/assistantCitations";
import * as Effect from "effect/Effect";
import * as Deferred from "effect/Deferred";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as PlatformError from "effect/PlatformError";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as ManagedRuntime from "effect/ManagedRuntime";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Redacted from "effect/Redacted";
import * as Scope from "effect/Scope";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import { ChildProcessSpawner } from "effect/unstable/process";
import { it as effectIt } from "@effect/vitest";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { ProviderServiceLive } from "../../provider/Layers/ProviderService.ts";
import { ProviderSessionDirectoryLive } from "../../provider/Layers/ProviderSessionDirectory.ts";
import * as ProviderSessionRuntime from "../../persistence/ProviderSessionRuntime.ts";
import {
  ProviderAdapterRegistry,
  type ProviderAdapterRegistryShape,
} from "../../provider/Services/ProviderAdapterRegistry.ts";
import type {
  ProviderAdapterShape,
  ProviderSendTurnCallbacks,
} from "../../provider/Services/ProviderAdapter.ts";
import { ProviderUnsupportedError, type ProviderAdapterError } from "../../provider/Errors.ts";
import { withResolvedInstance } from "../../provider/testUtils/providerAdapterRegistryMock.ts";
import {
  ProviderEventLoggers,
  NoOpProviderEventLoggers,
} from "../../provider/Layers/ProviderEventLoggers.ts";
import * as AnalyticsService from "../../telemetry/AnalyticsService.ts";

const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
const encodeRelayCommand = Schema.encodeEffect(Schema.fromJsonString(OrchestrationCommand));
const decodeWorkflowRun = Schema.decodeUnknownEffect(WorkflowRun);
const decodeContinuityWorkflowRun = Schema.decodeUnknownSync(WorkflowRun);
const decodeServerProvider = Schema.decodeUnknownEffect(ServerProvider);

import { deriveServerPaths, ServerConfig } from "../../config.ts";
import { TextGenerationError } from "@t3tools/contracts";
import {
  ProviderAdapterRequestError,
  ProviderAdapterSessionNotFoundError,
  ProviderValidationError,
  ProviderExecutionError,
  ProviderWorkspaceMissingError,
  type ProviderServiceError,
} from "../../provider/Errors.ts";
import { OrchestrationEventStoreLive } from "../../persistence/Layers/OrchestrationEventStore.ts";
import { OrchestrationCommandReceiptRepositoryLive } from "../../persistence/Layers/OrchestrationCommandReceipts.ts";
import { SqlitePersistenceMemory } from "../../persistence/Layers/Sqlite.ts";
import {
  ProviderService,
  type ProviderServiceShape,
} from "../../provider/Services/ProviderService.ts";
import { ThreadDeletionReactor } from "../Services/ThreadDeletionReactor.ts";
import { ProviderAuthService } from "../../provider/Services/ProviderAuthService.ts";
import { makeProviderRegistryLayer } from "../../provider/testUtils/providerRegistryMock.ts";
import { TextGeneration } from "../../textGeneration/TextGeneration.ts";
import * as RepositoryIdentityResolver from "../../project/RepositoryIdentityResolver.ts";
import { OrchestrationEngineLive } from "./OrchestrationEngine.ts";
import { OrchestrationProjectionPipelineLive } from "./ProjectionPipeline.ts";
import { OrchestrationProjectionSnapshotQueryLive } from "./ProjectionSnapshotQuery.ts";
import * as ThreadBackgroundLiveness from "../ThreadBackgroundLiveness.ts";
import * as ThreadPlanProgress from "../ThreadPlanProgress.ts";
import {
  providerErrorLabelFromInstanceHint,
  ProviderCommandReactorLive,
} from "./ProviderCommandReactor.ts";
import { OrchestrationEngineService } from "../Services/OrchestrationEngine.ts";
import { ProviderCommandReactor } from "../Services/ProviderCommandReactor.ts";
import { ProjectionSnapshotQuery } from "../Services/ProjectionSnapshotQuery.ts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Clock from "effect/Clock";
import { ServerSettingsService } from "../../serverSettings.ts";
import { ServerActivation } from "../../serverActivation.ts";
import { VcsStatusBroadcaster } from "../../vcs/VcsStatusBroadcaster.ts";
import * as GitWorkflowService from "../../git/GitWorkflowService.ts";
import { CheckpointStore } from "../../checkpointing/CheckpointStore.ts";
import { CheckpointReactorLive } from "./CheckpointReactor.ts";
import { ProviderRuntimeIngestionLive } from "./ProviderRuntimeIngestion.ts";
import { ProviderRuntimeIngestionService } from "../Services/ProviderRuntimeIngestion.ts";
import { CheckpointReactor } from "../Services/CheckpointReactor.ts";
import { RuntimeReceiptBusLive } from "./RuntimeReceiptBus.ts";
import { WorkspaceEntries } from "../../workspace/WorkspaceEntries.ts";
import { PullRequestService } from "../../pullRequest/PullRequestService.ts";

const asProjectId = (value: string): ProjectId => ProjectId.make(value);
const asApprovalRequestId = (value: string): ApprovalRequestId => ApprovalRequestId.make(value);
const asMessageId = (value: string): MessageId => MessageId.make(value);
const asTurnId = (value: string): TurnId => TurnId.make(value);

const assistantQuoteText = "Retain the reconnect backoff.";
const assistantCitation = {
  version: 1 as const,
  environmentId: EnvironmentId.make("source-environment"),
  threadId: ThreadId.make("source-thread"),
  messageId: asMessageId("source-message"),
  text: assistantQuoteText,
  start: 0,
  end: assistantQuoteText.length,
  prefix: "",
  suffix: "",
};

const deriveServerPathsSync = (baseDir: string, devUrl: URL | undefined) =>
  Effect.runSync(deriveServerPaths(baseDir, devUrl).pipe(Effect.provide(NodeServices.layer)));

async function waitFor(
  predicate: () => boolean | Promise<boolean>,
  timeoutMs = 10_000,
): Promise<void> {
  const deadline = (await Effect.runPromise(Clock.currentTimeMillis)) + timeoutMs;
  const poll = async (): Promise<void> => {
    if (await predicate()) {
      return;
    }
    if ((await Effect.runPromise(Clock.currentTimeMillis)) >= deadline) {
      throw new Error("Timed out waiting for expectation.");
    }
    await Effect.runPromise(Effect.yieldNow);
    return poll();
  };

  return poll();
}

describe("ProviderCommandReactor", () => {
  let runtime: ManagedRuntime.ManagedRuntime<
    | OrchestrationEngineService
    | ProviderCommandReactor
    | ProviderRuntimeIngestionService
    | ProviderService
    | ProjectionSnapshotQuery
    | FileSystem.FileSystem
    | SqlClient.SqlClient,
    unknown
  > | null = null;
  let scope: Scope.Closeable | null = null;
  const createdStateDirs = new Set<string>();
  const createdBaseDirs = new Set<string>();

  afterEach(async () => {
    if (scope) {
      await Effect.runPromise(Scope.close(scope, Exit.void));
    }
    scope = null;
    if (runtime) {
      await runtime.dispose();
    }
    runtime = null;
    for (const stateDir of createdStateDirs) {
      NodeFS.rmSync(stateDir, { recursive: true, force: true });
    }
    createdStateDirs.clear();
    for (const baseDir of createdBaseDirs) {
      NodeFS.rmSync(baseDir, { recursive: true, force: true });
    }
    createdBaseDirs.clear();
  });

  describe("provider error attribution", () => {
    it("uses the current provider instance slug when current instance lookup fails", () => {
      expect(
        providerErrorLabelFromInstanceHint({
          instanceId: "codex_personal",
          modelSelectionInstanceId: "codex",
          sessionProvider: "codex",
        }),
      ).toBe("codex_personal");
    });

    it("uses the desired provider instance slug when desired instance lookup fails", () => {
      expect(
        providerErrorLabelFromInstanceHint({
          instanceId: "claude_openrouter",
        }),
      ).toBe("claude_openrouter");
    });
  });

  async function createHarness(input?: {
    readonly threadId?: ThreadId;
    readonly withWorkflowVmAuthority?: boolean;
    readonly workflowGuest?: boolean;
    readonly workflowVmAuthority?: ThreadExecutionAuthority;
    readonly adapterRegistry?: ProviderAdapterRegistryShape;
    readonly withRuntimeIngestion?: boolean;
    readonly baseDir?: string;
    readonly initialTitle?: string;
    readonly workspaceRoot?: string;
    readonly deferReactorStart?: boolean;
    readonly threadModelSelection?: ModelSelection;
    readonly sessionModelSwitch?: "unsupported" | "in-session";
    readonly requiresNewThreadForModelChange?: boolean;
    readonly unreadableHistory?: boolean;
    readonly titleRegenerationCompletionDispatchFailures?: number;
    readonly titleRegenerationBeforeStart?: "one" | "two";
    readonly serverActivation?: Effect.Effect<void>;
    readonly beforeReadySessionDispatch?: () => Effect.Effect<void>;
    readonly beforeTurnStartDispatch?: () => Effect.Effect<void>;
    readonly afterTurnStartDispatch?: (commandId: CommandId) => Effect.Effect<void>;
    readonly compactThreadEffect?: () => Effect.Effect<void, ProviderAdapterRequestError>;
    readonly sendTurnEffect?: ProviderServiceShape["sendTurn"];
    readonly personalGrants?: ReadonlyMap<string, Uint8Array>;
    readonly issueWriteDecision?: "accept" | "decline" | null;
    readonly interruptTurnEffect?: () => Effect.Effect<void, ProviderAdapterRequestError>;
    readonly stopSessionEffect?: () => Effect.Effect<void, ProviderAdapterRequestError>;
    readonly startSessionEffect?: (
      session: ProviderSession,
    ) => Effect.Effect<ProviderSession, ProviderServiceError>;
    readonly captureCheckpoint?: CheckpointStore["Service"]["captureCheckpoint"];
    readonly resolvePinnedTree?: CheckpointStore["Service"]["resolvePinnedTree"];
    readonly tryHandlePromptCommandEffect?: ProviderAuthService["Service"]["tryHandlePromptCommand"];
  }) {
    const now = "2026-01-01T00:00:00.000Z";
    const baseDir =
      input?.baseDir ?? NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3code-reactor-"));
    createdBaseDirs.add(baseDir);
    const { stateDir } = deriveServerPathsSync(baseDir, undefined);
    createdStateDirs.add(stateDir);
    const runtimeEventPubSub = Effect.runSync(PubSub.unbounded<ProviderRuntimeEvent>());
    const tryHandlePromptCommand = vi.fn<ProviderAuthService["Service"]["tryHandlePromptCommand"]>(
      input?.tryHandlePromptCommandEffect ?? (() => Effect.succeed(false)),
    );
    let nextSessionIndex = 1;
    const runtimeSessions: Array<ProviderSession> = [];
    const modelSelection = input?.threadModelSelection ?? {
      instanceId: ProviderInstanceId.make("codex"),
      model: "gpt-5-codex",
    };
    const startSessionEffect = input?.startSessionEffect;
    const startSession = vi.fn((_: unknown, input: unknown, _options?: unknown) => {
      const sessionIndex = nextSessionIndex++;
      const resumeCursor =
        typeof input === "object" && input !== null && "resumeCursor" in input
          ? input.resumeCursor
          : undefined;
      const threadId =
        typeof input === "object" &&
        input !== null &&
        "threadId" in input &&
        typeof input.threadId === "string"
          ? ThreadId.make(input.threadId)
          : ThreadId.make(`thread-${sessionIndex}`);
      const inputModelSelection =
        typeof input === "object" && input !== null && "modelSelection" in input
          ? (input.modelSelection as ModelSelection | undefined)
          : undefined;
      const providerInstanceId =
        typeof input === "object" && input !== null && "providerInstanceId" in input
          ? (input.providerInstanceId as ProviderInstanceId | undefined)
          : inputModelSelection?.instanceId;
      const provider =
        typeof input === "object" &&
        input !== null &&
        "provider" in input &&
        typeof input.provider === "string"
          ? (input.provider as ProviderSession["provider"])
          : ProviderDriverKind.make(inputModelSelection?.instanceId ?? modelSelection.instanceId);
      const session: ProviderSession = {
        provider,
        ...(providerInstanceId ? { providerInstanceId } : {}),
        status: "ready" as const,
        runtimeMode:
          typeof input === "object" &&
          input !== null &&
          "runtimeMode" in input &&
          (input.runtimeMode === "approval-required" || input.runtimeMode === "full-access")
            ? input.runtimeMode
            : "full-access",
        ...(typeof input === "object" &&
        input !== null &&
        "cwd" in input &&
        typeof input.cwd === "string"
          ? { cwd: input.cwd }
          : {}),
        ...((inputModelSelection?.model ?? modelSelection.model)
          ? { model: inputModelSelection?.model ?? modelSelection.model }
          : {}),
        threadId,
        resumeCursor: resumeCursor ?? { opaque: `resume-${sessionIndex}` },
        createdAt: now,
        updatedAt: now,
      };
      return (startSessionEffect?.(session) ?? Effect.succeed(session)).pipe(
        Effect.tap((startedSession) =>
          Effect.sync(() => {
            runtimeSessions.push(startedSession);
          }),
        ),
      );
    });
    const sendTurn = vi.fn<ProviderServiceShape["sendTurn"]>((request, callbacks) => {
      if (input?.sendTurnEffect) return input.sendTurnEffect(request, callbacks);
      const result = { threadId: ThreadId.make("thread-1"), turnId: asTurnId("turn-1") };
      return callbacks
        ? callbacks.onAdmitted(result, "provider-ack").pipe(Effect.as(result))
        : Effect.succeed(result);
    });
    const compactThread = vi.fn<ProviderServiceShape["compactThread"]>(() =>
      (input?.compactThreadEffect?.() ?? Effect.void).pipe(Effect.as({ type: "native" as const })),
    );
    const interruptTurn = vi.fn((_: unknown) => input?.interruptTurnEffect?.() ?? Effect.void);
    const respondToRequest = vi.fn<ProviderServiceShape["respondToRequest"]>(() => Effect.void);
    const respondToUserInput = vi.fn<ProviderServiceShape["respondToUserInput"]>(() => Effect.void);
    const stopSession = vi.fn((stopInput: unknown) =>
      (input?.stopSessionEffect?.() ?? Effect.void).pipe(
        Effect.tap(() =>
          Effect.sync(() => {
            const threadId =
              typeof stopInput === "object" && stopInput !== null && "threadId" in stopInput
                ? (stopInput as { threadId?: ThreadId }).threadId
                : undefined;
            if (!threadId) {
              return;
            }
            const index = runtimeSessions.findIndex((session) => session.threadId === threadId);
            if (index >= 0) {
              runtimeSessions.splice(index, 1);
            }
          }),
        ),
      ),
    );
    const renameBranch = vi.fn((input: unknown) =>
      Effect.succeed({
        branch:
          typeof input === "object" &&
          input !== null &&
          "newBranch" in input &&
          typeof input.newBranch === "string"
            ? input.newBranch
            : "renamed-branch",
      }),
    );
    const pruneWorktrees = vi.fn((_: { readonly cwd: string }) => Effect.void);
    const createWorktree = vi.fn(
      (input: { readonly refName: string; readonly path: string | null }) =>
        Effect.succeed({ worktree: { path: input.path ?? "", refName: input.refName } }),
    );
    const refreshStatus = vi.fn((_: string) =>
      Effect.succeed({
        isRepo: true,
        hasPrimaryRemote: true,
        isDefaultRef: false,
        refName: "renamed-branch",
        hasWorkingTreeChanges: false,
        workingTree: {
          files: [],
          insertions: 0,
          deletions: 0,
        },
        hasUpstream: true,
        aheadCount: 0,
        behindCount: 0,
        pr: null,
      }),
    );
    const generateBranchName = vi.fn<TextGeneration["Service"]["generateBranchName"]>((_) =>
      Effect.fail(
        new TextGenerationError({
          operation: "generateBranchName",
          detail: "disabled in test harness",
        }),
      ),
    );
    const generateThreadTitle = vi.fn<TextGeneration["Service"]["generateThreadTitle"]>((_) =>
      Effect.fail(
        new TextGenerationError({
          operation: "generateThreadTitle",
          detail: "disabled in test harness",
        }),
      ),
    );
    const providerSnapshots = [
      {
        instanceId: modelSelection.instanceId,
        ...(input?.requiresNewThreadForModelChange === true
          ? { requiresNewThreadForModelChange: true }
          : {}),
      },
    ];

    const unsupported = () => Effect.die(new Error("Unsupported provider call in test")) as never;
    const service: ProviderServiceShape = {
      checkpointWorkflowConversation: () =>
        Effect.die("Workflow capture must be explicitly provided"),
      startSession: startSession as ProviderServiceShape["startSession"],
      sendTurn: sendTurn as ProviderServiceShape["sendTurn"],
      compactThread,
      interruptTurn: interruptTurn as ProviderServiceShape["interruptTurn"],
      respondToRequest: respondToRequest as ProviderServiceShape["respondToRequest"],
      respondToUserInput: respondToUserInput as ProviderServiceShape["respondToUserInput"],
      isWorkflowSessionStopConfirmed: () => Effect.succeed(false),
      stopSession: stopSession as ProviderServiceShape["stopSession"],
      listSessions: () => Effect.succeed(runtimeSessions),
      getCapabilities: (_provider) =>
        Effect.succeed({
          sessionModelSwitch: input?.sessionModelSwitch ?? "in-session",
        }),
      assertConversationRollbackSupported: () => unsupported(),
      getInstanceInfo: (instanceId) => {
        const raw = String(instanceId);
        const driverKind = ProviderDriverKind.make(
          raw.startsWith("claude")
            ? "claudeAgent"
            : raw.startsWith("codex")
              ? "codex"
              : raw.startsWith("antigravity")
                ? "antigravity"
                : raw,
        );
        return Effect.succeed({
          instanceId,
          driverKind,
          displayName: undefined,
          enabled: true,
          continuationIdentity: {
            driverKind,
            continuationKey:
              driverKind === ProviderDriverKind.make("codex")
                ? "codex:home:/shared-codex"
                : `${driverKind}:instance:${instanceId}`,
          },
        });
      },
      rollbackConversation: () => unsupported(),
      uploadFeedback: () => unsupported(),
      get streamEvents() {
        return Stream.fromPubSub(runtimeEventPubSub);
      },
    };

    const orchestrationLayer = OrchestrationEngineLive.pipe(
      Layer.provide(OrchestrationProjectionSnapshotQueryLive),
      Layer.provide(ThreadBackgroundLiveness.layer),
      Layer.provide(ThreadPlanProgress.layer),
      Layer.provide(OrchestrationProjectionPipelineLive),
      Layer.provide(OrchestrationEventStoreLive),
      Layer.provide(OrchestrationCommandReceiptRepositoryLive),
      Layer.provide(RepositoryIdentityResolver.layer),
      Layer.provide(SqlitePersistenceMemory),
    );
    const projectionSnapshotLayer = OrchestrationProjectionSnapshotQueryLive.pipe(
      Layer.provide(ThreadBackgroundLiveness.layer),
      Layer.provide(ThreadPlanProgress.layer),
      Layer.provide(RepositoryIdentityResolver.layer),
      Layer.provide(SqlitePersistenceMemory),
    );
    let titleRegenerationCompletionDispatchAttempts = 0;
    const reactorOrchestrationLayer = Layer.effect(
      OrchestrationEngineService,
      Effect.gen(function* () {
        const engine = yield* OrchestrationEngineService;
        return {
          readEvents: engine.readEvents,
          readThreadEvents: engine.readThreadEvents,
          getThreadReplayStats: engine.getThreadReplayStats,
          dispatch: (command, options) => {
            if (command.type === "thread.title.regeneration.complete") {
              titleRegenerationCompletionDispatchAttempts += 1;
              if (
                titleRegenerationCompletionDispatchAttempts <=
                (input?.titleRegenerationCompletionDispatchFailures ?? 0)
              ) {
                return Effect.die(new Error("Injected title regeneration completion failure"));
              }
            }
            const isReplay =
              command.type === "thread.turn.start" &&
              command.commandId.startsWith("server:after-compaction:");
            const before =
              command.type === "thread.session.set" && command.session.status === "ready"
                ? input?.beforeReadySessionDispatch
                : isReplay
                  ? input?.beforeTurnStartDispatch
                  : undefined;
            return (before?.() ?? Effect.void).pipe(
              Effect.andThen(engine.dispatch(command, options)),
              Effect.tap(() =>
                isReplay
                  ? (input?.afterTurnStartDispatch?.(command.commandId) ?? Effect.void)
                  : Effect.void,
              ),
            );
          },
          get streamDomainEvents() {
            return engine.streamDomainEvents;
          },
          subscribeDomainEvents: engine.subscribeDomainEvents,
          latestSequence: engine.latestSequence,
        } satisfies OrchestrationEngineService["Service"];
      }),
    ).pipe(Layer.provide(orchestrationLayer));
    const layer = Layer.merge(
      ProviderCommandReactorLive.pipe(
        Layer.provide(Layer.succeed(WorkflowVmGuest, input?.workflowGuest ?? false)),
      ),
      input?.withRuntimeIngestion
        ? ProviderRuntimeIngestionLive
        : Layer.succeed(ProviderRuntimeIngestionService, {
            start: () => Effect.void,
            drain: Effect.void,
          }),
    ).pipe(
      Layer.provide(
        Layer.mock(CheckpointStore, {
          isGitRepository: () => Effect.succeed(false),
          hasCheckpointRef: () => Effect.succeed(true),
          resolvePinnedTree: input?.resolvePinnedTree ?? (() => Effect.succeed("baseline-tree")),
          ...(input?.captureCheckpoint ? { captureCheckpoint: input.captureCheckpoint } : {}),
        }),
      ),
      Layer.provide(
        Layer.succeed(WorkflowVmAttempts, {
          resolve: () => Effect.succeed({ files: [], secretValues: [], hasSecrets: false }),
          readReviewSecrets: () => Effect.succeed(Redacted.make([])),
        }),
      ),
      Layer.provideMerge(ThreadBackgroundLiveness.layer),
      Layer.provideMerge(ThreadPlanProgress.layer),
      Layer.provide(
        Layer.mock(ServerSecretStore, {
          get: (name) => Effect.succeed(Option.fromNullishOr(input?.personalGrants?.get(name))),
        }),
      ),
      Layer.provide(Layer.mock(ThreadDeletionReactor, { drainThrough: () => Effect.void })),
      Layer.provideMerge(reactorOrchestrationLayer),
      Layer.provideMerge(projectionSnapshotLayer),
      Layer.provideMerge(
        input?.adapterRegistry
          ? ProviderServiceLive.pipe(
              Layer.provide(
                input.withWorkflowVmAuthority || input.workflowVmAuthority
                  ? Layer.effect(
                      ThreadExecution,
                      Effect.map(SqlClient.SqlClient, (sql) =>
                        makeThreadExecutionRelay(
                          sql,
                          input.workflowVmAuthority ?? {
                            admit: () => Effect.succeed({ newlyAdmitted: true, completed: false }),
                            complete: () => Effect.void,
                          },
                        ),
                      ),
                    ).pipe(Layer.provide(SqlitePersistenceMemory))
                  : threadExecutionTestLayer,
              ),
              Layer.provide(projectionSnapshotLayer),
              Layer.provide(Layer.succeed(ProviderAdapterRegistry, input.adapterRegistry)),
              Layer.provideMerge(
                ProviderSessionDirectoryLive.pipe(Layer.provide(ProviderSessionRuntime.layer)),
              ),
              Layer.provide(WorkflowRunStoreLayer),
              Layer.provide(AnalyticsService.layerTest),
              Layer.provide(Layer.succeed(ProviderEventLoggers, NoOpProviderEventLoggers)),
            )
          : Layer.succeed(ProviderService, service),
      ),
      Layer.provide(Layer.mock(ProviderAuthService, { tryHandlePromptCommand })),
      Layer.provideMerge(makeProviderRegistryLayer(providerSnapshots as never)),
      Layer.provideMerge(
        Layer.mock(GitWorkflowService.GitWorkflowService)({
          renameBranch,
          pruneWorktrees,
          createWorktree,
        } satisfies Partial<GitWorkflowService.GitWorkflowService["Service"]>),
      ),
      Layer.provideMerge(
        Layer.succeed(VcsStatusBroadcaster, {
          getStatus: () => Effect.die("getStatus should not be called in this test"),
          refreshLocalStatus: () =>
            Effect.die("refreshLocalStatus should not be called in this test"),
          refreshStatus,
          refreshPullRequestStatus: () =>
            Effect.die("refreshPullRequestStatus should not be called in this test"),
          streamStatus: () => Stream.die("streamStatus should not be called in this test"),
        }),
      ),
      Layer.provideMerge(
        Layer.mock(TextGeneration, {
          generateBranchName,
          generateThreadTitle,
        }),
      ),
      Layer.provideMerge(WorkflowRunStoreLayer),
      Layer.provideMerge(ServerSettingsService.layerTest()),
      Layer.provideMerge(SqlitePersistenceMemory),
      Layer.provideMerge(ServerConfig.layerTest(process.cwd(), baseDir)),
      Layer.provideMerge(
        Layer.succeed(
          HttpClient.HttpClient,
          HttpClient.make((request) =>
            Effect.succeed(
              HttpClientResponse.fromWeb(
                request,
                Response.json({ decision: input?.issueWriteDecision ?? null }),
              ),
            ),
          ),
        ),
      ),
      Layer.provideMerge(NodeServices.layer),
    );
    runtime = ManagedRuntime.make(layer);

    const engine = await runtime.runPromise(Effect.service(OrchestrationEngineService));
    const snapshotQuery = await runtime.runPromise(Effect.service(ProjectionSnapshotQuery));
    const reactor = await runtime.runPromise(Effect.service(ProviderCommandReactor));
    const sql = await runtime.runPromise(Effect.service(SqlClient.SqlClient));
    const fileSystem = await runtime.runPromise(Effect.service(FileSystem.FileSystem));
    const runEffect = <A, E>(effect: Effect.Effect<A, E>) => runtime!.runPromise(effect);

    await Effect.runPromise(
      engine.dispatch({
        type: "project.create",
        commandId: CommandId.make("cmd-project-create"),
        projectId: asProjectId("project-1"),
        title: "Provider Project",
        workspaceRoot:
          input?.workspaceRoot ?? (input?.adapterRegistry ? baseDir : "/tmp/provider-project"),
        defaultModelSelection: modelSelection,
        createdAt: now,
      }),
    );
    await Effect.runPromise(
      engine.dispatch({
        type: "thread.create",
        commandId: CommandId.make("cmd-thread-create"),
        threadId: input?.threadId ?? ThreadId.make("thread-1"),
        projectId: asProjectId("project-1"),
        title: input?.initialTitle ?? "Thread",
        modelSelection: modelSelection,
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        branch: null,
        worktreePath: null,
        createdAt: now,
      }),
    );
    if (input?.unreadableHistory === true) {
      // Metadata commands must not decode this unrelated message body.
      await runtime.runPromise(
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          yield* sql`
            INSERT INTO projection_thread_messages (
              message_id, thread_id, turn_id, role, text, attachments_json,
              is_streaming, created_at, updated_at
            ) VALUES (
              'old-unreadable-message', 'thread-1', NULL, 'assistant',
              'Old assistant output', 'invalid json', 0, ${now}, ${now}
            )
          `;
        }),
      );
    }
    if (input?.titleRegenerationBeforeStart === "two") {
      await Effect.runPromise(
        engine.dispatch({
          type: "thread.create",
          commandId: CommandId.make("cmd-thread-create-2"),
          threadId: ThreadId.make("thread-2"),
          projectId: asProjectId("project-1"),
          title: "Thread 2",
          modelSelection: modelSelection,
          interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
          runtimeMode: "approval-required",
          branch: null,
          worktreePath: null,
          createdAt: now,
        }),
      );
    }
    const titleRegenerationThreadIds =
      input?.titleRegenerationBeforeStart === "two"
        ? [ThreadId.make("thread-1"), ThreadId.make("thread-2")]
        : input?.titleRegenerationBeforeStart === "one"
          ? [ThreadId.make("thread-1")]
          : [];
    for (const [index, threadId] of titleRegenerationThreadIds.entries()) {
      await Effect.runPromise(
        engine.dispatch({
          type: "thread.meta.update",
          commandId: CommandId.make(
            `cmd-thread-title-regeneration-before-reactor-start-${index + 1}`,
          ),
          threadId,
          regenerateTitle: true,
        }),
      );
    }

    scope = await Effect.runPromise(Scope.make("sequential"));
    const reactorScope = scope;
    const startReactor = () =>
      Effect.runPromise(
        reactor
          .start()
          .pipe(
            Scope.provide(reactorScope),
            Effect.provideService(ServerActivation, input?.serverActivation),
          ),
      );
    if (!input?.deferReactorStart) await startReactor();
    const ingestion = input?.withRuntimeIngestion
      ? await runtime.runPromise(Effect.service(ProviderRuntimeIngestionService))
      : undefined;
    if (ingestion) await Effect.runPromise(ingestion.start().pipe(Scope.provide(reactorScope)));
    const drain = () =>
      Effect.runPromise(reactor.drain.pipe(Effect.andThen(ingestion?.drain ?? Effect.void)));

    return {
      engine,
      sql,
      fileSystem,
      freezeForMove: (threadId: ThreadId) =>
        runtime!.runPromise(
          Effect.gen(function* () {
            const sql = yield* SqlClient.SqlClient;
            yield* makeThreadExecutionFence(sql).prepare({
              threadId,
              projectId: "project-1",
              relayUrl: "https://relay.example",
              environmentId: "destination",
              generation: 2,
              operationId: "move",
            });
          }),
        ),
      providerService: await runtime.runPromise(Effect.service(ProviderService)),
      emitRuntime: (event: ProviderRuntimeEvent) => PubSub.publish(runtimeEventPubSub, event),
      snapshotQuery,
      readModel: () => Effect.runPromise(snapshotQuery.getSnapshot()),
      readPendingTurnStarts: () =>
        runtime!.runPromise(
          Effect.gen(function* () {
            const sql = yield* SqlClient.SqlClient;
            return yield* sql<{ readonly threadId: string }>`
              SELECT thread_id AS "threadId"
              FROM projection_turns
              WHERE turn_id IS NULL AND state = 'pending'
            `;
          }),
        ),
      tryHandlePromptCommand,
      startSession,
      sendTurn,
      compactThread,
      interruptTurn,
      respondToRequest,
      respondToUserInput,
      stopSession,
      renameBranch,
      pruneWorktrees,
      createWorktree,
      refreshStatus,
      generateBranchName,
      generateThreadTitle,
      runtimeSessions,
      stateDir,
      drain,
      startReactor,
      runEffect,
      get titleRegenerationCompletionDispatchAttempts() {
        return titleRegenerationCompletionDispatchAttempts;
      },
    };
  }

  effectIt.effect.each([false, true])(
    "queued provider work resumes after capture through an alias=%s and preserves manual pause",
    (alias) =>
      Effect.scoped(
        Effect.gen(function* () {
          const sent = yield* Deferred.make<string | undefined>();
          const harness = yield* Effect.promise(() =>
            createHarness({
              sendTurnEffect: (request, callbacks) =>
                Effect.gen(function* () {
                  const parent = yield* CheckoutAdmission;
                  const result = {
                    threadId: request.threadId,
                    turnId: TurnId.make("released-turn"),
                  };
                  if (callbacks) yield* callbacks.onAdmitted(result, "provider-ack");
                  yield* Deferred.succeed(sent, parent);
                  return result;
                }),
            }),
          );
          const checkoutPath = NodePath.join(harness.stateDir, "checkout");
          NodeFS.mkdirSync(checkoutPath, { recursive: true });
          const checkoutRoot = NodeFS.realpathSync(checkoutPath);
          const linkedRoot = NodePath.join(harness.stateDir, "checkout-link");
          if (alias) NodeFS.symlinkSync(checkoutRoot, linkedRoot, "dir");
          yield* harness.engine.dispatch({
            type: "project.meta.update",
            commandId: CommandId.make("canonical-root"),
            projectId: ProjectId.make("project-1"),
            workspaceRoot: alias ? linkedRoot : checkoutRoot,
          });
          const pausedThread = ThreadId.make("paused-sibling");
          yield* harness.engine.dispatch({
            type: "thread.create",
            commandId: CommandId.make("paused-sibling-create"),
            threadId: pausedThread,
            projectId: ProjectId.make("project-1"),
            title: "Paused sibling",
            modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5-codex" },
            runtimeMode: "approval-required",
            interactionMode: "default",
            branch: null,
            worktreePath: null,
            createdAt: "2026-01-01T00:00:00.000Z",
          });
          const capture = makeCheckoutCapture(harness.sql);
          const owner = {
            operationId: "capture",
            threadId: "moving-thread",
            environmentId: "source",
            generation: 1,
          };
          yield* capture.acquireDrain({ ...owner, checkoutRoot, gitCommonRoot: checkoutRoot });
          yield* harness.engine.dispatch({
            type: "thread.prompt.enqueue",
            commandId: CommandId.make("paused-enqueue"),
            threadId: pausedThread,
            message: {
              messageId: MessageId.make("paused-message"),
              text: "remain pending",
              attachments: [],
            },
            runtimeMode: "approval-required",
            interactionMode: "default",
            createdAt: "2026-01-01T00:00:00.000Z",
          });
          yield* harness.engine.dispatch({
            type: "thread.queue.pause",
            commandId: CommandId.make("manual-pause-sibling"),
            threadId: pausedThread,
            createdAt: "2026-01-01T00:00:00.000Z",
          });
          const readQueue = yield* Deferred.make<void>();
          const read = harness.snapshotQuery.getThreadDetailById;
          const spy = vi
            .spyOn(harness.snapshotQuery, "getThreadDetailById")
            .mockImplementation((...args) =>
              read(...args).pipe(Effect.tap(() => Deferred.succeed(readQueue, undefined))),
            );
          yield* harness.engine.dispatch({
            type: "thread.prompt.enqueue",
            commandId: CommandId.make("capture-enqueue"),
            threadId: ThreadId.make("thread-1"),
            message: {
              messageId: MessageId.make("capture-message"),
              text: "do work",
              attachments: [],
            },
            runtimeMode: "approval-required",
            interactionMode: "default",
            createdAt: "2026-01-01T00:00:00.000Z",
          });
          yield* Deferred.await(readQueue);
          yield* Effect.promise(() => harness.drain());
          spy.mockRestore();
          expect(harness.sendTurn).not.toHaveBeenCalled();
          const pending = (yield* Effect.promise(() => harness.readModel())).threads.find(
            (thread) => thread.id === "thread-1",
          )!;
          expect(pending.promptQueue).toMatchObject({ enabled: true, pauseReason: null });
          expect(pending.promptQueue?.entries[0]?.state).toBe("pending");
          yield* capture.release(owner, { outcome: "cancelled" });
          yield* notifyCheckoutCaptureReleased(harness.sql, checkoutRoot);
          const parent = yield* Deferred.await(sent);
          expect(parent).toBeDefined();
          expect((yield* capture.getAdmission(parent!))?.workId).toMatch(
            /^request:server:prompt-claim:/,
          );
          expect(harness.sendTurn).toHaveBeenCalledTimes(1);
          const paused = (yield* Effect.promise(() => harness.readModel())).threads.find(
            (thread) => thread.id === pausedThread,
          )!;
          expect(paused.promptQueue).toMatchObject({
            enabled: false,
            pauseReason: { code: "stopped" },
          });
          expect(paused.promptQueue?.entries[0]?.state).toBe("pending");
        }),
      ),
  );

  effectIt.effect(
    "keeps following prompts queued until the cancelled move's source reopening is acknowledged",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const movingThread = ThreadId.make("thread-1");
          const otherThread = ThreadId.make("other-thread");
          const resumed = yield* Deferred.make<void>();
          const independent = yield* Deferred.make<void>();
          const harness = yield* Effect.promise(() =>
            createHarness({
              sendTurnEffect: (request, callbacks) =>
                Effect.gen(function* () {
                  const result = {
                    threadId: request.threadId,
                    turnId: TurnId.make(`reopened-${request.threadId}`),
                  };
                  if (callbacks) yield* callbacks.onAdmitted(result, "provider-ack");
                  yield* Deferred.succeed(
                    request.threadId === movingThread ? resumed : independent,
                    undefined,
                  );
                  return result;
                }),
            }),
          );
          const checkoutRoot = NodeFS.realpathSync(harness.stateDir);
          const at = "2026-01-01T00:00:00.000Z";
          yield* harness.engine.dispatch({
            type: "project.meta.update",
            commandId: CommandId.make("source-reopen-checkout"),
            projectId: ProjectId.make("project-1"),
            workspaceRoot: checkoutRoot,
          });
          yield* harness.engine.dispatch({
            type: "thread.create",
            commandId: CommandId.make("other-thread-create"),
            threadId: otherThread,
            projectId: ProjectId.make("project-1"),
            title: "Unrelated prompt",
            modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5-codex" },
            runtimeMode: "approval-required",
            interactionMode: "default",
            branch: null,
            worktreePath: null,
            createdAt: at,
          });
          const owner = {
            threadId: movingThread,
            projectId: "project-1",
            relayUrl: "https://relay.example",
            environmentId: "source",
            generation: 2,
            operationId: "return-move",
          };
          const fences = makeThreadExecutionFence(harness.sql);
          yield* fences.prepare(owner);
          yield* fences.activate(owner);
          yield* harness.sql`INSERT INTO thread_move_source_reopens
            (operation_id,thread_id,relay_url,environment_id,generation,message_id)
            VALUES (${owner.operationId},${owner.threadId},${owner.relayUrl},${owner.environmentId},${owner.generation},'removed-move')`;
          const readMovingQueue = yield* Deferred.make<void>();
          const read = harness.snapshotQuery.getThreadDetailById;
          const spy = vi
            .spyOn(harness.snapshotQuery, "getThreadDetailById")
            .mockImplementation((...args) =>
              read(...args).pipe(
                Effect.tap((thread) =>
                  Option.isSome(thread) && thread.value.id === movingThread
                    ? Deferred.succeed(readMovingQueue, undefined)
                    : Effect.void,
                ),
              ),
            );
          for (const threadId of [movingThread, otherThread])
            yield* harness.engine.dispatch({
              type: "thread.prompt.enqueue",
              commandId: CommandId.make(`enqueue-${threadId}`),
              threadId,
              message: {
                messageId: MessageId.make(`message-${threadId}`),
                text: "continue work",
                attachments: [],
              },
              runtimeMode: "approval-required",
              interactionMode: "default",
              createdAt: at,
            });
          yield* Deferred.await(readMovingQueue);
          yield* Deferred.await(independent);
          yield* Effect.promise(harness.drain);
          spy.mockRestore();
          expect(harness.sendTurn).toHaveBeenCalledTimes(1);
          const pending = (yield* Effect.promise(harness.readModel)).threads.find(
            (thread) => thread.id === movingThread,
          );
          expect(pending?.promptQueue).toMatchObject({ enabled: true, pauseReason: null });
          expect(pending?.promptQueue?.entries[0]?.state).toBe("pending");
          yield* harness.sql`DELETE FROM thread_move_source_reopens WHERE operation_id=${owner.operationId}`;
          yield* notifyCheckoutCaptureReleased(harness.sql, checkoutRoot);
          yield* Deferred.await(resumed);
          expect(harness.sendTurn).toHaveBeenCalledTimes(2);
        }),
      ),
  );

  effectIt.effect(
    "a checkout release skips unreadable unrelated roots and wakes aliased queues",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const baseDir = NodeFS.mkdtempSync(
            NodePath.join(NodeOS.tmpdir(), "t3code-release-roots-"),
          );
          const unreadableRoot = NodePath.join(baseDir, "unreadable");
          const checkoutPath = NodePath.join(baseDir, "checkout");
          NodeFS.mkdirSync(unreadableRoot);
          NodeFS.mkdirSync(checkoutPath);
          const checkoutRoot = NodeFS.realpathSync(checkoutPath);
          const alias = NodePath.join(baseDir, "checkout-link");
          NodeFS.symlinkSync(checkoutRoot, alias, "dir");
          const sent = yield* Deferred.make<ThreadId>();
          const harness = yield* Effect.promise(() =>
            createHarness({
              baseDir,
              workspaceRoot: unreadableRoot,
              sendTurnEffect: (request, callbacks) =>
                Effect.gen(function* () {
                  const result = {
                    threadId: request.threadId,
                    turnId: TurnId.make("released-turn"),
                  };
                  if (callbacks) yield* callbacks.onAdmitted(result, "provider-ack");
                  yield* Deferred.succeed(sent, request.threadId);
                  return result;
                }),
            }),
          );
          const projectId = ProjectId.make("project-2");
          const createdAt = "2026-01-01T00:00:00.000Z";
          const modelSelection = {
            instanceId: ProviderInstanceId.make("codex"),
            model: "gpt-5-codex",
          };
          yield* harness.engine.dispatch({
            type: "project.create",
            commandId: CommandId.make("alias-project"),
            projectId,
            title: "Alias",
            workspaceRoot: alias,
            defaultModelSelection: modelSelection,
            createdAt,
          });
          for (const id of ["thread-2", "thread-3"])
            yield* harness.engine.dispatch({
              type: "thread.create",
              commandId: CommandId.make(`${id}-create`),
              threadId: ThreadId.make(id),
              projectId,
              title: id,
              modelSelection,
              runtimeMode: "approval-required",
              interactionMode: "default",
              branch: null,
              worktreePath: null,
              createdAt,
            });
          const captures = makeCheckoutCapture(harness.sql);
          const owner = {
            operationId: "capture-readable-alias",
            threadId: "moving-sibling",
            environmentId: "source",
            generation: 1,
          };
          yield* captures.acquireDrain({ ...owner, checkoutRoot, gitCommonRoot: checkoutRoot });
          const readQueue = yield* Deferred.make<void>();
          const read = harness.snapshotQuery.getThreadDetailById;
          const readSpy = vi
            .spyOn(harness.snapshotQuery, "getThreadDetailById")
            .mockImplementation((...args) =>
              read(...args).pipe(
                Effect.tap(() =>
                  args[0] === "thread-2" ? Deferred.succeed(readQueue, undefined) : Effect.void,
                ),
              ),
            );
          for (const id of ["thread-2", "thread-3"])
            yield* harness.engine.dispatch({
              type: "thread.prompt.enqueue",
              commandId: CommandId.make(`${id}-enqueue`),
              threadId: ThreadId.make(id),
              message: {
                messageId: MessageId.make(`${id}-message`),
                text: "do work",
                attachments: [],
              },
              runtimeMode: "approval-required",
              interactionMode: "default",
              createdAt,
            });
          yield* harness.engine.dispatch({
            type: "thread.queue.pause",
            commandId: CommandId.make("manual-pause"),
            threadId: ThreadId.make("thread-3"),
            createdAt,
          });
          yield* Deferred.await(readQueue);
          yield* Effect.promise(harness.drain);
          readSpy.mockRestore();
          const realPath = harness.fileSystem.realPath;
          const fsSpy = vi.spyOn(harness.fileSystem, "realPath").mockImplementation((root) =>
            root === unreadableRoot
              ? Effect.fail(
                  PlatformError.systemError({
                    _tag: "PermissionDenied",
                    module: "FileSystem",
                    method: "realPath",
                    pathOrDescriptor: root,
                  }),
                )
              : realPath(root),
          );
          yield* Effect.addFinalizer(() => Effect.sync(() => fsSpy.mockRestore()));
          yield* captures.release(owner, { outcome: "cancelled" });
          yield* notifyCheckoutCaptureReleased(harness.sql, checkoutRoot);
          const started = yield* Deferred.await(sent);
          fsSpy.mockRestore();
          expect(started).toBe("thread-2");
          expect(harness.sendTurn).toHaveBeenCalledTimes(1);
          const paused = (yield* Effect.promise(harness.readModel)).threads.find(
            (thread) => thread.id === "thread-3",
          )!;
          expect(paused.promptQueue).toMatchObject({
            enabled: false,
            pauseReason: { code: "stopped" },
          });
          expect(paused.promptQueue?.entries[0]?.state).toBe("pending");
        }),
      ),
  );

  effectIt.effect.each([false, true])(
    "capture rejection stays queued without changing manual pause=%s",
    (paused) =>
      Effect.scoped(
        Effect.gen(function* () {
          let harness: Awaited<ReturnType<typeof createHarness>>;
          const checkoutRoot = NodePath.join(
            NodeFS.realpathSync(NodeOS.tmpdir()),
            "provider-project",
          );
          const owner = {
            operationId: "capture",
            threadId: "moving-thread",
            environmentId: "source",
            generation: 1,
          };
          harness = yield* Effect.promise(() =>
            createHarness({
              sendTurnEffect: (request) =>
                Effect.gen(function* () {
                  yield* makeCheckoutCapture(harness.sql)
                    .acquireDrain({
                      ...owner,
                      checkoutRoot,
                      gitCommonRoot: checkoutRoot,
                    })
                    .pipe(Effect.orDie);
                  if (paused)
                    yield* harness.engine
                      .dispatch({
                        type: "thread.queue.pause",
                        commandId: CommandId.make("manual-pause"),
                        threadId: request.threadId,
                        createdAt: "2026-01-01T00:00:00.000Z",
                      })
                      .pipe(Effect.orDie);
                  return yield* new ProviderExecutionError({
                    threadId: request.threadId,
                    operation: "send-turn",
                    uncertain: false,
                    waitingForCheckout: true,
                  });
                }),
            }),
          );
          yield* harness.engine.dispatch({
            type: "project.meta.update",
            commandId: CommandId.make("canonical-root"),
            projectId: ProjectId.make("project-1"),
            workspaceRoot: checkoutRoot,
          });
          const stream = yield* harness.engine.subscribeDomainEvents;
          const released = yield* stream.pipe(
            Stream.filter(
              (event) =>
                event.type === "thread.prompt-queue-changed" &&
                event.payload.entry?.state === "pending" &&
                event.commandId?.endsWith(":release") === true,
            ),
            Stream.take(1),
            Stream.runDrain,
            Effect.forkScoped,
          );
          yield* harness.engine.dispatch({
            type: "thread.prompt.enqueue",
            commandId: CommandId.make("capture-enqueue"),
            threadId: ThreadId.make("thread-1"),
            message: {
              messageId: MessageId.make("capture-message"),
              text: "do work",
              attachments: [],
            },
            runtimeMode: "approval-required",
            interactionMode: "default",
            createdAt: "2026-01-01T00:00:00.000Z",
          });
          yield* Fiber.join(released);
          yield* Effect.promise(() => harness.drain());
          const thread = (yield* Effect.promise(() => harness.readModel())).threads[0]!;
          expect(thread.promptQueue?.enabled).toBe(!paused);
          if (paused) expect(thread.promptQueue?.pauseReason).toMatchObject({ code: "stopped" });
          else expect(thread.promptQueue?.pauseReason).toBeNull();
          expect(thread.promptQueue?.entries[0]?.state).toBe("pending");
          expect(
            thread.activities.some((activity) => activity.kind === "provider.turn.start.failed"),
          ).toBe(false);
          expect(
            yield* makeCheckoutCapture(harness.sql).blockers({
              checkoutRoot,
              gitCommonRoot: checkoutRoot,
            }),
          ).toEqual([]);
          expect(harness.sendTurn).toHaveBeenCalledTimes(1);
        }),
      ),
  );

  effectIt.effect(
    "settles the original accepted request after replaying a prompt deferred by compaction",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const compactionStarted = yield* Deferred.make<void>();
          const releaseCompaction = yield* Deferred.make<void>();
          const sent = yield* Deferred.make<string>();
          let captures: ReturnType<typeof makeCheckoutCapture>;
          const harness = yield* Effect.promise(() =>
            createHarness({
              compactThreadEffect: () =>
                Deferred.succeed(compactionStarted, undefined).pipe(
                  Effect.andThen(Deferred.await(releaseCompaction)),
                ),
              sendTurnEffect: (request) =>
                Effect.gen(function* () {
                  const admissionId = yield* CheckoutAdmission;
                  if (!admissionId) return yield* Effect.die("Missing accepted request");
                  const accepted = yield* captures.getAdmission(admissionId).pipe(Effect.orDie);
                  const invocation = yield* captures
                    .admit({
                      threadId: request.threadId,
                      workId: "send-turn:replayed-native-request",
                      kind: "provider",
                      checkoutRoot: accepted!.checkoutRoot,
                      parentAdmissionId: admissionId,
                    })
                    .pipe(Effect.orDie);
                  yield* captures
                    .bindTurn(invocation.admissionId, "replayed-turn")
                    .pipe(Effect.orDie);
                  yield* Deferred.succeed(sent, admissionId);
                  return { threadId: request.threadId, turnId: TurnId.make("replayed-turn") };
                }),
            }),
          );
          captures = makeCheckoutCapture(harness.sql);
          const threadId = ThreadId.make("thread-1");
          const createdAt = "2026-01-01T00:00:00.000Z";
          yield* harness.engine.dispatch({
            type: "thread.message.user.append",
            commandId: CommandId.make("existing-conversation"),
            threadId,
            message: {
              messageId: MessageId.make("existing-message"),
              text: "hello",
              attachments: [],
            },
            createdAt,
          });
          const start = (id: string, text: string) =>
            harness.engine.dispatch({
              type: "thread.turn.start",
              commandId: CommandId.make(id),
              threadId,
              message: { messageId: MessageId.make(id), role: "user", text, attachments: [] },
              runtimeMode: "approval-required",
              interactionMode: "default",
              createdAt,
            });
          yield* start("native-compaction", "/compact");
          yield* Deferred.await(compactionStarted);
          yield* start("deferred-request", "Continue after compaction");
          yield* Effect.promise(() => harness.drain());
          const original = yield* captures.lookupAdmission(
            threadId,
            "request:deferred-request",
            "provider",
          );
          expect(original?.completed).toBe(0);
          const owner = {
            operationId: "capture-during-compaction",
            threadId: "moving-sibling",
            environmentId: "source",
            generation: 1,
          };
          yield* captures.acquireDrain({
            ...owner,
            checkoutRoot: original!.checkoutRoot,
            gitCommonRoot: original!.gitCommonRoot,
          });
          yield* Deferred.succeed(releaseCompaction, undefined);
          const replay = yield* Deferred.await(sent);
          expect((yield* captures.getAdmission(replay))?.parentAdmissionId).toBe(
            original!.admissionId,
          );
          yield* captures.completeTurn(threadId, "replayed-turn");
          expect((yield* captures.getAdmission(replay))?.completed).toBe(1);
          expect((yield* captures.getAdmission(original!.admissionId))?.completed).toBe(1);
          expect(
            yield* captures.blockers({
              checkoutRoot: original!.checkoutRoot,
              gitCommonRoot: original!.gitCommonRoot,
            }),
          ).toEqual([]);
          yield* captures.enterCapturing(owner);
        }),
      ),
  );

  effectIt.effect.each(["while-compacting", "during-replay"] as const)(
    "settles an accepted prompt cancelled %s",
    (when) =>
      Effect.scoped(
        Effect.gen(function* () {
          const compactionStarted = yield* Deferred.make<void>();
          const releaseCompaction = yield* Deferred.make<void>();
          const replayStarted = yield* Deferred.make<void>();
          const releaseReplay = yield* Deferred.make<void>();
          const replayDispatched = yield* Deferred.make<CommandId>();
          const harness = yield* Effect.promise(() =>
            createHarness({
              compactThreadEffect: () =>
                Deferred.succeed(compactionStarted, undefined).pipe(
                  Effect.andThen(Deferred.await(releaseCompaction)),
                ),
              beforeTurnStartDispatch: () =>
                Deferred.succeed(replayStarted, undefined).pipe(
                  Effect.andThen(Deferred.await(releaseReplay)),
                ),
              afterTurnStartDispatch: (commandId) =>
                Deferred.succeed(replayDispatched, commandId).pipe(Effect.asVoid),
            }),
          );
          const captures = makeCheckoutCapture(harness.sql);
          const threadId = ThreadId.make("thread-1");
          const createdAt = "2026-01-01T00:00:00.000Z";
          yield* harness.engine.dispatch({
            type: "thread.message.user.append",
            commandId: CommandId.make("existing-conversation"),
            threadId,
            message: {
              messageId: MessageId.make("existing-message"),
              text: "hello",
              attachments: [],
            },
            createdAt,
          });
          for (const [id, text] of [
            ["native-compaction", "/compact"],
            ["cancelled-request", "continue"],
          ]) {
            yield* harness.engine.dispatch({
              type: "thread.turn.start",
              commandId: CommandId.make(id!),
              threadId,
              message: {
                messageId: MessageId.make(id!),
                role: "user",
                text: text!,
                attachments: [],
              },
              runtimeMode: "approval-required",
              interactionMode: "default",
              createdAt,
            });
            if (id === "native-compaction") yield* Deferred.await(compactionStarted);
          }
          yield* Effect.promise(() => harness.drain());
          const accepted = yield* captures.lookupAdmission(
            threadId,
            "request:cancelled-request",
            "provider",
          );
          const owner = {
            operationId: "capture-during-replay-cancel",
            threadId: "moving-sibling",
            environmentId: "source",
            generation: 1,
          };
          yield* captures.acquireDrain({
            ...owner,
            checkoutRoot: accepted!.checkoutRoot,
            gitCommonRoot: accepted!.gitCommonRoot,
          });
          const events = yield* harness.engine.subscribeDomainEvents;
          const rejected = yield* events.pipe(
            Stream.filter(
              (event) =>
                event.type === "thread.activity-appended" &&
                event.payload.activity.summary === "Queued message was not sent",
            ),
            Stream.take(1),
            Stream.runDrain,
            Effect.forkScoped,
          );
          if (when === "during-replay") {
            yield* Deferred.succeed(releaseCompaction, undefined);
            yield* Deferred.await(replayStarted);
          }
          yield* harness.engine.dispatch({
            type: "thread.session.stop",
            commandId: CommandId.make("stop-before-compaction-resume"),
            threadId,
            createdAt,
          });
          yield* Effect.promise(() => harness.drain());
          if (when === "during-replay") yield* Deferred.succeed(releaseReplay, undefined);
          yield* Fiber.join(rejected);
          const cancelled = yield* captures.lookupAdmission(
            threadId,
            "request:cancelled-request",
            "provider",
          );
          expect(cancelled?.completed).toBe(1);
          if (when === "during-replay") {
            const commandId = yield* Deferred.await(replayDispatched);
            const replay = yield* captures.lookupAdmission(
              threadId,
              `request:${commandId}`,
              "provider",
            );
            expect(replay).toMatchObject({
              completed: 1,
              parentAdmissionId: cancelled!.admissionId,
            });
          }
          const blockers = yield* captures.blockers(cancelled!);
          expect(blockers.map((entry) => entry.workId)).toEqual(
            when === "during-replay" ? [] : ["request:native-compaction"],
          );
          if (when === "during-replay") yield* captures.enterCapturing(owner);
          expect(harness.sendTurn).not.toHaveBeenCalled();
          yield* Deferred.succeed(releaseCompaction, undefined);
        }),
      ),
  );

  effectIt.effect(
    "a known replay rejection settles request ancestors and preserves native evidence",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const compactionStarted = yield* Deferred.make<void>();
          const releaseCompaction = yield* Deferred.make<void>();
          const replayDispatched = yield* Deferred.make<CommandId>();
          const harness = yield* Effect.promise(() =>
            createHarness({
              compactThreadEffect: () =>
                Deferred.succeed(compactionStarted, undefined).pipe(
                  Effect.andThen(Deferred.await(releaseCompaction)),
                ),
              afterTurnStartDispatch: (commandId) =>
                Deferred.succeed(replayDispatched, commandId).pipe(Effect.asVoid),
              sendTurnEffect: (request) =>
                Effect.fail(
                  new ProviderAdapterSessionNotFoundError({
                    provider: "codex",
                    threadId: request.threadId,
                  }),
                ),
            }),
          );
          const captures = makeCheckoutCapture(harness.sql);
          const threadId = ThreadId.make("thread-1");
          const createdAt = "2026-01-01T00:00:00.000Z";
          yield* harness.engine.dispatch({
            type: "thread.message.user.append",
            commandId: CommandId.make("existing-conversation"),
            threadId,
            message: {
              messageId: MessageId.make("existing-message"),
              text: "hello",
              attachments: [],
            },
            createdAt,
          });
          const start = (id: string, text: string, parentCheckoutAdmissionId?: string) =>
            harness.engine.dispatch(
              {
                type: "thread.turn.start",
                commandId: CommandId.make(id),
                threadId,
                message: { messageId: MessageId.make(id), role: "user", text, attachments: [] },
                runtimeMode: "approval-required",
                interactionMode: "default",
                createdAt,
              },
              parentCheckoutAdmissionId ? { parentCheckoutAdmissionId } : undefined,
            );
          yield* start("native-compaction", "/compact");
          yield* Deferred.await(compactionStarted);
          const compact = yield* captures.lookupAdmission(
            threadId,
            "request:native-compaction",
            "provider",
          );
          const scope = {
            checkoutRoot: compact!.checkoutRoot,
            gitCommonRoot: compact!.gitCommonRoot,
          };
          const bound = yield* captures.admit({
            ...scope,
            threadId,
            kind: "provider",
            workId: "request:still-running",
          });
          yield* captures.bindTurn(bound.admissionId, "still-running-turn");
          yield* start("deferred-request", "continue", bound.admissionId);
          yield* Effect.promise(() => harness.drain());
          const original = yield* captures.lookupAdmission(
            threadId,
            "request:deferred-request",
            "provider",
          );
          const uncertain = yield* captures.admit({
            ...scope,
            threadId,
            kind: "provider",
            workId: "send-turn:uncertain-child",
            parentAdmissionId: original!.admissionId,
          });
          const owner = {
            operationId: "capture-during-replay",
            threadId: "moving-sibling",
            environmentId: "source",
            generation: 1,
          };
          yield* captures.acquireDrain({ ...owner, ...scope });
          const events = yield* harness.engine.subscribeDomainEvents;
          const rejected = yield* events.pipe(
            Stream.filter(
              (event) =>
                event.type === "thread.activity-appended" &&
                event.payload.activity.summary === "Provider turn start failed",
            ),
            Stream.take(1),
            Stream.runDrain,
            Effect.forkScoped,
          );
          yield* Deferred.succeed(releaseCompaction, undefined);
          yield* Fiber.join(rejected);
          const replayCommandId = yield* Deferred.await(replayDispatched);
          const replay = yield* captures.lookupAdmission(
            threadId,
            `request:${replayCommandId}`,
            "provider",
          );
          expect(replay).toMatchObject({
            completed: 1,
            turnId: null,
            parentAdmissionId: original!.admissionId,
          });
          expect((yield* captures.getAdmission(original!.admissionId))?.completed).toBe(1);
          expect((yield* captures.getAdmission(bound.admissionId))?.completed).toBe(0);
          expect((yield* captures.getAdmission(uncertain.admissionId))?.completed).toBe(0);
          expect((yield* captures.blockers(scope)).map((entry) => entry.workId)).toEqual([
            "request:still-running",
            "send-turn:uncertain-child",
          ]);
        }),
      ),
  );

  effectIt.effect(
    "legacy direct starts defer before their handled cache and resume after capture",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const activation = yield* Deferred.make<void>();
          const sent = yield* Deferred.make<string | undefined>();
          const harness = yield* Effect.promise(() =>
            createHarness({
              serverActivation: Deferred.await(activation),
              sendTurnEffect: (request) =>
                Effect.gen(function* () {
                  yield* Deferred.succeed(sent, yield* CheckoutAdmission);
                  return { threadId: request.threadId, turnId: TurnId.make("legacy-turn") };
                }),
            }),
          );
          const checkoutRoot = NodePath.join(
            NodeFS.realpathSync(NodeOS.tmpdir()),
            "provider-project",
          );
          yield* harness.engine.dispatch({
            type: "project.meta.update",
            commandId: CommandId.make("canonical-root"),
            projectId: ProjectId.make("project-1"),
            workspaceRoot: checkoutRoot,
          });
          yield* harness.engine.dispatch({
            type: "thread.turn.start",
            commandId: CommandId.make("legacy-start"),
            threadId: ThreadId.make("thread-1"),
            message: {
              messageId: MessageId.make("legacy-message"),
              role: "user",
              text: "do work",
              attachments: [],
            },
            runtimeMode: "approval-required",
            interactionMode: "default",
            createdAt: "2026-01-01T00:00:00.000Z",
          });
          // Recreate an event persisted before the engine reserved provider requests.
          yield* harness.sql`DELETE FROM checkout_work_admissions WHERE work_id='request:legacy-start'`;
          const capture = makeCheckoutCapture(harness.sql);
          const owner = {
            operationId: "capture",
            threadId: "moving-thread",
            environmentId: "source",
            generation: 1,
          };
          yield* capture.acquireDrain({ ...owner, checkoutRoot, gitCommonRoot: checkoutRoot });
          const readThread = yield* Deferred.make<void>();
          const read = harness.snapshotQuery.getThreadShellById;
          const spy = vi
            .spyOn(harness.snapshotQuery, "getThreadShellById")
            .mockImplementation((id) =>
              read(id).pipe(Effect.tap(() => Deferred.succeed(readThread, undefined))),
            );
          yield* Deferred.succeed(activation, undefined);
          yield* Deferred.await(readThread);
          yield* Effect.promise(() => harness.drain());
          spy.mockRestore();
          expect(harness.sendTurn).not.toHaveBeenCalled();
          yield* capture.release(owner, { outcome: "cancelled" });
          yield* notifyCheckoutCaptureReleased(harness.sql, checkoutRoot);
          const parent = yield* Deferred.await(sent);
          expect((yield* capture.getAdmission(parent!))?.workId).toBe("request:legacy-start");
          expect(harness.sendTurn).toHaveBeenCalledTimes(1);
          const thread = (yield* Effect.promise(() => harness.readModel())).threads[0]!;
          expect(
            thread.activities.some((activity) => activity.kind === "provider.turn.start.failed"),
          ).toBe(false);
        }),
      ),
  );

  effectIt.effect.each(["new", "ready", "stopped"] as const)(
    "handles sign-out for a %s thread before worktree repair, text helpers, or startup",
    (sessionStatus) =>
      Effect.gen(function* () {
        const instanceId = ProviderInstanceId.make("antigravity-personal");
        const handled = yield* Deferred.make<void>();
        const harness = yield* Effect.promise(() =>
          createHarness({
            ...(sessionStatus === "new"
              ? {}
              : {
                  threadModelSelection: { instanceId, model: "gemini-3.1-pro" },
                }),
            tryHandlePromptCommandEffect: () =>
              Deferred.succeed(handled, undefined).pipe(Effect.as(true)),
          }),
        );
        const threadId = ThreadId.make("thread-1");
        const createdAt = "2026-01-01T00:00:00.000Z";
        if (sessionStatus !== "new") {
          yield* harness.engine.dispatch({
            type: "thread.session.set",
            commandId: CommandId.make("cmd-sign-out-bound-session"),
            threadId,
            session: {
              threadId,
              providerInstanceId: instanceId,
              providerName: "antigravity",
              status: sessionStatus,
              runtimeMode: "approval-required",
              activeTurnId: null,
              lastError: null,
              updatedAt: createdAt,
            },
            createdAt,
          });
        }
        yield* harness.engine.dispatch({
          type: "thread.meta.update",
          commandId: CommandId.make("cmd-sign-out-worktree"),
          threadId,
          title: "New thread",
          branch: "t3code/1234abcd",
          worktreePath: NodePath.join(harness.stateDir, "missing-worktree"),
        });

        yield* harness.engine.dispatch({
          type: "thread.turn.start",
          commandId: CommandId.make("cmd-provider-sign-out"),
          threadId,
          message: {
            messageId: MessageId.make("message-provider-sign-out"),
            role: "user",
            text: "/logout",
            attachments: [],
          },
          modelSelection: {
            instanceId:
              sessionStatus === "new" ? instanceId : ProviderInstanceId.make("antigravity-other"),
            model: "gemini-3.1-pro",
          },
          interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
          runtimeMode: "approval-required",
          createdAt,
        });
        yield* Deferred.await(handled);
        yield* Effect.promise(() => harness.drain());

        const thread = (yield* Effect.promise(() => harness.readModel())).threads.find(
          (entry) => entry.id === threadId,
        );
        expect(thread?.session).toMatchObject({
          status: "stopped",
          providerName: "antigravity",
          providerInstanceId: instanceId,
          activeTurnId: null,
          lastError: null,
        });
        expect(thread?.messages.map((message) => message.text)).toEqual(["/logout"]);
        expect(thread?.activities).toContainEqual(
          expect.objectContaining({ kind: "provider.auth.signed-out", tone: "info", turnId: null }),
        );
        expect(yield* Effect.promise(() => harness.readPendingTurnStarts())).toEqual([]);
        expect(harness.tryHandlePromptCommand).toHaveBeenCalledWith({
          instanceId,
          text: "/logout",
          hasAttachments: false,
        });
        expect(harness.pruneWorktrees).not.toHaveBeenCalled();
        expect(harness.createWorktree).not.toHaveBeenCalled();
        expect(harness.generateThreadTitle).not.toHaveBeenCalled();
        expect(harness.generateBranchName).not.toHaveBeenCalled();
        expect(harness.startSession).not.toHaveBeenCalled();
        expect(harness.sendTurn).not.toHaveBeenCalled();
      }),
  );

  effectIt.effect("clears a failed sign-out request without sending it as a prompt", () =>
    Effect.gen(function* () {
      const instanceId = ProviderInstanceId.make("antigravity-personal");
      const handled = yield* Deferred.make<void>();
      const harness = yield* Effect.promise(() =>
        createHarness({
          threadModelSelection: { instanceId, model: "gemini-3.1-pro" },
          tryHandlePromptCommandEffect: () =>
            Deferred.succeed(handled, undefined).pipe(
              Effect.andThen(
                Effect.fail(
                  new ProviderSetupError({
                    instanceId,
                    operation: "logout",
                    detail: "The provider could not sign out. Try again.",
                  }),
                ),
              ),
            ),
        }),
      );
      const threadId = ThreadId.make("thread-1");

      yield* harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-provider-sign-out-failed"),
        threadId,
        message: {
          messageId: MessageId.make("message-provider-sign-out-failed"),
          role: "user",
          text: "/logout",
          attachments: [],
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: "2026-01-01T00:00:00.000Z",
      });
      yield* Deferred.await(handled);
      yield* Effect.promise(() => harness.drain());

      const thread = (yield* Effect.promise(() => harness.readModel())).threads.find(
        (entry) => entry.id === threadId,
      );
      expect(thread?.session).toMatchObject({
        status: "error",
        activeTurnId: null,
        lastError: expect.stringContaining("The provider could not sign out. Try again."),
      });
      expect(thread?.activities).toContainEqual(
        expect.objectContaining({ kind: "provider.turn.start.failed", tone: "error" }),
      );
      expect(
        thread?.activities.some((activity) => activity.kind === "provider.auth.signed-out"),
      ).toBe(false);
      expect(yield* Effect.promise(() => harness.readPendingTurnStarts())).toEqual([]);
      expect(harness.startSession).not.toHaveBeenCalled();
      expect(harness.sendTurn).not.toHaveBeenCalled();
    }),
  );

  effectIt.effect.each([
    { label: "a command mention", text: "What does /logout do?", attachments: [] },
    {
      label: "a command with an attachment",
      text: "/logout",
      attachments: [
        {
          type: "file" as const,
          id: "attached-notes",
          name: "notes.txt",
          mimeType: "text/plain",
          sizeBytes: 8,
        },
      ],
    },
    { label: "another provider's command", text: "/logout", attachments: [] },
  ])("sends $label when the provider auth handler leaves it unhandled", ({ text, attachments }) =>
    Effect.gen(function* () {
      const started = yield* Deferred.make<void>();
      const harness = yield* Effect.promise(() =>
        createHarness({
          startSessionEffect: (session) =>
            Deferred.succeed(started, undefined).pipe(Effect.as(session)),
        }),
      );

      yield* harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-provider-command-unhandled"),
        threadId: ThreadId.make("thread-1"),
        message: {
          messageId: MessageId.make("message-provider-command-unhandled"),
          role: "user",
          text,
          attachments,
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: "2026-01-01T00:00:00.000Z",
      });
      yield* Deferred.await(started);
      yield* Effect.promise(() => harness.drain());

      expect(harness.tryHandlePromptCommand).toHaveBeenCalledWith({
        instanceId: ProviderInstanceId.make("codex"),
        text,
        hasAttachments: attachments.length > 0,
      });
      expect(harness.sendTurn).toHaveBeenCalledWith(
        expect.objectContaining({
          input: text,
          ...(attachments.length > 0 ? { attachments } : {}),
        }),
      );
    }),
  );

  effectIt.effect.each(["Steer", "local command"] as const)(
    "shared Stop fences a %s still in preparation",
    (kind) =>
      Effect.scoped(
        Effect.gen(function* () {
          const harness = yield* Effect.promise(() => createHarness());
          const threadId = ThreadId.make("thread-1");
          const createdAt = "2026-01-01T00:00:00.000Z";
          const target = TurnId.make("steer-target");
          if (kind === "Steer")
            yield* harness.engine.dispatch({
              type: "thread.session.set",
              commandId: CommandId.make("steer-session"),
              threadId,
              session: {
                threadId,
                providerName: "codex",
                providerInstanceId: ProviderInstanceId.make("codex"),
                status: "running",
                runtimeMode: "approval-required",
                activeTurnId: target,
                lastError: null,
                updatedAt: createdAt,
              },
              createdAt,
            });
          const preparing = yield* Deferred.make<void>();
          const releaseRead = yield* Deferred.make<void>();
          const workflows = yield* Effect.promise(() => harness.runEffect(WorkflowRunStore));
          const lookup = workflows.getByThread;
          yield* Effect.acquireRelease(
            Effect.sync(() =>
              vi.spyOn(workflows, "getByThread").mockImplementation((id) =>
                Effect.gen(function* () {
                  const thread = yield* harness.snapshotQuery
                    .getThreadDetailById(ThreadId.make(id))
                    .pipe(Effect.orDie);
                  // The pre-claim lookup sees a pending prompt. The delivery
                  // lookup runs after the handoff and before any provider call.
                  if (
                    Option.isSome(thread) &&
                    thread.value.promptQueue?.handoff?.mode ===
                      (kind === "Steer" ? "steer" : "next-turn") &&
                    (yield* Deferred.succeed(preparing, undefined))
                  )
                    yield* Deferred.await(releaseRead);
                  return yield* lookup(id);
                }),
              ),
            ),
            (spy) => Effect.sync(() => spy.mockRestore()),
          );
          const stream = yield* harness.engine.subscribeDomainEvents;
          const released = yield* stream.pipe(
            Stream.filter(
              (event) =>
                event.type === "thread.prompt-queue-changed" &&
                event.commandId?.endsWith(":release") === true &&
                event.payload.handoff === null &&
                event.payload.entry?.state === "pending" &&
                event.payload.entry.messageId === "steer-message",
            ),
            Stream.take(1),
            Stream.runDrain,
            Effect.forkScoped({ startImmediately: true }),
          );
          yield* harness.engine.dispatch({
            type: "thread.prompt.enqueue",
            commandId: CommandId.make("steer-enqueue"),
            threadId,
            message: {
              messageId: MessageId.make("steer-message"),
              text: kind === "Steer" ? "steer" : "/logout",
              attachments: [],
            },
            runtimeMode: "approval-required",
            interactionMode: "default",
            createdAt,
          });
          if (kind === "Steer")
            yield* harness.engine.dispatch({
              type: "thread.prompt.steer",
              commandId: CommandId.make("steer-attempt"),
              threadId,
              messageId: MessageId.make("steer-message"),
              expectedRevision: 1,
              expectedTurnId: target,
              createdAt,
            });
          yield* Deferred.await(preparing);
          yield* harness.engine.dispatch({
            type: "thread.queue.pause",
            commandId: CommandId.make("steer-stop"),
            threadId,
            createdAt,
          });
          yield* Deferred.succeed(releaseRead, undefined);
          yield* Fiber.join(released);
          const thread = (yield* Effect.promise(() => harness.readModel())).threads[0]!;
          expect(thread.promptQueue?.enabled).toBe(false);
          expect(thread.promptQueue?.entries[0]?.state).toBe("pending");
          expect(thread.messages).toHaveLength(0);
          expect(harness.sendTurn).not.toHaveBeenCalled();
          expect(harness.tryHandlePromptCommand).not.toHaveBeenCalled();
        }),
      ),
  );

  effectIt.effect.each([false, true])(
    "portable execution receipt preserves uncertainty (%s)",
    (uncertain) =>
      Effect.scoped(
        Effect.gen(function* () {
          const harness = yield* Effect.promise(() =>
            createHarness({
              sendTurnEffect: (input) =>
                Effect.fail(
                  new ProviderExecutionError({
                    threadId: input.threadId,
                    operation: "send-turn",
                    uncertain,
                  }),
                ),
            }),
          );
          const threadId = ThreadId.make("thread-1");
          const stream = yield* harness.engine.subscribeDomainEvents;
          const settled = yield* stream.pipe(
            Stream.filter(
              (event) =>
                event.type === "thread.prompt-queue-changed" &&
                event.payload.entry?.state === (uncertain ? "unknown" : "pending") &&
                event.commandId?.endsWith(uncertain ? ":unknown" : ":release") === true,
            ),
            Stream.take(1),
            Stream.runDrain,
            Effect.forkScoped,
          );
          yield* harness.engine.dispatch({
            type: "thread.prompt.enqueue",
            commandId: CommandId.make("portable-enqueue"),
            threadId,
            message: {
              messageId: MessageId.make("portable-message"),
              text: "do work",
              attachments: [],
            },
            runtimeMode: "approval-required",
            interactionMode: "default",
            createdAt: "2026-01-01T00:00:00.000Z",
          });
          yield* Fiber.join(settled);
          const thread = (yield* Effect.promise(() => harness.readModel())).threads[0]!;
          expect(thread.promptQueue?.entries[0]?.state).toBe(uncertain ? "unknown" : "pending");
          expect(thread.messages).toHaveLength(0);
          expect(harness.sendTurn).toHaveBeenCalledTimes(1);
        }),
      ),
  );

  effectIt.effect.each(["validation", "missing-session"] as const)(
    "shared Steer preflight rejection leaves the prompt pending without uncertainty (%s)",
    (rejection) =>
      Effect.scoped(
        Effect.gen(function* () {
          const harness = yield* Effect.promise(() =>
            createHarness({
              sendTurnEffect: () =>
                Effect.fail(
                  rejection === "missing-session"
                    ? new ProviderAdapterSessionNotFoundError({
                        provider: "codex",
                        threadId: "thread-1",
                      })
                    : new ProviderValidationError({
                        operation: "ProviderService.sendTurn",
                        issue: "Steer cannot replace the running provider model.",
                      }),
                ),
            }),
          );
          const threadId = ThreadId.make("thread-1");
          const turnId = TurnId.make("running-for-validation");
          const createdAt = "2026-01-01T00:00:00.000Z";
          yield* harness.engine.dispatch({
            type: "thread.session.set",
            commandId: CommandId.make("validation-session"),
            threadId,
            session: {
              threadId,
              providerName: "codex",
              providerInstanceId: ProviderInstanceId.make("codex"),
              status: "running",
              runtimeMode: "approval-required",
              activeTurnId: turnId,
              lastError: null,
              updatedAt: createdAt,
            },
            createdAt,
          });
          yield* harness.engine.dispatch({
            type: "thread.prompt.enqueue",
            commandId: CommandId.make("validation-enqueue"),
            threadId,
            message: {
              messageId: MessageId.make("validation-message"),
              text: "steer",
              attachments: [],
            },
            runtimeMode: "approval-required",
            interactionMode: "default",
            createdAt,
          });
          const stream = yield* harness.engine.subscribeDomainEvents;
          const released = yield* stream.pipe(
            Stream.filter(
              (event) =>
                event.type === "thread.prompt-queue-changed" &&
                (event.commandId?.endsWith(":release") === true ||
                  event.commandId?.endsWith(":unknown") === true),
            ),
            Stream.take(1),
            Stream.runDrain,
            Effect.forkScoped,
          );
          yield* harness.engine.dispatch({
            type: "thread.prompt.steer",
            commandId: CommandId.make("validation-steer"),
            threadId,
            messageId: MessageId.make("validation-message"),
            expectedRevision: 1,
            expectedTurnId: turnId,
            createdAt,
          });
          yield* Fiber.join(released);
          const thread = (yield* Effect.promise(() => harness.readModel())).threads[0]!;
          expect(thread.promptQueue?.entries[0]?.state).toBe("pending");
          expect(thread.promptQueue?.pauseReason).toBe(null);
          expect(thread.promptQueue?.handoff).toBe(null);
          expect(thread.messages).toHaveLength(0);
          expect(harness.sendTurn).toHaveBeenCalledTimes(1);
          expect(
            (yield* makeCheckoutCapture(harness.sql).lookupAdmission(
              threadId,
              "request:validation-steer",
              "provider",
            ))?.completed,
          ).toBe(1);
        }),
      ),
  );

  effectIt.effect.each([
    "native",
    "ready",
    "error",
    "skipped",
    "failed",
    "cancelled",
    "interrupted",
    "aborted",
    "failed-skipped",
    "failed-checkpoint-error",
    "restore-error",
    "ordinary-failed",
  ] as const)("shared compaction advances only at its finalization boundary (%s)", (completion) =>
    Effect.scoped(
      Effect.gen(function* () {
        const outcome =
          completion === "cancelled" || completion === "interrupted"
            ? completion
            : completion.startsWith("failed") ||
                completion === "restore-error" ||
                completion === "ordinary-failed"
              ? "failed"
              : "completed";
        const knownFailure = outcome !== "completed" || completion === "aborted";
        const skipsCheckpoint = completion === "skipped" || completion === "failed-skipped";
        const failsCheckpoint = completion === "error" || completion === "failed-checkpoint-error";
        const compactAdmitted = yield* Deferred.make<void>();
        const finishProvider = yield* Deferred.make<void>();
        const capturing = yield* Deferred.make<void>();
        const finishCapture = yield* Deferred.make<void>();
        const successorAdmitted = yield* Deferred.make<void>();
        yield* Effect.addFinalizer(() =>
          Effect.all([
            Deferred.succeed(finishProvider, undefined),
            Deferred.succeed(finishCapture, undefined),
          ]).pipe(Effect.asVoid),
        );
        const harness = yield* Effect.promise(() =>
          createHarness({
            sendTurnEffect: (input, callbacks) =>
              Effect.gen(function* () {
                const result = {
                  threadId: input.threadId,
                  turnId: TurnId.make("after-compaction"),
                };
                yield* callbacks?.onAdmitted(result, "provider-ack") ?? Effect.void;
                yield* Deferred.succeed(successorAdmitted, undefined);
                return result;
              }),
          }),
        );
        const threadId = ThreadId.make("thread-1");
        const turnId = TurnId.make(
          completion === "native" ? "compaction:compact-prompt" : "compact-turn",
        );
        const createdAt = "2026-01-01T00:00:00.000Z";
        yield* harness.engine.dispatch({
          type: "thread.message.user.append",
          commandId: CommandId.make("compact-context"),
          threadId,
          message: {
            messageId: MessageId.make("existing-context"),
            text: "Existing conversation",
            attachments: [],
          },
          createdAt,
        });
        harness.compactThread.mockImplementation((_threadId, _model, _requestId, callbacks) =>
          Effect.gen(function* () {
            yield* callbacks?.onAdmitted({ threadId, turnId }, "provider-ack") ?? Effect.void;
            if (completion !== "native")
              yield* harness.emitRuntime({
                type: "turn.started",
                eventId: EventId.make("compact-started"),
                provider: ProviderDriverKind.make("codex"),
                threadId,
                turnId,
                createdAt,
                payload: {},
              });
            yield* Deferred.succeed(compactAdmitted, undefined);
            yield* Deferred.await(finishProvider);
            if (completion === "native") return { type: "native" as const };
            yield* harness.emitRuntime({
              eventId: EventId.make("compact-completed"),
              provider: ProviderDriverKind.make("codex"),
              threadId,
              turnId,
              createdAt,
              ...(completion === "aborted"
                ? { type: "turn.aborted" as const, payload: { reason: "cancelled" } }
                : { type: "turn.completed" as const, payload: { state: outcome } }),
            });
            return {
              type: "turn" as const,
              turnId,
              outcome: completion === "aborted" ? ("interrupted" as const) : outcome,
            };
          }),
        );
        if (completion === "ordinary-failed") {
          const send = harness.sendTurn.getMockImplementation()!;
          harness.sendTurn.mockImplementation((input, callbacks) =>
            harness.sendTurn.mock.calls.length === 1
              ? harness
                  .compactThread(input.threadId, undefined, undefined, callbacks)
                  .pipe(
                    Effect.andThen(Deferred.await(capturing)),
                    Effect.andThen(
                      Effect.die("Provider rejected after publishing its failed terminal"),
                    ),
                  )
              : send(input, callbacks),
          );
        }
        const checkpointLayer = CheckpointReactorLive.pipe(
          Layer.provide(
            Layer.mergeAll(
              Layer.succeed(OrchestrationEngineService, harness.engine),
              Layer.succeed(ProjectionSnapshotQuery, harness.snapshotQuery),
              Layer.succeed(ProviderService, harness.providerService),
              Layer.succeed(SqlClient.SqlClient, harness.sql),
              Layer.mock(CheckpointStore, {
                isGitRepository: () => Effect.succeed(!skipsCheckpoint),
                hasCheckpointRef: () => Effect.succeed(true),
                captureCheckpoint: () =>
                  Effect.gen(function* () {
                    yield* Deferred.succeed(capturing, undefined);
                    yield* Deferred.await(finishCapture);
                    if (failsCheckpoint)
                      return yield* new VcsProcessSpawnError({
                        operation: "captureCheckpoint",
                        command: "git",
                        cwd: "/tmp/provider-project",
                        cause: "test capture failure",
                      });
                    return { commitId: "captured-commit", treeId: "captured-tree" };
                  }),
                diffCheckpoints: () => Effect.succeed(""),
              }),
              Layer.mock(WorkspaceEntries, { refresh: () => Effect.void }),
              Layer.mock(PullRequestService, { refreshAfterTurn: () => Effect.void }),
              Layer.mock(VcsStatusBroadcaster, {
                refreshLocalStatus: harness.refreshStatus,
                refreshPullRequestStatus: () => Effect.succeed(null),
              }),
              RuntimeReceiptBusLive,
              NodeServices.layer,
            ),
          ),
        );
        yield* Effect.gen(function* () {
          const checkpoint = yield* CheckpointReactor;
          yield* checkpoint.start();
          const events = yield* harness.engine.subscribeDomainEvents;
          const finalized = yield* events.pipe(
            Stream.filter(
              (event) =>
                event.type === "thread.prompt-queue-changed" &&
                event.payload.finalizedTurnId === turnId,
            ),
            Stream.take(1),
            Stream.runDrain,
            Effect.forkScoped,
          );
          yield* harness.engine.dispatch({
            type: "thread.prompt.enqueue",
            commandId: CommandId.make("enqueue-compact"),
            threadId,
            message: {
              messageId: MessageId.make("compact-prompt"),
              text: completion === "ordinary-failed" ? "Ordinary failure" : "/compact",
              attachments: [],
            },
            runtimeMode: "approval-required",
            interactionMode: "default",
            createdAt,
          });
          yield* Deferred.await(compactAdmitted);
          yield* harness.engine.dispatch({
            type: "thread.prompt.enqueue",
            commandId: CommandId.make("enqueue-after-compact"),
            threadId,
            message: {
              messageId: MessageId.make("successor"),
              text: "Continue after capture",
              attachments: [],
            },
            runtimeMode: "approval-required",
            interactionMode: "default",
            createdAt,
          });
          if (completion === "restore-error") {
            const dispatch = harness.engine.dispatch;
            vi.spyOn(harness.engine, "dispatch").mockImplementation((command, options) =>
              command.type === "thread.session.set" && command.session.status === "ready"
                ? Effect.die("restoration failed after a confirmed terminal event")
                : dispatch(command, options),
            );
          }
          const restoredEvents = yield* harness.engine.subscribeDomainEvents;
          const restored = yield* restoredEvents.pipe(
            Stream.filter((event) =>
              completion === "ordinary-failed"
                ? event.type === "thread.activity-appended" &&
                  event.payload.activity.summary === "The provider turn failed"
                : completion === "restore-error"
                  ? event.type === "thread.activity-appended" &&
                    event.payload.activity.summary ===
                      "Could not restore the session after compaction"
                  : event.type === "thread.session-set" && event.payload.session.status === "ready",
            ),
            Stream.take(1),
            Stream.runDrain,
            Effect.forkScoped,
          );
          yield* Deferred.succeed(finishProvider, undefined);
          yield* Fiber.join(restored);
          if (completion !== "native" && !skipsCheckpoint) {
            yield* Deferred.await(capturing);
            yield* Effect.promise(harness.drain);
            expect(harness.sendTurn).toHaveBeenCalledTimes(
              completion === "ordinary-failed" ? 1 : 0,
            );
            const blocked = (yield* Effect.promise(harness.readModel)).threads[0]!;
            expect(blocked.promptQueue?.awaitingTurnId).toBe(turnId);
            expect(blocked.promptQueue?.entries.map((entry) => entry.messageId)).toEqual([
              "successor",
            ]);
            yield* Deferred.succeed(finishCapture, undefined);
          }
          yield* Fiber.join(finalized);
          yield* checkpoint.drain;
          yield* Effect.promise(harness.drain);
          if (failsCheckpoint) {
            const failed = (yield* Effect.promise(harness.readModel)).threads[0]!;
            expect(failed.promptQueue?.enabled).toBe(false);
            expect(failed.promptQueue?.pauseReason?.code).toBe("checkpoint-error");
            expect(harness.sendTurn).not.toHaveBeenCalled();
          } else if (knownFailure) {
            const failed = (yield* Effect.promise(harness.readModel)).threads[0]!;
            expect(failed.promptQueue?.enabled).toBe(false);
            expect(failed.promptQueue?.pauseReason?.code).not.toBe("delivery-unknown");
            expect(failed.promptQueue?.handoff).toBe(null);
            expect(failed.promptQueue?.entries.map((entry) => entry.messageId)).toEqual([
              "successor",
            ]);
            expect(harness.sendTurn).toHaveBeenCalledTimes(
              completion === "ordinary-failed" ? 1 : 0,
            );
            yield* harness.engine.dispatch({
              type: "thread.queue.resume",
              commandId: CommandId.make("resume-after-known-failure"),
              threadId,
              expectedRevision: failed.promptQueue!.revision,
              createdAt,
            });
            yield* Deferred.await(successorAdmitted);
          } else {
            yield* Deferred.await(successorAdmitted);
            expect(harness.sendTurn).toHaveBeenCalledTimes(1);
          }
        }).pipe(Effect.provide(checkpointLayer));
      }),
    ),
  );

  effectIt.effect.each(["prompt", "compaction"] as const)(
    "shared Stop fences %s after provider-service preparation",
    (kind) =>
      Effect.scoped(
        Effect.gen(function* () {
          const preparing = yield* Deferred.make<void>();
          const release = yield* Deferred.make<void>();
          yield* Effect.addFinalizer(() => Deferred.succeed(release, undefined));
          let nativeDispatches = 0;
          const harness = yield* Effect.promise(() =>
            createHarness({
              sendTurnEffect: (request, callbacks) =>
                Effect.gen(function* () {
                  yield* Deferred.succeed(preparing, undefined);
                  yield* Deferred.await(release);
                  yield* callbacks?.beforeDispatch ?? Effect.void;
                  nativeDispatches++;
                  return { threadId: request.threadId, turnId: TurnId.make("must-not-start") };
                }),
            }),
          );
          const threadId = ThreadId.make("thread-1");
          const createdAt = "2026-01-01T00:00:00.000Z";
          if (kind === "compaction") {
            yield* harness.engine.dispatch({
              type: "thread.message.user.append",
              commandId: CommandId.make("dispatch-context"),
              threadId,
              message: { messageId: MessageId.make("context"), text: "context", attachments: [] },
              createdAt,
            });
            harness.compactThread.mockImplementation((_threadId, _model, _requestId, callbacks) =>
              Effect.gen(function* () {
                yield* Deferred.succeed(preparing, undefined);
                yield* Deferred.await(release);
                yield* callbacks?.beforeDispatch ?? Effect.void;
                nativeDispatches++;
                return { type: "native" as const };
              }),
            );
          }
          const events = yield* harness.engine.subscribeDomainEvents;
          const rejected = yield* events.pipe(
            Stream.filter(
              (event) =>
                event.type === "thread.prompt-queue-changed" &&
                event.payload.handoff === null &&
                event.payload.entry?.state === "pending",
            ),
            Stream.take(1),
            Stream.runDrain,
            Effect.forkScoped,
          );
          yield* harness.engine.dispatch({
            type: "thread.prompt.enqueue",
            commandId: CommandId.make("dispatch-enqueue"),
            threadId,
            message: {
              messageId: MessageId.make("stopped-prompt"),
              text: kind === "compaction" ? "/compact" : "work",
              attachments: [],
            },
            runtimeMode: "approval-required",
            interactionMode: "default",
            createdAt,
          });
          yield* Deferred.await(preparing);
          yield* harness.engine.dispatch({
            type: "thread.queue.pause",
            commandId: CommandId.make("dispatch-stop"),
            threadId,
            createdAt,
          });
          yield* Deferred.succeed(release, undefined);
          yield* Fiber.join(rejected);
          const queue = (yield* Effect.promise(harness.readModel)).threads[0]!.promptQueue!;
          expect(nativeDispatches).toBe(0);
          expect(queue.entries.map((entry) => [entry.messageId, entry.state])).toEqual([
            ["stopped-prompt", "pending"],
          ]);
          expect(queue.enabled).toBe(false);
          expect(queue.pauseReason?.code).toBe("stopped");
          expect(queue.handoff).toBe(null);
        }),
      ),
  );

  effectIt.effect("shared Stop interrupts a handoff that admits after the pause", () =>
    Effect.gen(function* () {
      const now = "2026-01-01T00:00:00.000Z";
      const called = yield* Deferred.make<void>();
      const admit = yield* Deferred.make<void>();
      const lateInterrupted = yield* Deferred.make<void>();
      let interrupts = 0;
      const harness = yield* Effect.promise(() =>
        createHarness({
          interruptTurnEffect: () =>
            Effect.gen(function* () {
              if (++interrupts === 2) yield* Deferred.succeed(lateInterrupted, undefined);
            }),
          sendTurnEffect: (request, callbacks) =>
            Effect.gen(function* () {
              yield* Deferred.succeed(called, undefined);
              yield* Deferred.await(admit);
              const result = { threadId: request.threadId, turnId: TurnId.make("stop-race-turn") };
              if (callbacks) yield* callbacks.onAdmitted(result, "harness-dispatch");
              return result;
            }),
        }),
      );
      const threadId = ThreadId.make("thread-1");
      yield* harness.engine.dispatch({
        type: "thread.prompt.enqueue",
        commandId: CommandId.make("stop-race-enqueue"),
        threadId,
        message: { messageId: MessageId.make("stop-race"), text: "work", attachments: [] },
        runtimeMode: "approval-required",
        interactionMode: "default",
        createdAt: now,
      });
      yield* Deferred.await(called);
      // Runtime readiness can arrive before the in-flight queue handoff is
      // acknowledged. A null active turn must not make that delivery idle.
      yield* harness.engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.make("stop-race-ready-before-admission"),
        threadId,
        session: {
          threadId,
          status: "ready",
          providerName: "codex",
          runtimeMode: "approval-required",
          activeTurnId: null,
          lastError: null,
          updatedAt: now,
        },
        createdAt: now,
      });
      yield* harness.engine.dispatch({
        type: "thread.queue.pause",
        commandId: CommandId.make("stop-race-stop"),
        threadId,
        createdAt: now,
      });
      yield* Effect.promise(() => harness.drain());
      expect(harness.interruptTurn).toHaveBeenCalledTimes(1);
      yield* Deferred.succeed(admit, undefined);
      yield* Deferred.await(lateInterrupted);
      const thread = (yield* Effect.promise(() => harness.readModel())).threads[0]!;
      expect(thread.promptQueue?.enabled).toBe(false);
      expect(thread.promptQueue?.awaitingTurnId).toBe("stop-race-turn");
      expect(thread.messages.map((message) => message.id)).toEqual(["stop-race"]);
    }),
  );

  effectIt.effect("a frozen transferred queue does not block recovery of another thread", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const harness = yield* Effect.promise(() => createHarness({ deferReactorStart: true }));
        const createdAt = "2026-01-01T00:00:00.000Z";
        const held = ThreadId.make("thread-1"),
          other = ThreadId.make("thread-2");
        yield* harness.engine.dispatch({
          type: "thread.create",
          commandId: CommandId.make("other-create"),
          threadId: other,
          projectId: ProjectId.make("project-1"),
          title: "Other",
          modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5-codex" },
          runtimeMode: "approval-required",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          createdAt,
        });
        for (const threadId of [held, other]) {
          const messageId = MessageId.make(`queued-${threadId}`);
          yield* harness.engine.dispatch({
            type: "thread.prompt.enqueue",
            commandId: CommandId.make(`enqueue-${threadId}`),
            threadId,
            message: { messageId, text: "Queued work", attachments: [] },
            runtimeMode: "approval-required",
            interactionMode: "default",
            createdAt,
          });
          yield* harness.engine.dispatch({
            type: "thread.prompt.claim",
            commandId: CommandId.make(`claim-${threadId}`),
            threadId,
            messageId,
            expectedRevision: 1,
            expectedControlRevision: 0,
            createdAt,
          });
        }
        yield* Effect.promise(() => harness.freezeForMove(held));
        const stream = yield* harness.engine.subscribeDomainEvents;
        const recovered = yield* stream.pipe(
          Stream.filter(
            (event) =>
              event.type === "thread.prompt-queue-changed" &&
              event.aggregateId === other &&
              event.payload.control?.pauseReason?.code === "delivery-unknown",
          ),
          Stream.take(1),
          Stream.runDrain,
          Effect.forkScoped,
        );
        yield* Effect.promise(() => harness.startReactor());
        yield* Fiber.join(recovered);
        yield* Effect.promise(() => harness.drain());
        const snapshot = yield* Effect.promise(() => harness.readModel());
        expect(
          snapshot.threads.find((thread) => thread.id === held)?.promptQueue?.handoff,
        ).toBeTruthy();
        expect(
          snapshot.threads.find((thread) => thread.id === other)?.promptQueue?.entries[0]?.state,
        ).toBe("unknown");
        expect(harness.sendTurn).not.toHaveBeenCalled();

        const healthyQueue = snapshot.threads.find((thread) => thread.id === other)!.promptQueue!;
        yield* harness.engine.dispatch({
          type: "thread.queue.resolve",
          commandId: CommandId.make("dismiss-other"),
          threadId: other,
          expectedRevision: healthyQueue.revision,
          resolution: "dismiss",
          createdAt,
        });
        const livePrompt = MessageId.make("after-recovery");
        yield* harness.engine.dispatch({
          type: "thread.prompt.enqueue",
          commandId: CommandId.make("enqueue-after-recovery"),
          threadId: other,
          message: { messageId: livePrompt, text: "New work", attachments: [] },
          runtimeMode: "approval-required",
          interactionMode: "default",
          createdAt,
        });
        const admitted = yield* queueMilestone(harness, livePrompt, "admitted");
        const current = yield* Effect.promise(harness.readModel);
        yield* harness.engine.dispatch({
          type: "thread.queue.resume",
          commandId: CommandId.make("resume-other"),
          threadId: other,
          expectedRevision: current.threads.find((thread) => thread.id === other)!.promptQueue!
            .revision,
          createdAt,
        });
        yield* Fiber.join(admitted);
        expect(harness.sendTurn.mock.calls.map(([request]) => request.threadId)).toEqual([other]);
      }),
    ),
  );

  effectIt.effect("shared startup pauses persisted handoff without resending it", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const harness = yield* Effect.promise(() => createHarness({ deferReactorStart: true }));
        const threadId = ThreadId.make("thread-1");
        const createdAt = "2026-01-01T00:00:00.000Z";
        yield* harness.engine.dispatch({
          type: "thread.prompt.enqueue",
          commandId: CommandId.make("recovery-enqueue"),
          threadId,
          message: { messageId: MessageId.make("recovery"), text: "work", attachments: [] },
          runtimeMode: "approval-required",
          interactionMode: "default",
          createdAt,
        });
        yield* harness.engine.dispatch({
          type: "thread.prompt.claim",
          commandId: CommandId.make("recovery-claim"),
          threadId,
          messageId: MessageId.make("recovery"),
          expectedRevision: 1,
          expectedControlRevision: 0,
          createdAt,
        });
        const stream = yield* harness.engine.subscribeDomainEvents;
        const recovered = yield* stream.pipe(
          Stream.filter(
            (event) =>
              event.type === "thread.prompt-queue-changed" &&
              event.payload.control?.pauseReason?.code === "delivery-unknown",
          ),
          Stream.take(1),
          Stream.runDrain,
          Effect.forkScoped,
        );
        yield* Effect.promise(() => harness.startReactor());
        yield* Fiber.join(recovered);
        yield* Effect.promise(() => harness.drain());
        const thread = (yield* Effect.promise(() => harness.readModel())).threads[0]!;
        expect(thread.promptQueue?.entries[0]?.state).toBe("unknown");
        expect(thread.messages).toHaveLength(0);
        expect(harness.sendTurn).not.toHaveBeenCalled();
      }),
    ),
  );

  effectIt.effect(
    "shared sends await admission and full matching completion before the next prompt",
    () =>
      Effect.gen(function* () {
        const now = "2026-01-01T00:00:00.000Z";
        const firstCalled = yield* Deferred.make<void>();
        const admitFirst = yield* Deferred.make<void>();
        const firstAdmitted = yield* Deferred.make<void>();
        const secondAdmitted = yield* Deferred.make<void>();
        let calls = 0;
        const harness = yield* Effect.promise(() =>
          createHarness({
            sendTurnEffect: (request, callbacks) =>
              Effect.gen(function* () {
                calls++;
                const current = calls;
                if (current === 1) {
                  yield* Deferred.succeed(firstCalled, undefined);
                  yield* Deferred.await(admitFirst);
                }
                const result = {
                  threadId: request.threadId,
                  turnId: TurnId.make(`shared-turn-${current}`),
                };
                if (callbacks) yield* callbacks.onAdmitted(result, "provider-ack");
                yield* Deferred.succeed(current === 1 ? firstAdmitted : secondAdmitted, undefined);
                return result;
              }),
          }),
        );
        const threadId = ThreadId.make("thread-1");
        const enqueue = (id: string) =>
          harness.engine.dispatch({
            type: "thread.prompt.enqueue",
            commandId: CommandId.make(`shared:${id}`),
            threadId,
            message: { messageId: MessageId.make(id), text: id, attachments: [] },
            runtimeMode: "approval-required",
            interactionMode: "default",
            author: { userId: "alice", displayName: "Alice", imageUrl: null },
            createdAt: now,
          });
        yield* enqueue("first");
        yield* Deferred.await(firstCalled);
        yield* enqueue("second");
        let snapshot = yield* Effect.promise(() => harness.readModel());
        expect(snapshot.threads[0]!.messages).toHaveLength(0);
        expect(snapshot.threads[0]!.promptQueue?.entries).toHaveLength(2);
        yield* Deferred.succeed(admitFirst, undefined);
        yield* Deferred.await(firstAdmitted);
        yield* harness.engine.dispatch({
          type: "thread.session.set",
          commandId: CommandId.make("shared-ready"),
          threadId,
          session: {
            threadId,
            providerName: "codex",
            providerInstanceId: ProviderInstanceId.make("codex"),
            status: "ready",
            runtimeMode: "approval-required",
            activeTurnId: null,
            lastError: null,
            updatedAt: now,
          },
          createdAt: now,
        });
        yield* Effect.promise(() => harness.drain());
        expect(calls).toBe(1);
        yield* harness.engine.dispatch({
          type: "thread.queue.finalize",
          commandId: CommandId.make("shared-finalized"),
          threadId,
          turnId: TurnId.make("shared-turn-1"),
          outcome: "completed",
          checkpoint: "ready",
          createdAt: now,
        });
        yield* Deferred.await(secondAdmitted);
        snapshot = yield* Effect.promise(() => harness.readModel());
        expect(snapshot.threads[0]!.messages.map((message) => message.text)).toEqual([
          "first",
          "second",
        ]);
        expect(harness.sendTurn.mock.calls[0]?.[0]).toMatchObject({
          delivery: { mode: "next-turn" },
          input: "[Shared thread: Submitted by Alice (alice)]\nfirst",
        });
      }),
  );

  it("reacts to thread.turn.start by ensuring session and sending provider turn", async () => {
    const harness = await createHarness();
    const now = "2026-01-01T00:00:00.000Z";

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-turn-start-1"),
        threadId: ThreadId.make("thread-1"),
        message: {
          messageId: asMessageId("user-message-1"),
          role: "user",
          text: "hello reactor",
          attachments: [],
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: now,
      }),
    );

    await waitFor(() => harness.startSession.mock.calls.length === 1);
    await waitFor(() => harness.sendTurn.mock.calls.length === 1);
    expect(harness.startSession.mock.calls[0]?.[0]).toEqual(ThreadId.make("thread-1"));
    expect(harness.startSession.mock.calls[0]?.[1]).toMatchObject({
      cwd: "/tmp/provider-project",
      modelSelection: {
        instanceId: ProviderInstanceId.make("codex"),
        model: "gpt-5-codex",
      },
      runtimeMode: "approval-required",
    });

    const readModel = await harness.readModel();
    const thread = readModel.threads.find((entry) => entry.id === ThreadId.make("thread-1"));
    expect(thread?.session?.threadId).toBe("thread-1");
    expect(thread?.session?.status).toBe("starting");
    expect(thread?.session?.runtimeMode).toBe("approval-required");
  });

  effectIt.effect("projects inline context before sending the provider turn", () =>
    Effect.gen(function* () {
      const harness = yield* Effect.promise(() => createHarness());

      yield* harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-turn-start-with-context"),
        threadId: ThreadId.make("thread-1"),
        message: {
          messageId: asMessageId("user-message-with-context"),
          role: "user",
          text: "Inspect [build](t3-context://v1/terminal/terminal-1)",
          attachments: [],
          context: {
            version: 1,
            records: [
              {
                version: 1,
                kind: "terminal",
                contextId: ComposerContextId.make("terminal-1"),
                label: "build",
                terminalId: "terminal-1",
                terminalLabel: "Build",
                lineStart: 7,
                lineEnd: 7,
                text: "compiled successfully",
              },
            ],
          },
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: "2026-01-01T00:00:00.000Z",
      });

      yield* Effect.promise(() => waitFor(() => harness.sendTurn.mock.calls.length === 1));
      expect(harness.sendTurn.mock.calls[0]?.[0]).toMatchObject({
        input: expect.stringContaining("[Terminal: build; ref=terminal-1]"),
      });
      expect(harness.sendTurn.mock.calls[0]?.[0]).toMatchObject({
        input: expect.stringContaining('<context kind="terminal" id="terminal-1">'),
      });
    }),
  );

  effectIt.effect("retains a turn dispatched immediately after start until activation", () =>
    Effect.gen(function* () {
      const activation = yield* Deferred.make<void>();
      const started = yield* Deferred.make<ProviderSession>();
      const harness = yield* Effect.promise(() =>
        createHarness({
          serverActivation: Deferred.await(activation),
          startSessionEffect: (session) =>
            Deferred.succeed(started, session).pipe(Effect.as(session)),
        }),
      );

      yield* harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-turn-start-before-activation"),
        threadId: ThreadId.make("thread-1"),
        message: {
          messageId: MessageId.make("message-before-activation"),
          role: "user",
          text: "Start after activation",
          attachments: [],
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: "2026-01-01T00:00:00.000Z",
      });
      expect(yield* Deferred.isDone(started)).toBe(false);

      yield* Deferred.succeed(activation, undefined);
      const session = yield* Deferred.await(started);
      yield* Effect.promise(() => harness.drain());
      expect(session.threadId).toBe(ThreadId.make("thread-1"));
      expect(harness.sendTurn.mock.calls[0]?.[0]).toMatchObject({
        threadId: ThreadId.make("thread-1"),
        input: "Start after activation",
      });
    }),
  );

  effectIt.effect("starts a turn and generates its title without loading old message bodies", () =>
    Effect.gen(function* () {
      const started = yield* Deferred.make<void>();
      const titleGenerated = yield* Deferred.make<void>();
      const harness = yield* Effect.promise(() =>
        createHarness({
          unreadableHistory: true,
          startSessionEffect: (session) =>
            Deferred.succeed(started, undefined).pipe(Effect.as(session)),
        }),
      );
      harness.generateThreadTitle.mockReturnValue(
        Deferred.succeed(titleGenerated, undefined).pipe(Effect.as({ title: "Generated title" })),
      );
      yield* harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-turn-start-with-old-history"),
        threadId: ThreadId.make("thread-1"),
        message: {
          messageId: MessageId.make("message-turn-start-with-old-history"),
          role: "user",
          text: "Use the current message",
          attachments: [],
        },
        titleSeed: "Thread",
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: "2026-01-01T00:00:01.000Z",
      });
      yield* Deferred.await(started);
      yield* Deferred.await(titleGenerated);
      yield* Effect.promise(() => harness.drain());

      expect(harness.sendTurn).toHaveBeenCalledWith(
        expect.objectContaining({ input: "Use the current message" }),
      );
      expect(harness.generateThreadTitle).toHaveBeenCalledWith(
        expect.objectContaining({ message: "Use the current message" }),
      );
    }),
  );

  effectIt.effect("rejects /compact without conversation context", () =>
    Effect.gen(function* () {
      const harness = yield* Effect.promise(() => createHarness());
      yield* harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-empty-compact"),
        threadId: ThreadId.make("thread-1"),
        message: {
          messageId: asMessageId("user-message-empty-compact"),
          role: "user",
          text: "/compact",
          attachments: [],
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: "2026-01-01T00:00:00.000Z",
      });
      yield* Effect.promise(() => harness.drain());
      expect(harness.compactThread).not.toHaveBeenCalled();
    }),
  );

  effectIt.effect.each(["resume", "stop before resume", "stop after send"])(
    "queues messages until compaction restores the session (%s)",
    (scenario) =>
      Effect.gen(function* () {
        const stopBeforeResume = scenario === "stop before resume";
        const readyDispatchStarted = yield* Deferred.make<void>();
        const releaseReadyDispatch = yield* Deferred.make<void>();
        const firstSent = yield* Deferred.make<void>();
        const queuedSent = yield* Deferred.make<void>();
        const resumeStarted = yield* Deferred.make<void>();
        const releaseResume = yield* Deferred.make<void>();
        const resumeDispatched = yield* Deferred.make<void>();
        const queuedSendStarted = yield* Deferred.make<void>();
        const releaseQueuedSend = yield* Deferred.make<void>();
        let blockReadyDispatch = false;
        const harness = yield* Effect.promise(() =>
          createHarness({
            beforeTurnStartDispatch: () =>
              stopBeforeResume
                ? Deferred.succeed(resumeStarted, undefined).pipe(
                    Effect.andThen(Deferred.await(releaseResume)),
                  )
                : Effect.void,
            afterTurnStartDispatch: () => Deferred.succeed(resumeDispatched, undefined),
            beforeReadySessionDispatch: () =>
              blockReadyDispatch
                ? Deferred.succeed(readyDispatchStarted, undefined).pipe(
                    Effect.andThen(Deferred.await(releaseReadyDispatch)),
                  )
                : Effect.void,
          }),
        );
        const threadId = ThreadId.make("thread-1");
        let sentCount = 0;
        harness.sendTurn.mockImplementation(() =>
          Effect.succeed({ threadId, turnId: asTurnId("turn-1") }).pipe(
            Effect.tap(() => {
              sentCount++;
              return sentCount === 1
                ? Deferred.succeed(firstSent, undefined)
                : sentCount === 2 && scenario === "stop after send"
                  ? Deferred.succeed(queuedSendStarted, undefined).pipe(
                      Effect.andThen(Deferred.await(releaseQueuedSend)),
                    )
                  : sentCount === 3
                    ? Deferred.succeed(queuedSent, undefined)
                    : Effect.void;
            }),
          ),
        );
        const now = "2026-01-01T00:00:00.000Z";
        const dispatchTurn = (id: string, text: string, createdAt: string) =>
          harness.engine.dispatch({
            type: "thread.turn.start",
            commandId: CommandId.make(`cmd-${id}`),
            threadId,
            message: {
              messageId: asMessageId(`user-message-${id}`),
              role: "user",
              text,
              attachments: [],
            },
            interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
            runtimeMode: "approval-required",
            createdAt,
          });

        yield* dispatchTurn("before-blocked-compact", "hello", now);
        yield* Deferred.await(firstSent);
        yield* harness.engine.dispatch({
          type: "thread.session.set",
          commandId: CommandId.make("cmd-session-ready-before-blocked-compact"),
          threadId,
          session: {
            threadId,
            status: "ready",
            providerName: "codex",
            providerInstanceId: ProviderInstanceId.make("codex"),
            runtimeMode: "approval-required",
            activeTurnId: null,
            lastError: null,
            updatedAt: now,
          },
          createdAt: now,
        });

        blockReadyDispatch = true;
        yield* dispatchTurn("blocked-compact", "/compact", "2026-01-01T00:00:01.000Z");
        yield* Deferred.await(readyDispatchStarted);

        yield* harness.engine.dispatch({
          type: "thread.interaction-mode.set",
          commandId: CommandId.make("cmd-queued-mode-plan"),
          threadId,
          interactionMode: "plan",
          createdAt: now,
        });
        yield* dispatchTurn("during-compact-recovery", "first queued", "2026-01-01T00:00:02.000Z");
        yield* harness.engine.dispatch({
          type: "thread.interaction-mode.set",
          commandId: CommandId.make("cmd-queued-mode-default"),
          threadId,
          interactionMode: "default",
          createdAt: now,
        });
        yield* dispatchTurn(
          "during-compact-recovery-2",
          "second queued",
          "2026-01-01T00:00:03.000Z",
        );
        yield* Effect.promise(() => harness.drain());
        expect(harness.sendTurn).toHaveBeenCalledTimes(1);
        const beforeRestore = (yield* Effect.promise(() => harness.readModel())).threads.find(
          (entry) => entry.id === threadId,
        );
        expect(
          beforeRestore?.activities.filter(
            (activity) => activity.kind === "provider.turn.start.failed",
          ),
        ).toEqual([]);
        expect(yield* Effect.promise(() => harness.readPendingTurnStarts())).toEqual([
          { threadId: "thread-1" },
        ]);

        yield* Deferred.succeed(releaseReadyDispatch, undefined);
        if (scenario === "stop after send") {
          yield* Deferred.await(queuedSendStarted);
          yield* harness.engine.dispatch({
            type: "thread.session.stop",
            commandId: CommandId.make("cmd-stop-after-queued-send"),
            threadId,
            createdAt: "2026-01-01T00:00:04.000Z",
          });
          yield* Effect.promise(() => harness.drain());
          const stoppedThread = (yield* Effect.promise(() => harness.readModel())).threads.find(
            (entry) => entry.id === threadId,
          );
          expect(stoppedThread?.session?.status).toBe("stopped");
          expect(
            stoppedThread?.activities.filter(
              (activity) => activity.summary === "Queued message was not sent",
            ),
          ).toEqual([
            expect.objectContaining({
              payload: {
                requestId: "user-message-during-compact-recovery-2",
                detail: expect.any(String),
              },
            }),
          ]);
          expect(harness.sendTurn).toHaveBeenCalledTimes(2);
          yield* Deferred.succeed(releaseQueuedSend, undefined);
          return;
        }
        if (stopBeforeResume) {
          yield* Deferred.await(resumeStarted);
          yield* dispatchTurn("compact-during-resume", "/compact", "2026-01-01T00:00:04.000Z");
          yield* Effect.promise(() => harness.drain());
          expect(harness.compactThread).toHaveBeenCalledTimes(1);
          yield* harness.engine.dispatch({
            type: "thread.session.stop",
            commandId: CommandId.make("cmd-stop-before-queued-resume"),
            threadId,
            createdAt: "2026-01-01T00:00:04.000Z",
          });
          yield* Effect.promise(() => harness.drain());
          yield* Deferred.succeed(releaseResume, undefined);
          yield* Deferred.await(resumeDispatched);
          yield* Effect.promise(() => harness.drain());
          expect(harness.sendTurn).toHaveBeenCalledTimes(1);
          const stoppedThread = (yield* Effect.promise(() => harness.readModel())).threads.find(
            (entry) => entry.id === threadId,
          );
          expect(stoppedThread?.session?.status).toBe("stopped");
          expect(yield* Effect.promise(() => harness.readPendingTurnStarts())).toEqual([]);
          expect(
            stoppedThread?.activities.filter(
              (activity) => activity.summary === "Queued message was not sent",
            ),
          ).toHaveLength(2);
          return;
        }
        yield* Deferred.await(queuedSent);
        expect(harness.sendTurn.mock.calls.slice(1).map(([request]) => request)).toEqual([
          expect.objectContaining({ input: "first queued", interactionMode: "plan" }),
          expect.objectContaining({ input: "second queued", interactionMode: "default" }),
        ]);
        const afterRestore = (yield* Effect.promise(() => harness.readModel())).threads.find(
          (entry) => entry.id === threadId,
        );
        expect(
          afterRestore?.messages.filter((message) => message.text === "first queued"),
        ).toHaveLength(1);
        expect(
          afterRestore?.messages.filter((message) => message.text === "second queued"),
        ).toHaveLength(1);
      }),
  );

  effectIt.effect("does not overwrite concurrent session state after compaction failure", () =>
    Effect.gen(function* () {
      const releaseCompaction = yield* Deferred.make<void>();
      const releaseRunningCompaction = yield* Deferred.make<void>();
      const releaseFailedStop = yield* Deferred.make<void>();
      let compactionCount = 0;
      const harness = yield* Effect.promise(() =>
        createHarness({
          compactThreadEffect: () =>
            Deferred.await(
              compactionCount++ === 0 ? releaseCompaction : releaseRunningCompaction,
            ).pipe(Effect.andThen(Effect.die("Compaction stopped"))),
          stopSessionEffect: () =>
            Deferred.await(releaseFailedStop).pipe(
              Effect.andThen(
                Effect.fail(
                  new ProviderAdapterRequestError({
                    provider: "codex",
                    method: "session.stop",
                    detail: "provider stop failed",
                  }),
                ),
              ),
            ),
        }),
      );
      const threadId = ThreadId.make("thread-1");
      const now = "2026-01-01T00:00:00.000Z";
      const dispatchCompact = (suffix: string, createdAt: string) =>
        harness.engine.dispatch({
          type: "thread.turn.start",
          commandId: CommandId.make(`cmd-compact-${suffix}`),
          threadId,
          message: {
            messageId: asMessageId(`user-message-compact-${suffix}`),
            role: "user",
            text: "/compact",
            attachments: [],
          },
          interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
          runtimeMode: "approval-required",
          createdAt,
        });

      yield* harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-message-before-compact"),
        threadId,
        message: {
          messageId: asMessageId("user-message-before-compact"),
          role: "user",
          text: "hello",
          attachments: [],
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: now,
      });
      yield* Effect.promise(() => waitFor(() => harness.sendTurn.mock.calls.length === 1));
      yield* harness.engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.make("cmd-session-ready-before-compact"),
        threadId,
        session: {
          threadId,
          status: "ready",
          providerName: "codex",
          providerInstanceId: ProviderInstanceId.make("codex"),
          runtimeMode: "approval-required",
          activeTurnId: null,
          lastError: null,
          updatedAt: now,
        },
        createdAt: now,
      });
      yield* dispatchCompact("before-stop", now);
      yield* Effect.promise(() => waitFor(() => harness.compactThread.mock.calls.length === 1));
      const compactingThread = (yield* Effect.promise(() => harness.readModel())).threads.find(
        (entry) => entry.id === threadId,
      );
      expect(compactingThread?.session?.status).toBe("starting");
      yield* harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-queued-before-stop"),
        threadId,
        message: {
          messageId: asMessageId("user-message-queued-before-stop"),
          role: "user",
          text: "do not restart after stopping",
          attachments: [],
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: now,
      });
      yield* Effect.promise(() => harness.drain());
      yield* harness.engine.dispatch({
        type: "thread.session.stop",
        commandId: CommandId.make("cmd-stop-during-compact"),
        threadId,
        createdAt: "2026-01-01T00:00:01.000Z",
      });
      yield* Effect.promise(() => waitFor(() => harness.stopSession.mock.calls.length === 1));
      yield* Deferred.succeed(releaseCompaction, undefined);
      yield* Effect.promise(() =>
        waitFor(async () => {
          const compactingThread = (await harness.readModel()).threads.find(
            (entry) => entry.id === threadId,
          );
          return (
            compactingThread?.activities.some(
              (activity) => activity.summary === "Context compaction failed",
            ) === true
          );
        }),
      );
      const stoppingThread = (yield* Effect.promise(() => harness.readModel())).threads.find(
        (entry) => entry.id === threadId,
      );
      expect(stoppingThread?.session?.status).toBe("starting");
      yield* Deferred.succeed(releaseFailedStop, undefined);
      yield* Effect.promise(() => harness.drain());

      const recoveredThread = (yield* Effect.promise(() => harness.readModel())).threads.find(
        (entry) => entry.id === threadId,
      );
      expect(recoveredThread?.session?.status).toBe("ready");
      expect(harness.sendTurn).toHaveBeenCalledTimes(1);
      expect(
        recoveredThread?.activities.find(
          (activity) => activity.summary === "Queued message was not sent",
        ),
      ).toMatchObject({
        payload: { requestId: "user-message-queued-before-stop" },
      });
      expect(
        recoveredThread?.activities.find(
          (activity) => activity.kind === "provider.session.stop.failed",
        ),
      ).toMatchObject({
        summary: "Provider session stop failed",
        payload: { detail: "provider stop failed" },
      });

      yield* dispatchCompact("before-running", "2026-01-01T00:00:02.000Z");
      yield* Effect.promise(() => waitFor(() => harness.compactThread.mock.calls.length === 2));
      yield* harness.engine.dispatch({
        type: "thread.session.stop",
        commandId: CommandId.make("cmd-failed-stop-before-compaction-settles"),
        threadId,
        createdAt: "2026-01-01T00:00:02.500Z",
      });
      yield* Effect.promise(() =>
        waitFor(async () => {
          const thread = (await harness.readModel()).threads.find((entry) => entry.id === threadId);
          return (
            thread?.activities.filter(
              (activity) => activity.kind === "provider.session.stop.failed",
            ).length === 2
          );
        }),
      );
      const restartedThread = (yield* Effect.promise(() => harness.readModel())).threads.find(
        (entry) => entry.id === threadId,
      );
      expect(restartedThread?.session?.status).toBe("starting");
      const restartedSession = restartedThread?.session;
      if (!restartedSession) return yield* Effect.die("Compaction session missing");
      yield* harness.engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.make("cmd-running-during-compact"),
        threadId,
        session: {
          ...restartedSession,
          status: "running",
          activeTurnId: asTurnId("compaction-turn"),
          updatedAt: "2026-01-01T00:00:03.000Z",
        },
        createdAt: "2026-01-01T00:00:03.000Z",
      });
      yield* Deferred.succeed(releaseRunningCompaction, undefined);
      yield* Effect.promise(() => harness.drain());
      const runningThread = (yield* Effect.promise(() => harness.readModel())).threads.find(
        (entry) => entry.id === threadId,
      );
      expect(runningThread?.session?.status).toBe("running");
    }),
  );
  effectIt.effect("projects starting before a slow provider session finishes", () =>
    Effect.gen(function* () {
      const releaseStart = yield* Deferred.make<void>();
      const harness = yield* Effect.promise(() =>
        createHarness({
          startSessionEffect: (session) => Deferred.await(releaseStart).pipe(Effect.as(session)),
        }),
      );
      const now = "2026-01-01T00:00:00.000Z";

      yield* harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-turn-start-slow-provider"),
        threadId: ThreadId.make("thread-1"),
        message: {
          messageId: asMessageId("user-message-slow-provider"),
          role: "user",
          text: "start slowly",
          attachments: [],
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: now,
      });

      yield* Effect.promise(() => waitFor(() => harness.startSession.mock.calls.length === 1));
      const duringStartup = yield* Effect.promise(() => harness.readModel());
      expect(
        duringStartup.threads.find((entry) => entry.id === ThreadId.make("thread-1"))?.session
          ?.status,
      ).toBe("starting");
      expect(harness.sendTurn).not.toHaveBeenCalled();

      yield* Deferred.succeed(releaseStart, undefined);
      yield* Effect.promise(() => waitFor(() => harness.sendTurn.mock.calls.length === 1));
    }),
  );

  effectIt.effect("shows the missing workspace message without a provider stack trace", () =>
    Effect.gen(function* () {
      const attempted = yield* Deferred.make<void>();
      const missingCwd = "/missing/project/worktree";
      const missingWorkspace = new ProviderWorkspaceMissingError({
        threadId: ThreadId.make("thread-1"),
        cwd: missingCwd,
      });
      const harness = yield* Effect.promise(() =>
        createHarness({
          startSessionEffect: () =>
            Deferred.succeed(attempted, undefined).pipe(
              Effect.andThen(Effect.fail(missingWorkspace)),
            ),
        }),
      );

      yield* harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-turn-start-missing-workspace"),
        threadId: ThreadId.make("thread-1"),
        message: {
          messageId: asMessageId("user-message-missing-workspace"),
          role: "user",
          text: "continue",
          attachments: [],
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: "2026-01-01T00:00:00.000Z",
      });
      yield* Deferred.await(attempted);
      yield* Effect.promise(() => harness.drain());

      const thread = (yield* Effect.promise(() => harness.readModel())).threads.find(
        (entry) => entry.id === ThreadId.make("thread-1"),
      );
      expect(thread?.session).toMatchObject({
        status: "error",
        activeTurnId: null,
        lastError: missingWorkspace.message,
      });
      const failure = thread?.activities.find(
        (activity) => activity.kind === "provider.turn.start.failed",
      );
      expect(failure?.payload).toMatchObject({ detail: missingWorkspace.message });
      expect(harness.runtimeSessions).toEqual([]);
      expect(harness.sendTurn).not.toHaveBeenCalled();
      expect(yield* Effect.promise(() => harness.readPendingTurnStarts())).toEqual([]);
    }),
  );

  effectIt.effect("settles a failed provider startup and allows a clean retry", () =>
    Effect.gen(function* () {
      let failStartup = true;
      const harness = yield* Effect.promise(() =>
        createHarness({
          startSessionEffect: (session) =>
            failStartup
              ? Effect.fail(
                  new ProviderAdapterRequestError({
                    provider: "codex",
                    method: "thread.start",
                    detail: "deterministic startup failure",
                  }),
                )
              : Effect.succeed(session),
        }),
      );
      const now = "2026-01-01T00:00:00.000Z";

      yield* harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-turn-start-provider-failure"),
        threadId: ThreadId.make("thread-1"),
        message: {
          messageId: asMessageId("user-message-provider-failure"),
          role: "user",
          text: "fail once",
          attachments: [],
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: now,
      });

      yield* Effect.promise(() =>
        waitFor(async () => {
          const readModel = await harness.readModel();
          return (
            readModel.threads.find((entry) => entry.id === ThreadId.make("thread-1"))?.session
              ?.status === "error"
          );
        }),
      );
      let readModel = yield* Effect.promise(() => harness.readModel());
      let thread = readModel.threads.find((entry) => entry.id === ThreadId.make("thread-1"));
      expect(thread?.session?.lastError).toContain("deterministic startup failure");
      expect(harness.sendTurn).not.toHaveBeenCalled();

      failStartup = false;
      yield* harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-turn-start-provider-retry"),
        threadId: ThreadId.make("thread-1"),
        message: {
          messageId: asMessageId("user-message-provider-retry"),
          role: "user",
          text: "retry",
          attachments: [],
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: "2026-01-01T00:00:01.000Z",
      });

      yield* Effect.promise(() => waitFor(() => harness.sendTurn.mock.calls.length === 1));
      readModel = yield* Effect.promise(() => harness.readModel());
      thread = readModel.threads.find((entry) => entry.id === ThreadId.make("thread-1"));
      expect(thread?.session?.status).toBe("starting");
      expect(thread?.session?.lastError).toBeNull();
    }),
  );

  effectIt.effect.each(["before completion", "after completion", "before startup"] as const)(
    "refines a vague title once when initial generation finishes %s",
    (timing) =>
      Effect.gen(function* () {
        const harness = yield* Effect.promise(() =>
          createHarness({ deferReactorStart: timing === "before startup" }),
        );
        const threadId = ThreadId.make("thread-1");
        const turnId = TurnId.make("title-first-turn");
        const createdAt = "2026-01-01T00:00:01.000Z";
        harness.generateThreadTitle.mockReturnValue(
          Effect.succeed({ title: "Fix QR pairing expiry" }),
        );
        yield* harness.engine.dispatch({
          type: "thread.turn.start",
          commandId: CommandId.make("title-turn"),
          threadId,
          message: {
            messageId: MessageId.make("title-user"),
            role: "user",
            text: "Fix this",
            attachments: [],
          },
          interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
          runtimeMode: "approval-required",
          createdAt,
        });
        yield* Effect.promise(() => harness.drain());
        const generate = harness.engine.dispatch({
          type: "thread.title.generate.complete",
          commandId: CommandId.make("initial-title"),
          threadId,
          expectedTitle: "Thread",
          expectedVersion: null,
          title: "Investigate issue",
          needsRefinement: true,
        });
        if (timing !== "after completion") yield* generate;
        yield* harness.engine.dispatch({
          type: "thread.session.set",
          commandId: CommandId.make("title-running"),
          threadId,
          createdAt,
          session: {
            threadId,
            status: "running",
            providerName: "codex",
            runtimeMode: "approval-required",
            activeTurnId: turnId,
            lastError: null,
            updatedAt: createdAt,
          },
        });
        yield* harness.engine.dispatch({
          type: "thread.message.assistant.delta",
          commandId: CommandId.make("title-answer"),
          threadId,
          messageId: MessageId.make("title-assistant"),
          turnId,
          delta: "The QR pairing token expires before the phone redeems it.",
          createdAt,
        });
        const ready = (commandId: string) =>
          harness.engine.dispatch({
            type: "thread.session.set",
            commandId: CommandId.make(commandId),
            threadId,
            createdAt,
            session: {
              threadId,
              status: "ready",
              providerName: "codex",
              runtimeMode: "approval-required",
              activeTurnId: null,
              lastError: null,
              updatedAt: createdAt,
            },
          });
        yield* ready("title-ready");
        if (timing === "after completion") yield* generate;
        if (timing === "before startup") {
          yield* Effect.promise(harness.startReactor);
        }
        yield* Effect.promise(() => harness.drain());
        if (timing === "before startup") {
          expect(harness.generateThreadTitle).toHaveBeenCalledTimes(1);
        }
        yield* ready("title-ready-again");
        yield* Effect.promise(() => harness.drain());
        expect(harness.generateThreadTitle).toHaveBeenCalledTimes(1);
        expect(harness.generateThreadTitle.mock.calls[0]?.[0].message).toContain(
          "QR pairing token",
        );
        const thread = (yield* Effect.promise(() => harness.readModel())).threads[0];
        expect(thread?.title).toBe("Fix QR pairing expiry");
        expect(thread?.titleState?.needsRefinement).toBe(false);
      }),
  );

  effectIt.effect("does not replace a manual title matching the first message seed", () =>
    Effect.gen(function* () {
      const harness = yield* Effect.promise(() => createHarness());
      const threadId = ThreadId.make("thread-1");
      yield* harness.engine.dispatch({
        type: "thread.meta.update",
        commandId: CommandId.make("manual-title"),
        threadId,
        title: "Thread",
      });
      yield* harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("manual-title-turn"),
        threadId,
        titleSeed: "Thread",
        message: {
          messageId: MessageId.make("manual-title-user"),
          role: "user",
          text: "Fix this",
          attachments: [],
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: "2026-01-01T00:00:01.000Z",
      });
      yield* Effect.promise(() => harness.drain());
      expect(harness.generateThreadTitle).not.toHaveBeenCalled();
    }),
  );

  it("retries thread title generation after a transient failure", async () => {
    const now = "2026-01-01T00:00:00.000Z";
    const seededTitle = "Please investigate reconnect failures after restar...";
    const harness = await createHarness({ initialTitle: seededTitle });
    let attempts = 0;
    harness.generateThreadTitle.mockReturnValue(
      Effect.suspend(() => {
        attempts += 1;
        return attempts === 1
          ? Effect.fail(
              new TextGenerationError({
                operation: "generateThreadTitle",
                detail: "Claude CLI request timed out.",
              }),
            )
          : Effect.succeed({ title: "Generated title" });
      }),
    );

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-turn-start-title"),
        threadId: ThreadId.make("thread-1"),
        message: {
          messageId: asMessageId("user-message-title"),
          role: "user",
          text: "Please investigate reconnect failures after restarting the session.",
          attachments: [],
        },
        titleSeed: seededTitle,
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: now,
      }),
    );

    await waitFor(() => harness.generateThreadTitle.mock.calls.length === 1);
    expect(harness.generateThreadTitle.mock.calls[0]?.[0]).toMatchObject({
      message: "Please investigate reconnect failures after restarting the session.",
    });

    await waitFor(async () => {
      const readModel = await harness.readModel();
      return (
        readModel.threads.find((entry) => entry.id === ThreadId.make("thread-1"))?.title ===
        "Generated title"
      );
    });
    const readModel = await harness.readModel();
    const thread = readModel.threads.find((entry) => entry.id === ThreadId.make("thread-1"));
    expect(thread?.title).toBe("Generated title");
    expect(attempts).toBe(2);
  });

  it("regenerates a thread title from the current conversation", async () => {
    const harness = await createHarness();
    const now = "2026-01-01T00:00:00.000Z";
    harness.generateThreadTitle.mockReturnValue(
      Effect.succeed({ title: "Resolve stale reconnect state" }),
    );

    await harness.runEffect(
      harness.engine.dispatch({
        type: "thread.meta.update",
        commandId: CommandId.make("cmd-thread-title-existing"),
        threadId: ThreadId.make("thread-1"),
        title: "Investigate reconnect regressions",
      }),
    );
    await harness.runEffect(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-turn-start-before-title-regeneration"),
        threadId: ThreadId.make("thread-1"),
        message: {
          messageId: asMessageId("user-message-before-title-regeneration"),
          role: "user",
          text: "Please investigate reconnect regressions after restarting the session.",
          attachments: [],
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: now,
      }),
    );
    await harness.runEffect(
      harness.engine.dispatch({
        type: "thread.message.assistant.delta",
        commandId: CommandId.make("cmd-assistant-before-title-regeneration"),
        threadId: ThreadId.make("thread-1"),
        messageId: asMessageId("assistant-message-before-title-regeneration"),
        delta: "The remaining issue is stale reconnect state.",
        createdAt: "2026-01-01T00:00:01.000Z",
      }),
    );
    await harness.runEffect(
      harness.engine.dispatch({
        type: "thread.message.assistant.complete",
        commandId: CommandId.make("cmd-assistant-complete-before-title-regeneration"),
        threadId: ThreadId.make("thread-1"),
        messageId: asMessageId("assistant-message-before-title-regeneration"),
        createdAt: "2026-01-01T00:00:02.000Z",
      }),
    );
    await harness.runEffect(
      harness.engine.dispatch({
        type: "thread.meta.update",
        commandId: CommandId.make("cmd-thread-title-regenerate"),
        threadId: ThreadId.make("thread-1"),
        regenerateTitle: true,
      }),
    );

    await harness.drain();

    expect(harness.generateThreadTitle).toHaveBeenCalledTimes(1);
    expect(harness.generateThreadTitle.mock.calls[0]?.[0]).toMatchObject({
      cwd: "/tmp/provider-project",
      previousTitle: "Investigate reconnect regressions",
      message: [
        "USER:",
        "Please investigate reconnect regressions after restarting the session.",
        "",
        "ASSISTANT:",
        "The remaining issue is stale reconnect state.",
      ].join("\n"),
    });
    const readModel = await harness.readModel();
    const thread = readModel.threads.find((entry) => entry.id === ThreadId.make("thread-1"));
    expect(thread?.title).toBe("Resolve stale reconnect state");
    expect(thread?.titleRegeneration).toBeNull();
  });

  it("pins the first user message when regeneration context is truncated", async () => {
    const harness = await createHarness();
    const now = "2026-01-01T00:00:00.000Z";
    const quoteText = "界".repeat(1_000);
    const citation = serializeAssistantCitation({
      ...assistantCitation,
      text: quoteText,
      end: quoteText.length,
    });
    const firstUserMessage = `Review subagent monitoring risks. ${citation} ${"Opening context. ".repeat(200)}`;
    const recentUserMessage = `LATEST FINDING: ${"implementation detail ".repeat(320)}`;
    harness.generateThreadTitle.mockReturnValue(
      Effect.succeed({ title: "Review subagent monitoring risks" }),
    );

    await harness.runEffect(
      harness.engine.dispatch({
        type: "thread.meta.update",
        commandId: CommandId.make("cmd-thread-title-existing-long"),
        threadId: ThreadId.make("thread-1"),
        title: "Generic PR review",
      }),
    );
    await harness.runEffect(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-turn-start-before-long-title-regeneration"),
        threadId: ThreadId.make("thread-1"),
        message: {
          messageId: asMessageId("user-message-before-long-title-regeneration"),
          role: "user",
          text: firstUserMessage,
          attachments: [
            {
              type: "image",
              id: "opening-context-image",
              name: "image.png",
              mimeType: "image/png",
              sizeBytes: 5,
            },
          ],
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: now,
      }),
    );
    await harness.runEffect(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-middle-turn-before-long-title-regeneration"),
        threadId: ThreadId.make("thread-1"),
        message: {
          messageId: asMessageId("middle-message-before-long-title-regeneration"),
          role: "user",
          text: "Temporary handoff details.",
          attachments: [
            {
              type: "image",
              id: "middle-context-image",
              name: "image.png",
              mimeType: "image/png",
              sizeBytes: 5,
            },
          ],
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: "2026-01-01T00:00:01.000Z",
      }),
    );
    await harness.runEffect(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-recent-turn-before-long-title-regeneration"),
        threadId: ThreadId.make("thread-1"),
        message: {
          messageId: asMessageId("recent-message-before-long-title-regeneration"),
          role: "user",
          text: recentUserMessage,
          attachments: [
            {
              type: "image",
              id: "recent-context-image",
              name: "image.png",
              mimeType: "image/png",
              sizeBytes: 5,
            },
          ],
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: "2026-01-01T00:00:02.000Z",
      }),
    );
    await harness.runEffect(
      harness.engine.dispatch({
        type: "thread.meta.update",
        commandId: CommandId.make("cmd-thread-title-regenerate-long"),
        threadId: ThreadId.make("thread-1"),
        regenerateTitle: true,
      }),
    );

    await harness.drain();

    expect(harness.generateThreadTitle).toHaveBeenCalledTimes(1);
    const input = harness.generateThreadTitle.mock.calls[0]?.[0];
    if (!input) {
      throw new Error("Expected a title generation input");
    }
    const message = input.message;
    expect(message).toContain(
      `USER:\nReview subagent monitoring risks. ${quoteText.slice(0, 100)}`,
    );
    expect(message).not.toContain("t3-citation://");
    expect(message).toContain("[Content truncated]");
    expect(message).toContain("[Earlier content truncated]");
    expect(message).toContain("image.png");
    expect(message.length).toBeLessThanOrEqual(8_000);
    expect(input.attachments?.map((attachment) => attachment.id)).toEqual([
      "opening-context-image",
      "middle-context-image",
      "recent-context-image",
    ]);
    const readModel = await harness.readModel();
    expect(
      readModel.threads
        .find((entry) => entry.id === ThreadId.make("thread-1"))
        ?.messages.find(
          (entry) => entry.id === asMessageId("user-message-before-long-title-regeneration"),
        )?.text,
    ).toBe(firstUserMessage);
  });

  it("clears title regeneration state left pending across reactor startup", async () => {
    const harness = await createHarness({
      titleRegenerationBeforeStart: "one",
    });

    expect(harness.generateThreadTitle).not.toHaveBeenCalled();
    expect(harness.titleRegenerationCompletionDispatchAttempts).toBe(1);
    const readModel = await harness.readModel();
    const thread = readModel.threads.find((entry) => entry.id === ThreadId.make("thread-1"));
    expect(thread?.title).toBe("Thread");
    expect(thread?.titleRegeneration).toBeNull();
  });

  it("continues clearing startup title regeneration state after one completion fails", async () => {
    const harness = await createHarness({
      titleRegenerationBeforeStart: "two",
      titleRegenerationCompletionDispatchFailures: 1,
    });

    expect(harness.generateThreadTitle).not.toHaveBeenCalled();
    expect(harness.titleRegenerationCompletionDispatchAttempts).toBe(2);
    const readModel = await harness.readModel();
    expect(
      readModel.threads.find((entry) => entry.id === ThreadId.make("thread-1"))?.titleRegeneration,
    ).not.toBeNull();
    expect(
      readModel.threads.find((entry) => entry.id === ThreadId.make("thread-2"))?.titleRegeneration,
    ).toBeNull();
  });

  it("keeps the current title when regeneration returns the fallback", async () => {
    const harness = await createHarness();
    const now = "2026-01-01T00:00:00.000Z";
    harness.generateThreadTitle.mockReturnValue(Effect.succeed({ title: "New thread" }));

    await harness.runEffect(
      harness.engine.dispatch({
        type: "thread.meta.update",
        commandId: CommandId.make("cmd-thread-title-before-fallback-regeneration"),
        threadId: ThreadId.make("thread-1"),
        title: "Keep meaningful title",
      }),
    );
    await harness.runEffect(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-turn-start-before-fallback-regeneration"),
        threadId: ThreadId.make("thread-1"),
        message: {
          messageId: asMessageId("user-message-before-fallback-regeneration"),
          role: "user",
          text: "Investigate the reconnect state.",
          attachments: [],
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: now,
      }),
    );
    await harness.runEffect(
      harness.engine.dispatch({
        type: "thread.meta.update",
        commandId: CommandId.make("cmd-thread-title-fallback-regeneration"),
        threadId: ThreadId.make("thread-1"),
        regenerateTitle: true,
      }),
    );

    await harness.drain();

    const readModel = await harness.readModel();
    const thread = readModel.threads.find((entry) => entry.id === ThreadId.make("thread-1"));
    expect(thread?.title).toBe("Keep meaningful title");
    expect(thread?.titleRegeneration).toBeNull();
  });

  it("clears title regeneration state when generation fails", async () => {
    const harness = await createHarness();
    const now = "2026-01-01T00:00:00.000Z";

    await harness.runEffect(
      harness.engine.dispatch({
        type: "thread.meta.update",
        commandId: CommandId.make("cmd-thread-title-before-failed-regeneration"),
        threadId: ThreadId.make("thread-1"),
        title: "Keep title after failure",
      }),
    );
    await harness.runEffect(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-turn-start-before-failed-regeneration"),
        threadId: ThreadId.make("thread-1"),
        message: {
          messageId: asMessageId("user-message-before-failed-regeneration"),
          role: "user",
          text: "Investigate the reconnect state.",
          attachments: [],
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: now,
      }),
    );
    await harness.runEffect(
      harness.engine.dispatch({
        type: "thread.meta.update",
        commandId: CommandId.make("cmd-thread-title-failed-regeneration"),
        threadId: ThreadId.make("thread-1"),
        regenerateTitle: true,
      }),
    );

    await harness.drain();

    const readModel = await harness.readModel();
    const thread = readModel.threads.find((entry) => entry.id === ThreadId.make("thread-1"));
    expect(thread?.title).toBe("Keep title after failure");
    expect(thread?.titleRegeneration).toBeNull();
  });

  it("retries a failed completion and continues regenerating", async () => {
    const harness = await createHarness({
      titleRegenerationCompletionDispatchFailures: 1,
    });
    const now = "2026-01-01T00:00:00.000Z";
    harness.generateThreadTitle
      .mockReturnValueOnce(Effect.succeed({ title: "Title lost to completion failure" }))
      .mockReturnValueOnce(Effect.succeed({ title: "Recovered regeneration worker" }));

    await harness.runEffect(
      harness.engine.dispatch({
        type: "thread.meta.update",
        commandId: CommandId.make("cmd-thread-title-before-completion-failure"),
        threadId: ThreadId.make("thread-1"),
        title: "Existing title",
      }),
    );
    await harness.runEffect(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-turn-start-before-completion-failure"),
        threadId: ThreadId.make("thread-1"),
        message: {
          messageId: asMessageId("user-message-before-completion-failure"),
          role: "user",
          text: "Investigate the reconnect state.",
          attachments: [],
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: now,
      }),
    );
    await harness.runEffect(
      harness.engine.dispatch({
        type: "thread.meta.update",
        commandId: CommandId.make("cmd-thread-title-regeneration-completion-failure"),
        threadId: ThreadId.make("thread-1"),
        regenerateTitle: true,
      }),
    );
    await harness.drain();

    let readModel = await harness.readModel();
    let thread = readModel.threads.find((entry) => entry.id === ThreadId.make("thread-1"));
    expect(thread?.title).toBe("Title lost to completion failure");
    expect(thread?.titleRegeneration).toBeNull();

    await harness.runEffect(
      harness.engine.dispatch({
        type: "thread.meta.update",
        commandId: CommandId.make("cmd-thread-title-regeneration-after-completion-failure"),
        threadId: ThreadId.make("thread-1"),
        regenerateTitle: true,
      }),
    );
    await harness.drain();

    expect(harness.generateThreadTitle).toHaveBeenCalledTimes(2);
    expect(harness.titleRegenerationCompletionDispatchAttempts).toBe(3);
    readModel = await harness.readModel();
    thread = readModel.threads.find((entry) => entry.id === ThreadId.make("thread-1"));
    expect(thread?.title).toBe("Recovered regeneration worker");
    expect(thread?.titleRegeneration).toBeNull();
  });

  it("pins the first user context and attachment before the retained tail", async () => {
    const harness = await createHarness();
    const now = "2026-01-01T00:00:00.000Z";
    const firstUserContext = "USER:\nOld visual issue\n[Attachments: old-issue.png]";

    await harness.runEffect(
      harness.engine.dispatch({
        type: "thread.meta.update",
        commandId: CommandId.make("cmd-thread-title-before-truncated-regeneration"),
        threadId: ThreadId.make("thread-1"),
        title: "Existing title",
      }),
    );
    await harness.runEffect(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-turn-start-before-truncated-regeneration"),
        threadId: ThreadId.make("thread-1"),
        message: {
          messageId: asMessageId("user-message-before-truncated-regeneration"),
          role: "user",
          text: "Old visual issue",
          attachments: [
            {
              type: "image",
              id: "old-title-context-image",
              name: "old-issue.png",
              mimeType: "image/png",
              sizeBytes: 5,
            },
          ],
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: now,
      }),
    );
    await harness.runEffect(
      harness.engine.dispatch({
        type: "thread.message.assistant.delta",
        commandId: CommandId.make("cmd-assistant-truncated-regeneration-context"),
        threadId: ThreadId.make("thread-1"),
        messageId: asMessageId("assistant-truncated-regeneration-context"),
        delta: `content before retained tail${"x".repeat(8_100)}`,
        createdAt: "2026-01-01T00:00:01.000Z",
      }),
    );
    await harness.runEffect(
      harness.engine.dispatch({
        type: "thread.message.assistant.complete",
        commandId: CommandId.make("cmd-assistant-truncated-regeneration-context-complete"),
        threadId: ThreadId.make("thread-1"),
        messageId: asMessageId("assistant-truncated-regeneration-context"),
        createdAt: "2026-01-01T00:00:02.000Z",
      }),
    );
    await harness.runEffect(
      harness.engine.dispatch({
        type: "thread.meta.update",
        commandId: CommandId.make("cmd-thread-title-regenerate-truncated-context"),
        threadId: ThreadId.make("thread-1"),
        regenerateTitle: true,
      }),
    );

    await harness.drain();

    const context = harness.generateThreadTitle.mock.calls[0]?.[0].message;
    expect(context).toContain(firstUserContext);
    expect(context).toContain("ASSISTANT:\ncontent before retained tail");
    expect(context?.length).toBeLessThanOrEqual(8_000);
    expect(harness.generateThreadTitle.mock.calls[0]?.[0].attachments).toEqual([
      expect.objectContaining({
        id: "old-title-context-image",
        name: "old-issue.png",
      }),
    ]);
  });

  it("does not overwrite a manual rename while title regeneration is running", async () => {
    const harness = await createHarness();
    const now = "2026-01-01T00:00:00.000Z";
    const generatedTitle = await harness.runEffect(
      Deferred.make<{ readonly title: string }, never>(),
    );
    harness.generateThreadTitle.mockReturnValue(Deferred.await(generatedTitle));

    await harness.runEffect(
      harness.engine.dispatch({
        type: "thread.meta.update",
        commandId: CommandId.make("cmd-thread-title-before-regeneration-race"),
        threadId: ThreadId.make("thread-1"),
        title: "Existing thread title",
      }),
    );
    await harness.runEffect(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-turn-start-before-regeneration-race"),
        threadId: ThreadId.make("thread-1"),
        message: {
          messageId: asMessageId("user-message-before-regeneration-race"),
          role: "user",
          text: "Investigate the reconnect state.",
          attachments: [],
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: now,
      }),
    );
    await harness.runEffect(
      harness.engine.dispatch({
        type: "thread.meta.update",
        commandId: CommandId.make("cmd-thread-title-regeneration-race"),
        threadId: ThreadId.make("thread-1"),
        regenerateTitle: true,
      }),
    );
    await waitFor(() => harness.generateThreadTitle.mock.calls.length === 1);
    const pendingReadModel = await harness.readModel();
    expect(
      pendingReadModel.threads.find((entry) => entry.id === ThreadId.make("thread-1"))
        ?.titleRegeneration?.requestId,
    ).toBe(CommandId.make("cmd-thread-title-regeneration-race"));

    await harness.runEffect(
      harness.engine.dispatch({
        type: "thread.meta.update",
        commandId: CommandId.make("cmd-thread-manual-rename-during-regeneration"),
        threadId: ThreadId.make("thread-1"),
        title: "Keep manual rename",
      }),
    );
    await harness.runEffect(
      Deferred.succeed(generatedTitle, { title: "Generated title should not win" }),
    );
    await harness.drain();

    const readModel = await harness.readModel();
    const thread = readModel.threads.find((entry) => entry.id === ThreadId.make("thread-1"));
    expect(thread?.title).toBe("Keep manual rename");
    expect(thread?.titleRegeneration).toBeNull();
  });

  it("does not overwrite a manual rename while title regeneration is queued", async () => {
    let releaseStart = () => {};
    const startGate = new Promise<void>((resolve) => {
      releaseStart = resolve;
    });
    const harness = await createHarness({
      startSessionEffect: (session) => Effect.promise(() => startGate).pipe(Effect.as(session)),
    });
    const now = "2026-01-01T00:00:00.000Z";
    harness.generateThreadTitle.mockReturnValue(
      Effect.succeed({ title: "Generated title should not win" }),
    );

    await harness.runEffect(
      harness.engine.dispatch({
        type: "thread.meta.update",
        commandId: CommandId.make("cmd-thread-title-before-queued-regeneration"),
        threadId: ThreadId.make("thread-1"),
        title: "Existing thread title",
      }),
    );
    await harness.runEffect(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-turn-start-before-queued-regeneration"),
        threadId: ThreadId.make("thread-1"),
        message: {
          messageId: asMessageId("user-message-before-queued-regeneration"),
          role: "user",
          text: "Investigate the reconnect state.",
          attachments: [],
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: now,
      }),
    );
    await waitFor(() => harness.startSession.mock.calls.length === 1);

    await harness.runEffect(
      harness.engine.dispatch({
        type: "thread.meta.update",
        commandId: CommandId.make("cmd-thread-title-queued-regeneration"),
        threadId: ThreadId.make("thread-1"),
        regenerateTitle: true,
      }),
    );
    await harness.runEffect(
      harness.engine.dispatch({
        type: "thread.meta.update",
        commandId: CommandId.make("cmd-thread-manual-rename-before-regeneration-starts"),
        threadId: ThreadId.make("thread-1"),
        title: "Keep queued manual rename",
      }),
    );
    releaseStart();
    await harness.drain();

    expect(harness.generateThreadTitle).not.toHaveBeenCalled();
    const readModel = await harness.readModel();
    const thread = readModel.threads.find((entry) => entry.id === ThreadId.make("thread-1"));
    expect(thread?.title).toBe("Keep queued manual rename");
  });

  it("skips superseded title regeneration before generation starts", async () => {
    let releaseStart = () => {};
    const startGate = new Promise<void>((resolve) => {
      releaseStart = resolve;
    });
    const harness = await createHarness({
      startSessionEffect: (session) => Effect.promise(() => startGate).pipe(Effect.as(session)),
    });
    const now = "2026-01-01T00:00:00.000Z";
    harness.generateThreadTitle.mockReturnValue(
      Effect.succeed({ title: "Latest regenerated title" }),
    );

    await harness.runEffect(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-turn-start-before-superseded-regeneration"),
        threadId: ThreadId.make("thread-1"),
        message: {
          messageId: asMessageId("user-message-before-superseded-regeneration"),
          role: "user",
          text: "Investigate the reconnect state.",
          attachments: [],
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: now,
      }),
    );
    await waitFor(() => harness.startSession.mock.calls.length === 1);

    await harness.runEffect(
      harness.engine.dispatch({
        type: "thread.meta.update",
        commandId: CommandId.make("cmd-thread-title-superseded-regeneration"),
        threadId: ThreadId.make("thread-1"),
        regenerateTitle: true,
      }),
    );
    await harness.runEffect(
      harness.engine.dispatch({
        type: "thread.meta.update",
        commandId: CommandId.make("cmd-thread-title-latest-regeneration"),
        threadId: ThreadId.make("thread-1"),
        regenerateTitle: true,
      }),
    );
    releaseStart();
    await harness.drain();

    expect(harness.generateThreadTitle).toHaveBeenCalledTimes(1);
    expect(harness.titleRegenerationCompletionDispatchAttempts).toBe(1);
    const readModel = await harness.readModel();
    const thread = readModel.threads.find((entry) => entry.id === ThreadId.make("thread-1"));
    expect(thread?.title).toBe("Latest regenerated title");
    expect(thread?.titleRegeneration).toBeNull();
  });

  it("does not overwrite an existing custom thread title on the first turn", async () => {
    const harness = await createHarness();
    const now = "2026-01-01T00:00:00.000Z";
    const seededTitle = "Please investigate reconnect failures after restar...";

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.meta.update",
        commandId: CommandId.make("cmd-thread-title-custom"),
        threadId: ThreadId.make("thread-1"),
        title: "Keep this custom title",
      }),
    );

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-turn-start-title-preserve"),
        threadId: ThreadId.make("thread-1"),
        message: {
          messageId: asMessageId("user-message-title-preserve"),
          role: "user",
          text: "Please investigate reconnect failures after restarting the session.",
          attachments: [],
        },
        titleSeed: seededTitle,
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: now,
      }),
    );

    await waitFor(() => harness.sendTurn.mock.calls.length === 1);
    expect(harness.generateThreadTitle).not.toHaveBeenCalled();

    const readModel = await harness.readModel();
    const thread = readModel.threads.find((entry) => entry.id === ThreadId.make("thread-1"));
    expect(thread?.title).toBe("Keep this custom title");
  });

  it("matches the client-seeded title even when the outgoing prompt is reformatted", async () => {
    const now = "2026-01-01T00:00:00.000Z";
    const seededTitle = "Fix reconnect spinner on resume";
    const harness = await createHarness({ initialTitle: seededTitle });
    const prompt = `[effort:high]\\n\\nFix reconnect spinner on resume ${serializeAssistantCitation(assistantCitation)}`;
    harness.generateThreadTitle.mockReturnValue(
      Effect.succeed({
        title: "Reconnect spinner resume bug",
      }),
    );

    const titleUpdated = await harness.runEffect(
      harness.engine.streamDomainEvents.pipe(
        Stream.filter(
          (event) =>
            event.type === "thread.meta-updated" &&
            event.payload.title === "Reconnect spinner resume bug",
        ),
        Stream.take(1),
        Stream.toPull,
        Scope.provide(scope!),
      ),
    );
    await harness.runEffect(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-turn-start-title-formatted"),
        threadId: ThreadId.make("thread-1"),
        message: {
          messageId: asMessageId("user-message-title-formatted"),
          role: "user",
          text: prompt,
          attachments: [],
        },
        titleSeed: seededTitle,
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: now,
      }),
    );

    await harness.runEffect(titleUpdated);
    await harness.drain();

    expect(harness.generateThreadTitle.mock.calls[0]?.[0].message).toBe(
      `[effort:high]\\n\\nFix reconnect spinner on resume ${assistantQuoteText}`,
    );
    expect(harness.generateThreadTitle.mock.calls[0]?.[0].message).not.toContain("t3-citation://");
    const readModel = await harness.readModel();
    const thread = readModel.threads.find((entry) => entry.id === ThreadId.make("thread-1"));
    expect(thread?.title).toBe("Reconnect spinner resume bug");
    expect(
      thread?.messages.find((entry) => entry.id === asMessageId("user-message-title-formatted"))
        ?.text,
    ).toBe(prompt);
    expect(harness.sendTurn.mock.calls[0]?.[0]).toMatchObject({ input: prompt });
  });

  it("generates a worktree branch name for the first turn", async () => {
    const harness = await createHarness();
    const now = "2026-01-01T00:00:00.000Z";
    const prompt = `Add a safer reconnect backoff. ${serializeAssistantCitation(assistantCitation)}`;
    const statusRefreshed = await harness.runEffect(Deferred.make<void>());
    const refreshStatus = harness.refreshStatus.getMockImplementation()!;
    harness.refreshStatus.mockImplementation((cwd) =>
      refreshStatus(cwd).pipe(Effect.tap(() => Deferred.succeed(statusRefreshed, undefined))),
    );

    await harness.runEffect(
      harness.engine.dispatch({
        type: "thread.meta.update",
        commandId: CommandId.make("cmd-thread-branch"),
        threadId: ThreadId.make("thread-1"),
        branch: "t3code/1234abcd",
        worktreePath: "/tmp/provider-project-worktree",
      }),
    );

    harness.generateBranchName.mockImplementation((input: unknown) =>
      Effect.succeed({
        branch:
          typeof input === "object" &&
          input !== null &&
          "modelSelection" in input &&
          typeof input.modelSelection === "object" &&
          input.modelSelection !== null &&
          "model" in input.modelSelection &&
          typeof input.modelSelection.model === "string"
            ? `feature/${input.modelSelection.model}`
            : "feature/generated",
      }),
    );

    await harness.runEffect(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-turn-start-branch-model"),
        threadId: ThreadId.make("thread-1"),
        message: {
          messageId: asMessageId("user-message-branch-model"),
          role: "user",
          text: prompt,
          attachments: [],
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: now,
      }),
    );

    await harness.runEffect(Deferred.await(statusRefreshed));
    await harness.drain();
    expect(harness.generateBranchName.mock.calls[0]?.[0].message).toBe(
      `Add a safer reconnect backoff. ${assistantQuoteText}`,
    );
    expect(harness.generateBranchName.mock.calls[0]?.[0].message).not.toContain("t3-citation://");
    expect(harness.refreshStatus.mock.calls[0]?.[0]).toBe("/tmp/provider-project-worktree");
    const readModel = await harness.readModel();
    expect(
      readModel.threads
        .find((entry) => entry.id === ThreadId.make("thread-1"))
        ?.messages.find((entry) => entry.id === asMessageId("user-message-branch-model"))?.text,
    ).toBe(prompt);
  });

  it("recreates a missing worktree from the thread branch before starting a turn", async () => {
    const harness = await createHarness();
    const now = "2026-01-01T00:00:00.000Z";
    const worktreePath = NodePath.join(harness.stateDir, "missing-worktree");

    await harness.runEffect(
      harness.engine.dispatch({
        type: "thread.meta.update",
        commandId: CommandId.make("cmd-thread-missing-worktree"),
        threadId: ThreadId.make("thread-1"),
        branch: "feature/restore",
        worktreePath,
      }),
    );

    await harness.runEffect(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-turn-start-missing-worktree"),
        threadId: ThreadId.make("thread-1"),
        message: {
          messageId: asMessageId("user-message-missing-worktree"),
          role: "user",
          text: "continue",
          attachments: [],
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: now,
      }),
    );

    await waitFor(() => harness.startSession.mock.calls.length === 1);
    expect(harness.pruneWorktrees).toHaveBeenCalledWith({ cwd: "/tmp/provider-project" });
    expect(harness.createWorktree).toHaveBeenCalledWith(
      {
        cwd: "/tmp/provider-project",
        refName: "feature/restore",
        path: worktreePath,
      },
      { submodules: null },
    );
    expect(harness.createWorktree.mock.invocationCallOrder[0]).toBeLessThan(
      harness.startSession.mock.invocationCallOrder[0]!,
    );
  });

  it("forwards codex model options through session start and turn send", async () => {
    const harness = await createHarness();
    const now = "2026-01-01T00:00:00.000Z";

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-turn-start-fast"),
        threadId: ThreadId.make("thread-1"),
        message: {
          messageId: asMessageId("user-message-fast"),
          role: "user",
          text: "hello fast mode",
          attachments: [],
        },
        modelSelection: createModelSelection(ProviderInstanceId.make("codex"), "gpt-5.3-codex", [
          { id: "reasoningEffort", value: "high" },
          { id: "fastMode", value: true },
        ]),
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: now,
      }),
    );

    await waitFor(() => harness.startSession.mock.calls.length === 1);
    await waitFor(() => harness.sendTurn.mock.calls.length === 1);
    expect(harness.startSession.mock.calls[0]?.[1]).toMatchObject({
      modelSelection: createModelSelection(ProviderInstanceId.make("codex"), "gpt-5.3-codex", [
        { id: "reasoningEffort", value: "high" },
        { id: "fastMode", value: true },
      ]),
    });
    expect(harness.sendTurn.mock.calls[0]?.[0]).toMatchObject({
      threadId: ThreadId.make("thread-1"),
      modelSelection: createModelSelection(ProviderInstanceId.make("codex"), "gpt-5.3-codex", [
        { id: "reasoningEffort", value: "high" },
        { id: "fastMode", value: true },
      ]),
    });
  });

  it("forwards claude effort options through session start and turn send", async () => {
    const harness = await createHarness({
      threadModelSelection: {
        instanceId: ProviderInstanceId.make("claudeAgent"),
        model: "claude-sonnet-4-6",
      },
    });
    const now = "2026-01-01T00:00:00.000Z";

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-turn-start-claude-effort"),
        threadId: ThreadId.make("thread-1"),
        message: {
          messageId: asMessageId("user-message-claude-effort"),
          role: "user",
          text: "hello with effort",
          attachments: [],
        },
        modelSelection: createModelSelection(
          ProviderInstanceId.make("claudeAgent"),
          "claude-sonnet-4-6",
          [{ id: "effort", value: "max" }],
        ),
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: now,
      }),
    );

    await waitFor(() => harness.startSession.mock.calls.length === 1);
    await waitFor(() => harness.sendTurn.mock.calls.length === 1);
    expect(harness.startSession.mock.calls[0]?.[1]).toMatchObject({
      modelSelection: createModelSelection(
        ProviderInstanceId.make("claudeAgent"),
        "claude-sonnet-4-6",
        [{ id: "effort", value: "max" }],
      ),
    });
    expect(harness.sendTurn.mock.calls[0]?.[0]).toMatchObject({
      threadId: ThreadId.make("thread-1"),
      modelSelection: createModelSelection(
        ProviderInstanceId.make("claudeAgent"),
        "claude-sonnet-4-6",
        [{ id: "effort", value: "max" }],
      ),
    });
  });

  it("forwards claude fast mode options through session start and turn send", async () => {
    const harness = await createHarness({
      threadModelSelection: {
        instanceId: ProviderInstanceId.make("claudeAgent"),
        model: "claude-opus-4-6",
      },
    });
    const now = "2026-01-01T00:00:00.000Z";

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-turn-start-claude-fast-mode"),
        threadId: ThreadId.make("thread-1"),
        message: {
          messageId: asMessageId("user-message-claude-fast-mode"),
          role: "user",
          text: "hello with fast mode",
          attachments: [],
        },
        modelSelection: createModelSelection(
          ProviderInstanceId.make("claudeAgent"),
          "claude-opus-4-6",
          [{ id: "fastMode", value: true }],
        ),
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: now,
      }),
    );

    await waitFor(() => harness.startSession.mock.calls.length === 1);
    await waitFor(() => harness.sendTurn.mock.calls.length === 1);
    expect(harness.startSession.mock.calls[0]?.[1]).toMatchObject({
      modelSelection: createModelSelection(
        ProviderInstanceId.make("claudeAgent"),
        "claude-opus-4-6",
        [{ id: "fastMode", value: true }],
      ),
    });
    expect(harness.sendTurn.mock.calls[0]?.[0]).toMatchObject({
      threadId: ThreadId.make("thread-1"),
      modelSelection: createModelSelection(
        ProviderInstanceId.make("claudeAgent"),
        "claude-opus-4-6",
        [{ id: "fastMode", value: true }],
      ),
    });
  });

  it("forwards plan interaction mode to the provider turn request", async () => {
    const harness = await createHarness();
    const now = "2026-01-01T00:00:00.000Z";

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.interaction-mode.set",
        commandId: CommandId.make("cmd-interaction-mode-set-plan"),
        threadId: ThreadId.make("thread-1"),
        interactionMode: "plan",
        createdAt: now,
      }),
    );

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-turn-start-plan"),
        threadId: ThreadId.make("thread-1"),
        message: {
          messageId: asMessageId("user-message-plan"),
          role: "user",
          text: "plan this change",
          attachments: [],
        },
        interactionMode: "plan",
        runtimeMode: "approval-required",
        createdAt: now,
      }),
    );

    await waitFor(() => harness.sendTurn.mock.calls.length === 1);
    expect(harness.sendTurn.mock.calls[0]?.[0]).toMatchObject({
      threadId: ThreadId.make("thread-1"),
      interactionMode: "plan",
    });
  });

  it("preserves the active session model when in-session model switching is unsupported", async () => {
    const harness = await createHarness({ sessionModelSwitch: "unsupported" });
    const now = "2026-01-01T00:00:00.000Z";

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-turn-start-unsupported-1"),
        threadId: ThreadId.make("thread-1"),
        message: {
          messageId: asMessageId("user-message-unsupported-1"),
          role: "user",
          text: "first",
          attachments: [],
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: now,
      }),
    );

    await waitFor(() => harness.sendTurn.mock.calls.length === 1);

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-turn-start-unsupported-2"),
        threadId: ThreadId.make("thread-1"),
        message: {
          messageId: asMessageId("user-message-unsupported-2"),
          role: "user",
          text: "second",
          attachments: [],
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: now,
      }),
    );

    await waitFor(() => harness.sendTurn.mock.calls.length === 2);

    expect(harness.sendTurn.mock.calls[1]?.[0]).toMatchObject({
      threadId: ThreadId.make("thread-1"),
      modelSelection: {
        instanceId: ProviderInstanceId.make("codex"),
        model: "gpt-5-codex",
      },
    });
  });

  effectIt.effect(
    "rejects changing models after start when the provider requires a new thread",
    () =>
      Effect.gen(function* () {
        const harness = yield* Effect.promise(() =>
          createHarness({ requiresNewThreadForModelChange: true }),
        );
        const now = "2026-01-01T00:00:00.000Z";

        yield* harness.engine.dispatch({
          type: "thread.turn.start",
          commandId: CommandId.make("cmd-turn-start-restricted-1"),
          threadId: ThreadId.make("thread-1"),
          message: {
            messageId: asMessageId("user-message-restricted-1"),
            role: "user",
            text: "first",
            attachments: [],
          },
          interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
          runtimeMode: "approval-required",
          createdAt: now,
        });

        yield* Effect.promise(() => waitFor(() => harness.sendTurn.mock.calls.length === 1));

        yield* harness.engine.dispatch({
          type: "thread.turn.start",
          commandId: CommandId.make("cmd-turn-start-restricted-2"),
          threadId: ThreadId.make("thread-1"),
          message: {
            messageId: asMessageId("user-message-restricted-2"),
            role: "user",
            text: "second",
            attachments: [],
          },
          modelSelection: {
            instanceId: ProviderInstanceId.make("codex"),
            model: "gpt-5.1-codex",
          },
          interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
          runtimeMode: "approval-required",
          createdAt: now,
        });

        yield* Effect.promise(() =>
          waitFor(async () => {
            const readModel = await harness.readModel();
            const thread = readModel.threads.find(
              (entry) => entry.id === ThreadId.make("thread-1"),
            );
            return (
              thread?.activities.some(
                (activity) => activity.kind === "provider.turn.start.failed",
              ) ?? false
            );
          }),
        );

        expect(harness.sendTurn).toHaveBeenCalledTimes(1);
        const readModel = yield* Effect.promise(() => harness.readModel());
        const thread = readModel.threads.find((entry) => entry.id === ThreadId.make("thread-1"));
        expect(
          thread?.activities.find((activity) => activity.kind === "provider.turn.start.failed"),
        ).toMatchObject({
          payload: {
            detail: expect.stringContaining(
              "cannot switch models after the conversation has started",
            ),
          },
        });
      }),
  );

  it("starts a first turn on the requested provider instance even when it differs from the thread model", async () => {
    const harness = await createHarness({
      threadModelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5-codex" },
    });
    const now = "2026-01-01T00:00:00.000Z";

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-turn-start-provider-first"),
        threadId: ThreadId.make("thread-1"),
        message: {
          messageId: asMessageId("user-message-provider-first"),
          role: "user",
          text: "hello claude",
          attachments: [],
        },
        modelSelection: {
          instanceId: ProviderInstanceId.make("claudeAgent"),
          model: "claude-opus-4-6",
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: now,
      }),
    );

    await waitFor(() => harness.sendTurn.mock.calls.length === 1);

    expect(harness.startSession).toHaveBeenCalledTimes(1);
    expect(harness.startSession.mock.calls[0]?.[1]).toMatchObject({
      provider: ProviderDriverKind.make("claudeAgent"),
      providerInstanceId: ProviderInstanceId.make("claudeAgent"),
      modelSelection: {
        instanceId: ProviderInstanceId.make("claudeAgent"),
        model: "claude-opus-4-6",
      },
    });

    const readModel = await harness.readModel();
    const thread = readModel.threads.find((entry) => entry.id === ThreadId.make("thread-1"));
    expect(thread?.session?.providerName).toBe("claudeAgent");
    expect(thread?.session?.providerInstanceId).toBe(ProviderInstanceId.make("claudeAgent"));
    expect(
      thread?.activities.find((activity) => activity.kind === "provider.turn.start.failed"),
    ).toBeUndefined();
  });

  it("reuses the same provider session when runtime mode is unchanged", async () => {
    const harness = await createHarness();
    const now = "2026-01-01T00:00:00.000Z";

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-turn-start-unchanged-1"),
        threadId: ThreadId.make("thread-1"),
        message: {
          messageId: asMessageId("user-message-unchanged-1"),
          role: "user",
          text: "first",
          attachments: [],
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: now,
      }),
    );

    await waitFor(() => harness.startSession.mock.calls.length === 1);
    await waitFor(() => harness.sendTurn.mock.calls.length === 1);

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-turn-start-unchanged-2"),
        threadId: ThreadId.make("thread-1"),
        message: {
          messageId: asMessageId("user-message-unchanged-2"),
          role: "user",
          text: "second",
          attachments: [],
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: now,
      }),
    );

    await waitFor(() => harness.sendTurn.mock.calls.length === 2);
    expect(harness.startSession.mock.calls.length).toBe(1);
    expect(harness.stopSession.mock.calls.length).toBe(0);
  });

  effectIt.effect(
    "keeps replayed personal prompts queued when the source grant is unavailable",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const harness = yield* Effect.promise(() => createHarness({ deferReactorStart: true }));
          const threadId = ThreadId.make("thread-1");
          const createdAt = "2026-01-01T00:00:00.000Z";
          // A moved history retains the opaque grant ID, but not the source's secrets.
          for (const [id, authorizationId] of [
            ["moved-personal-prompt", "source-environment-grant"],
            ["following-prompt", undefined],
          ] as const) {
            yield* harness.engine.dispatch({
              type: "thread.prompt.enqueue",
              commandId: CommandId.make(`enqueue:${id}`),
              threadId,
              message: {
                messageId: MessageId.make(id),
                text: id,
                attachments: [],
                ...(authorizationId ? { issueTrackerAuthorizationId: authorizationId } : {}),
              },
              runtimeMode: "approval-required",
              interactionMode: "default",
              createdAt,
            });
          }
          const events = yield* harness.engine.subscribeDomainEvents;
          const paused = yield* events.pipe(
            Stream.filter(
              (event) =>
                event.type === "thread.prompt-queue-changed" &&
                event.payload.control?.pauseReason?.code === "failed",
            ),
            Stream.take(1),
            Stream.runDrain,
            Effect.forkScoped({ startImmediately: true }),
          );
          yield* Effect.promise(() => harness.startReactor());
          yield* Fiber.join(paused);
          yield* Effect.promise(() => harness.drain());

          const thread = Option.getOrThrow(
            yield* harness.snapshotQuery.getThreadDetailById(threadId),
          );
          expect(thread.promptQueue).toMatchObject({
            enabled: false,
            handoff: null,
            pauseReason: {
              code: "failed",
              detail: expect.stringContaining("Edit and save the queued prompt"),
            },
            entries: [
              {
                messageId: "moved-personal-prompt",
                issueTrackerAuthorizationId: "source-environment-grant",
                state: "pending",
              },
              { messageId: "following-prompt", state: "pending" },
            ],
          });
          expect(harness.sendTurn).not.toHaveBeenCalled();
        }),
      ),
  );

  effectIt.effect.each([
    "same",
    "other-owner",
    "changed-connection",
    "completed",
    "adapter-rejected",
  ] as const)("local personal steering preserves the active process: %s", (scenario) =>
    Effect.gen(function* () {
      const sent = yield* Deferred.make<void>();
      const completed = yield* Deferred.make<void>();
      const threadId = ThreadId.make("thread-1");
      const grants = new Map(
        ["old", "incoming"].map((id) => [
          `issue-tracker-turn-${Buffer.from(id).toString("base64url")}`,
          new TextEncoder().encode(
            JSON.stringify({
              authorization: "fixture",
              relayUrl: "https://relay.test",
              claims: {
                commandId: id,
                threadId,
                environmentId: "test",
                commandDigest: "a".repeat(64),
                ownerUserId: id === "incoming" && scenario === "other-owner" ? "bob" : "alice",
                expiresAt: 4102444800000,
                connections: {
                  jira: "v1",
                  linear: id === "incoming" && scenario === "changed-connection" ? "v2" : "v1",
                },
              },
            }),
          ),
        ]),
      );
      let sends = 0;
      const harness = yield* Effect.promise(() =>
        createHarness({
          personalGrants: grants,
          sendTurnEffect: (input) =>
            Effect.gen(function* () {
              if (sends === 1 && scenario === "adapter-rejected")
                return yield* new ProviderAdapterRequestError({
                  provider: "codex",
                  method: "turn/steer",
                  detail: "Steer rejected",
                });
              yield* Deferred.succeed(++sends === 1 ? sent : completed, undefined);
              return { threadId: input.threadId, turnId: TurnId.make("running") };
            }),
        }),
      );
      const dispatch = (id: string, grant?: string) =>
        harness.engine.dispatch({
          type: "thread.turn.start",
          commandId: CommandId.make(id),
          threadId,
          issueTrackerAuthorizationId: grant,
          message: {
            messageId: asMessageId(id),
            role: "user",
            text: id,
            attachments: [],
            ...(grant && {
              organizationSkillPaths: [{ name: "review", path: "/pinned/review/SKILL.md" }],
            }),
          },
          runtimeMode: "approval-required",
          interactionMode: "default",
          createdAt: "2026-01-01T00:00:00.000Z",
        });
      try {
        yield* dispatch("initial");
        yield* Deferred.await(sent);
        yield* Effect.promise(() => harness.drain());
        harness.runtimeSessions[0] = {
          ...harness.runtimeSessions[0]!,
          status: "running",
          activeTurnId: TurnId.make("running"),
        };
        setMcpProviderSession({
          threadId,
          environmentId: EnvironmentId.make("test"),
          providerInstanceId: ProviderInstanceId.make("codex"),
          providerSessionId: "old-session",
          endpoint: "http://localhost/mcp",
          authorizationHeader: "Bearer fixture",
          capabilities: new Set(["issue-trackers"]),
          issueTrackerAuthorizationId: "old",
          issueTrackerTurnId: "running",
          issueTrackerTurnComplete: scenario === "completed",
        });
        const initial = Option.getOrThrow(
          yield* harness.snapshotQuery.getThreadShellById(threadId),
        );
        const runningSession = {
          ...initial.session!,
          status: "running" as const,
          activeTurnId: TurnId.make("running"),
        };
        yield* harness.engine.dispatch({
          type: "thread.session.set",
          commandId: CommandId.make("running-session"),
          threadId,
          session: runningSession,
          createdAt: "2026-01-01T00:00:00.000Z",
        });
        const events = yield* harness.engine.subscribeDomainEvents;
        yield* events.pipe(
          Stream.filter(
            (event) =>
              event.type === "thread.activity-appended" &&
              event.payload.activity.kind === "provider.turn.start.failed",
          ),
          Stream.take(1),
          Stream.runDrain,
          Effect.andThen(Deferred.succeed(completed, undefined)),
          Effect.forkChild,
        );
        yield* dispatch("steer", "incoming");
        yield* Deferred.await(completed);
        yield* Effect.promise(() => harness.drain());
        expect(harness.startSession).toHaveBeenCalledTimes(1);
        expect(harness.stopSession).not.toHaveBeenCalled();
        expect(harness.sendTurn).toHaveBeenCalledTimes(
          scenario === "same" || scenario === "adapter-rejected" ? 2 : 1,
        );
        const after = Option.getOrThrow(yield* harness.snapshotQuery.getThreadShellById(threadId));
        expect(after.session).toEqual(runningSession);
        if (scenario !== "same") {
          const detail = Option.getOrThrow(
            yield* harness.snapshotQuery.getThreadDetailById(threadId),
          );
          expect(
            detail.activities.some((activity) => activity.kind === "provider.turn.start.failed"),
          ).toBe(true);
        }
        if (scenario === "same")
          expect(harness.sendTurn.mock.calls[1]?.[0]).toMatchObject({
            delivery: { mode: "steer", expectedTurnId: "running" },
            organizationSkillPaths: [{ name: "review", path: "/pinned/review/SKILL.md" }],
          });
      } finally {
        clearAllMcpProviderSessions();
      }
    }),
  );

  effectIt.effect(
    "still reports a failed new turn when the adapter became busy before failing",
    () =>
      Effect.gen(function* () {
        const harness = yield* Effect.promise(() =>
          createHarness({
            startSessionEffect: (session) =>
              Effect.succeed({
                ...session,
                status: "running",
                activeTurnId: TurnId.make("failed-new-turn"),
              }),
            sendTurnEffect: () =>
              Effect.fail(
                new ProviderAdapterRequestError({
                  provider: "codex",
                  method: "turn/start",
                  detail: "New turn failed",
                }),
              ),
          }),
        );
        const failed = yield* Deferred.make<void>();
        const events = yield* harness.engine.subscribeDomainEvents;
        yield* events.pipe(
          Stream.filter(
            (event) =>
              event.type === "thread.activity-appended" &&
              event.payload.activity.kind === "provider.turn.start.failed",
          ),
          Stream.take(1),
          Stream.runDrain,
          Effect.andThen(Deferred.succeed(failed, undefined)),
          Effect.forkChild,
        );
        const threadId = ThreadId.make("thread-1");
        yield* harness.engine.dispatch({
          type: "thread.turn.start",
          commandId: CommandId.make("failed-new-turn"),
          threadId,
          message: {
            messageId: asMessageId("failed-new-turn"),
            role: "user",
            text: "start",
            attachments: [],
          },
          runtimeMode: "approval-required",
          interactionMode: "default",
          createdAt: "2026-01-01T00:00:00.000Z",
        });
        yield* Deferred.await(failed);
        yield* Effect.promise(() => harness.drain());
        const thread = Option.getOrThrow(yield* harness.snapshotQuery.getThreadShellById(threadId));
        expect(thread.session).toMatchObject({
          status: "error",
          activeTurnId: null,
          lastError: expect.stringContaining("New turn failed"),
        });
      }),
  );

  effectIt.effect.each([false, true])(
    "rotates personal credentials only on an idle provider session (running: %s)",
    (running) =>
      Effect.gen(function* () {
        const sent = yield* Deferred.make<void>();
        const completed = yield* Deferred.make<void>();
        let sends = 0;
        const harness = yield* Effect.promise(() =>
          createHarness({
            sendTurnEffect: (input) =>
              Effect.gen(function* () {
                yield* Deferred.succeed(++sends === 1 ? sent : completed, undefined);
                return { threadId: input.threadId, turnId: TurnId.make(`turn-${sends}`) };
              }),
          }),
        );
        const threadId = ThreadId.make("thread-1");
        const turn = (id: string) =>
          harness.engine.dispatch({
            type: "thread.turn.start",
            commandId: CommandId.make(id),
            threadId,
            message: { messageId: asMessageId(id), role: "user", text: id, attachments: [] },
            runtimeMode: "approval-required",
            interactionMode: "default",
            createdAt: "2026-01-01T00:00:00.000Z",
          });
        try {
          yield* turn("initial-personal-test");
          yield* Deferred.await(sent);
          yield* Effect.promise(() => harness.drain());
          setMcpProviderSession({
            threadId,
            environmentId: EnvironmentId.make("test"),
            providerInstanceId: ProviderInstanceId.make("codex"),
            providerSessionId: "old-session",
            endpoint: "http://localhost/mcp",
            authorizationHeader: "Bearer old",
            capabilities: new Set(["issue-trackers"]),
            issueTrackerAuthorizationId: "old-user",
          });
          if (running)
            harness.runtimeSessions[0] = {
              ...harness.runtimeSessions[0]!,
              status: "running",
              activeTurnId: TurnId.make("running"),
            };
          const events = yield* harness.engine.subscribeDomainEvents;
          yield* events.pipe(
            Stream.filter(
              (event) =>
                event.type === "thread.activity-appended" &&
                event.payload.activity.kind === "provider.turn.start.failed",
            ),
            Stream.take(1),
            Stream.runDrain,
            Effect.andThen(Deferred.succeed(completed, undefined)),
            Effect.forkChild,
          );
          yield* turn("following-personal-test");
          yield* Deferred.await(completed);
          yield* Effect.promise(() => harness.drain());
          expect(harness.startSession).toHaveBeenCalledTimes(running ? 1 : 2);
          expect(harness.sendTurn).toHaveBeenCalledTimes(running ? 1 : 2);
          expect(harness.stopSession).not.toHaveBeenCalled();
          if (!running)
            expect(harness.startSession.mock.calls[1]?.[1]).toMatchObject({
              resumeCursor: { opaque: "resume-1" },
            });
        } finally {
          clearAllMcpProviderSessions();
        }
      }),
  );

  it("restarts an existing Codex thread on a compatible requested instance", async () => {
    const harness = await createHarness();
    const now = "2026-01-01T00:00:00.000Z";

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-turn-start-compatible-codex-1"),
        threadId: ThreadId.make("thread-1"),
        message: {
          messageId: asMessageId("user-message-compatible-codex-1"),
          role: "user",
          text: "first",
          attachments: [],
        },
        modelSelection: {
          instanceId: ProviderInstanceId.make("codex"),
          model: "gpt-5-codex",
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: now,
      }),
    );

    await waitFor(() => harness.sendTurn.mock.calls.length === 1);

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-turn-start-compatible-codex-2"),
        threadId: ThreadId.make("thread-1"),
        message: {
          messageId: asMessageId("user-message-compatible-codex-2"),
          role: "user",
          text: "second",
          attachments: [],
        },
        modelSelection: {
          instanceId: ProviderInstanceId.make("codex_work"),
          model: "gpt-5-codex",
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: "2026-01-01T00:00:00.000Z",
      }),
    );

    await waitFor(() => harness.sendTurn.mock.calls.length === 2);

    expect(harness.startSession).toHaveBeenCalledTimes(2);
    expect(harness.startSession.mock.calls[1]?.[1]).toMatchObject({
      provider: ProviderDriverKind.make("codex"),
      providerInstanceId: ProviderInstanceId.make("codex_work"),
      resumeCursor: { opaque: "resume-1" },
    });

    const readModel = await harness.readModel();
    const thread = readModel.threads.find((entry) => entry.id === ThreadId.make("thread-1"));
    expect(thread?.session?.providerInstanceId).toBe(ProviderInstanceId.make("codex_work"));
  });

  it("restarts the provider session when the thread workspace changes", async () => {
    const harness = await createHarness({
      threadModelSelection: {
        instanceId: ProviderInstanceId.make("claudeAgent"),
        model: "claude-sonnet-4-6",
      },
    });
    const now = "2026-01-01T00:00:00.000Z";

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-turn-start-workspace-1"),
        threadId: ThreadId.make("thread-1"),
        message: {
          messageId: asMessageId("user-message-workspace-1"),
          role: "user",
          text: "first in project root",
          attachments: [],
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: now,
      }),
    );

    await waitFor(() => harness.startSession.mock.calls.length === 1);
    await waitFor(() => harness.sendTurn.mock.calls.length === 1);
    expect(harness.startSession.mock.calls[0]?.[1]).toMatchObject({
      cwd: "/tmp/provider-project",
    });

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.meta.update",
        commandId: CommandId.make("cmd-thread-worktree-change"),
        threadId: ThreadId.make("thread-1"),
        worktreePath: "/tmp/provider-project-worktree",
      }),
    );

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-turn-start-workspace-2"),
        threadId: ThreadId.make("thread-1"),
        message: {
          messageId: asMessageId("user-message-workspace-2"),
          role: "user",
          text: "second in worktree",
          attachments: [],
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: now,
      }),
    );

    await waitFor(() => harness.startSession.mock.calls.length === 2);
    await waitFor(() => harness.sendTurn.mock.calls.length === 2);
    expect(harness.stopSession.mock.calls.length).toBe(0);
    expect(harness.startSession.mock.calls[1]?.[1]).toMatchObject({
      threadId: ThreadId.make("thread-1"),
      cwd: "/tmp/provider-project-worktree",
      resumeCursor: { opaque: "resume-1" },
      modelSelection: {
        instanceId: ProviderInstanceId.make("claudeAgent"),
        model: "claude-sonnet-4-6",
      },
      runtimeMode: "approval-required",
    });
  });

  it("restarts claude sessions when claude effort changes", async () => {
    const harness = await createHarness({
      threadModelSelection: {
        instanceId: ProviderInstanceId.make("claudeAgent"),
        model: "claude-sonnet-4-6",
      },
    });
    const now = "2026-01-01T00:00:00.000Z";

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-turn-start-claude-effort-1"),
        threadId: ThreadId.make("thread-1"),
        message: {
          messageId: asMessageId("user-message-claude-effort-1"),
          role: "user",
          text: "first claude turn",
          attachments: [],
        },
        modelSelection: createModelSelection(
          ProviderInstanceId.make("claudeAgent"),
          "claude-sonnet-4-6",
          [{ id: "effort", value: "medium" }],
        ),
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: now,
      }),
    );

    await waitFor(() => harness.startSession.mock.calls.length === 1);
    await waitFor(() => harness.sendTurn.mock.calls.length === 1);

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-turn-start-claude-effort-2"),
        threadId: ThreadId.make("thread-1"),
        message: {
          messageId: asMessageId("user-message-claude-effort-2"),
          role: "user",
          text: "second claude turn",
          attachments: [],
        },
        modelSelection: createModelSelection(
          ProviderInstanceId.make("claudeAgent"),
          "claude-sonnet-4-6",
          [{ id: "effort", value: "max" }],
        ),
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: now,
      }),
    );

    await waitFor(() => harness.startSession.mock.calls.length === 2);
    await waitFor(() => harness.sendTurn.mock.calls.length === 2);
    expect(harness.startSession.mock.calls[1]?.[1]).toMatchObject({
      resumeCursor: { opaque: "resume-1" },
      modelSelection: createModelSelection(
        ProviderInstanceId.make("claudeAgent"),
        "claude-sonnet-4-6",
        [{ id: "effort", value: "max" }],
      ),
    });
  });

  it("restarts the provider session when runtime mode is updated on the thread", async () => {
    const harness = await createHarness();
    const now = "2026-01-01T00:00:00.000Z";

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.runtime-mode.set",
        commandId: CommandId.make("cmd-runtime-mode-set-initial-full-access"),
        threadId: ThreadId.make("thread-1"),
        runtimeMode: "full-access",
        createdAt: now,
      }),
    );

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-turn-start-runtime-mode-1"),
        threadId: ThreadId.make("thread-1"),
        message: {
          messageId: asMessageId("user-message-runtime-mode-1"),
          role: "user",
          text: "first",
          attachments: [],
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "full-access",
        createdAt: now,
      }),
    );

    await waitFor(() => harness.startSession.mock.calls.length === 1);
    await waitFor(() => harness.sendTurn.mock.calls.length === 1);

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.runtime-mode.set",
        commandId: CommandId.make("cmd-runtime-mode-set-1"),
        threadId: ThreadId.make("thread-1"),
        runtimeMode: "approval-required",
        createdAt: now,
      }),
    );

    await waitFor(async () => {
      const readModel = await harness.readModel();
      const thread = readModel.threads.find((entry) => entry.id === ThreadId.make("thread-1"));
      return thread?.runtimeMode === "approval-required";
    });
    await waitFor(() => harness.startSession.mock.calls.length === 2);
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-turn-start-runtime-mode-2"),
        threadId: ThreadId.make("thread-1"),
        message: {
          messageId: asMessageId("user-message-runtime-mode-2"),
          role: "user",
          text: "second",
          attachments: [],
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "full-access",
        createdAt: now,
      }),
    );

    await waitFor(() => harness.sendTurn.mock.calls.length === 2);

    expect(harness.stopSession.mock.calls.length).toBe(0);
    expect(harness.startSession.mock.calls[1]?.[1]).toMatchObject({
      threadId: ThreadId.make("thread-1"),
      resumeCursor: { opaque: "resume-1" },
      runtimeMode: "approval-required",
    });
    expect(harness.sendTurn.mock.calls[1]?.[0]).toMatchObject({
      threadId: ThreadId.make("thread-1"),
    });

    const readModel = await harness.readModel();
    const thread = readModel.threads.find((entry) => entry.id === ThreadId.make("thread-1"));
    expect(thread?.session?.threadId).toBe("thread-1");
    expect(thread?.session?.runtimeMode).toBe("approval-required");
  });

  it("does not inject derived model options when restarting claude on runtime mode changes", async () => {
    const harness = await createHarness({
      threadModelSelection: {
        instanceId: ProviderInstanceId.make("claudeAgent"),
        model: "claude-opus-4-6",
      },
    });
    const now = "2026-01-01T00:00:00.000Z";

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.make("cmd-session-set-runtime-mode-claude"),
        threadId: ThreadId.make("thread-1"),
        session: {
          threadId: ThreadId.make("thread-1"),
          status: "ready",
          providerName: "claudeAgent",
          runtimeMode: "full-access",
          activeTurnId: null,
          lastError: null,
          updatedAt: now,
        },
        createdAt: now,
      }),
    );

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.runtime-mode.set",
        commandId: CommandId.make("cmd-runtime-mode-set-claude-no-options"),
        threadId: ThreadId.make("thread-1"),
        runtimeMode: "approval-required",
        createdAt: now,
      }),
    );

    await waitFor(() => harness.startSession.mock.calls.length === 1);

    expect(harness.startSession.mock.calls[0]?.[1]).toMatchObject({
      modelSelection: {
        instanceId: ProviderInstanceId.make("claudeAgent"),
        model: "claude-opus-4-6",
      },
      runtimeMode: "approval-required",
    });
  });

  it("does not stop the active session when restart fails before rebind", async () => {
    const harness = await createHarness();
    const now = "2026-01-01T00:00:00.000Z";

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.runtime-mode.set",
        commandId: CommandId.make("cmd-runtime-mode-set-initial-full-access-2"),
        threadId: ThreadId.make("thread-1"),
        runtimeMode: "full-access",
        createdAt: now,
      }),
    );

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-turn-start-restart-failure-1"),
        threadId: ThreadId.make("thread-1"),
        message: {
          messageId: asMessageId("user-message-restart-failure-1"),
          role: "user",
          text: "first",
          attachments: [],
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "full-access",
        createdAt: now,
      }),
    );

    await waitFor(() => harness.startSession.mock.calls.length === 1);
    await waitFor(() => harness.sendTurn.mock.calls.length === 1);

    harness.startSession.mockImplementationOnce(
      (_: unknown, __: unknown) => Effect.fail("simulated restart failure") as never,
    );

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.runtime-mode.set",
        commandId: CommandId.make("cmd-runtime-mode-set-restart-failure"),
        threadId: ThreadId.make("thread-1"),
        runtimeMode: "approval-required",
        createdAt: now,
      }),
    );

    await waitFor(async () => {
      const readModel = await harness.readModel();
      const thread = readModel.threads.find((entry) => entry.id === ThreadId.make("thread-1"));
      return thread?.runtimeMode === "approval-required";
    });
    await waitFor(() => harness.startSession.mock.calls.length === 2);
    await harness.drain();

    expect(harness.stopSession.mock.calls.length).toBe(0);
    expect(harness.sendTurn.mock.calls.length).toBe(1);

    const readModel = await harness.readModel();
    const thread = readModel.threads.find((entry) => entry.id === ThreadId.make("thread-1"));
    expect(thread?.session?.threadId).toBe("thread-1");
    expect(thread?.session?.runtimeMode).toBe("full-access");
  });

  it("rejects provider changes after a thread is already bound to a session provider", async () => {
    const harness = await createHarness();
    const now = "2026-01-01T00:00:00.000Z";

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-turn-start-provider-switch-1"),
        threadId: ThreadId.make("thread-1"),
        message: {
          messageId: asMessageId("user-message-provider-switch-1"),
          role: "user",
          text: "first",
          attachments: [],
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: now,
      }),
    );

    await waitFor(() => harness.startSession.mock.calls.length === 1);
    await waitFor(() => harness.sendTurn.mock.calls.length === 1);

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-turn-start-provider-switch-2"),
        threadId: ThreadId.make("thread-1"),
        message: {
          messageId: asMessageId("user-message-provider-switch-2"),
          role: "user",
          text: "second",
          attachments: [],
        },
        modelSelection: {
          instanceId: ProviderInstanceId.make("claudeAgent"),
          model: "claude-opus-4-6",
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: now,
      }),
    );

    await waitFor(async () => {
      const readModel = await harness.readModel();
      const thread = readModel.threads.find((entry) => entry.id === ThreadId.make("thread-1"));
      return (
        thread?.activities.some((activity) => activity.kind === "provider.turn.start.failed") ??
        false
      );
    });

    expect(harness.startSession.mock.calls.length).toBe(1);
    expect(harness.sendTurn.mock.calls.length).toBe(1);
    expect(harness.stopSession.mock.calls.length).toBe(0);

    const readModel = await harness.readModel();
    const thread = readModel.threads.find((entry) => entry.id === ThreadId.make("thread-1"));
    expect(thread?.session?.threadId).toBe("thread-1");
    expect(thread?.session?.providerName).toBe("codex");
    expect(thread?.session?.runtimeMode).toBe("approval-required");
    expect(
      thread?.activities.find((activity) => activity.kind === "provider.turn.start.failed"),
    ).toMatchObject({
      payload: {
        detail: expect.stringContaining("cannot switch to 'claudeAgent'"),
      },
    });
  });

  it("rejects cross-driver provider changes after the existing thread session has stopped", async () => {
    const harness = await createHarness();
    const now = "2026-01-01T00:00:00.000Z";

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.make("cmd-session-set-stopped-provider-switch"),
        threadId: ThreadId.make("thread-1"),
        session: {
          threadId: ThreadId.make("thread-1"),
          status: "stopped",
          providerName: "codex",
          providerInstanceId: ProviderInstanceId.make("codex"),
          runtimeMode: "approval-required",
          activeTurnId: null,
          lastError: null,
          updatedAt: now,
        },
        createdAt: now,
      }),
    );

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-turn-start-stopped-provider-switch"),
        threadId: ThreadId.make("thread-1"),
        message: {
          messageId: asMessageId("user-message-stopped-provider-switch"),
          role: "user",
          text: "continue with claude",
          attachments: [],
        },
        modelSelection: {
          instanceId: ProviderInstanceId.make("claudeAgent"),
          model: "claude-opus-4-6",
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: now,
      }),
    );

    await waitFor(async () => {
      const readModel = await harness.readModel();
      const thread = readModel.threads.find((entry) => entry.id === ThreadId.make("thread-1"));
      return (
        thread?.activities.some((activity) => activity.kind === "provider.turn.start.failed") ??
        false
      );
    });

    expect(harness.startSession.mock.calls.length).toBe(0);
    expect(harness.sendTurn.mock.calls.length).toBe(0);
    const readModel = await harness.readModel();
    const thread = readModel.threads.find((entry) => entry.id === ThreadId.make("thread-1"));
    expect(
      thread?.activities.find((activity) => activity.kind === "provider.turn.start.failed"),
    ).toMatchObject({
      payload: {
        detail: expect.stringContaining("cannot switch to 'claudeAgent'"),
      },
    });
  });

  effectIt.effect.each(["new", "ready", "stopped"] as const)(
    "pauses an idle %s thread quietly and keeps subsequent prompts waiting",
    (sessionStatus) =>
      Effect.gen(function* () {
        const harness = yield* Effect.promise(() => createHarness());
        const threadId = ThreadId.make("thread-1");
        const createdAt = "2026-01-01T00:00:00.000Z";
        if (sessionStatus !== "new") {
          yield* harness.engine.dispatch({
            type: "thread.session.set",
            commandId: CommandId.make(`idle-session-${sessionStatus}`),
            threadId,
            session: {
              threadId,
              status: sessionStatus,
              providerName: "codex",
              runtimeMode: "approval-required",
              activeTurnId: null,
              lastError: null,
              updatedAt: createdAt,
            },
            createdAt,
          });
        }
        yield* harness.engine.dispatch({
          type: "thread.queue.pause",
          commandId: CommandId.make("idle-queue-pause"),
          threadId,
          createdAt,
        });
        yield* Effect.promise(harness.drain);
        yield* harness.engine.dispatch({
          type: "thread.prompt.enqueue",
          commandId: CommandId.make("idle-queue-prompt"),
          threadId,
          message: {
            messageId: MessageId.make("waiting-after-idle-pause"),
            text: "Keep this prompt waiting until the queue resumes.",
            attachments: [],
          },
          runtimeMode: "approval-required",
          interactionMode: "default",
          createdAt,
        });
        yield* Effect.promise(harness.drain);
        const thread = (yield* Effect.promise(harness.readModel)).threads[0]!;
        expect(thread.promptQueue).toMatchObject({
          enabled: false,
          pauseReason: { code: "stopped" },
          entries: [{ messageId: "waiting-after-idle-pause", state: "pending" }],
          handoff: null,
          awaitingTurnId: null,
        });
        expect(
          thread.activities.some((activity) => activity.kind === "provider.turn.interrupt.failed"),
        ).toBe(false);
        expect(harness.interruptTurn).not.toHaveBeenCalled();
        expect(harness.startSession).not.toHaveBeenCalled();
        expect(harness.sendTurn).not.toHaveBeenCalled();
      }),
  );

  it("reacts to thread.turn.interrupt-requested by calling provider interrupt", async () => {
    const harness = await createHarness();
    const now = "2026-01-01T00:00:00.000Z";

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.make("cmd-session-set"),
        threadId: ThreadId.make("thread-1"),
        session: {
          threadId: ThreadId.make("thread-1"),
          status: "running",
          providerName: "codex",
          runtimeMode: "approval-required",
          activeTurnId: asTurnId("turn-1"),
          lastError: null,
          updatedAt: now,
        },
        createdAt: now,
      }),
    );

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.interrupt",
        commandId: CommandId.make("cmd-turn-interrupt"),
        threadId: ThreadId.make("thread-1"),
        turnId: asTurnId("turn-1"),
        createdAt: now,
      }),
    );

    await waitFor(() => harness.interruptTurn.mock.calls.length === 1);
    expect(harness.interruptTurn.mock.calls[0]?.[0]).toEqual({
      threadId: "thread-1",
    });
  });

  effectIt.effect(
    "stops a running session and records the failure when provider interrupt fails",
    () =>
      Effect.gen(function* () {
        const harness = yield* Effect.promise(() =>
          createHarness({
            interruptTurnEffect: () =>
              Effect.fail(
                new ProviderAdapterRequestError({
                  provider: "codex",
                  method: "thread.interrupt",
                  detail: "provider session disappeared",
                }),
              ),
            stopSessionEffect: () =>
              Effect.fail(
                new ProviderAdapterRequestError({
                  provider: "codex",
                  method: "session.stop",
                  detail: "provider process already exited",
                }),
              ),
          }),
        );
        const now = "2026-01-01T00:00:00.000Z";

        yield* harness.engine.dispatch({
          type: "thread.session.set",
          commandId: CommandId.make("cmd-session-set-interrupt-failure"),
          threadId: ThreadId.make("thread-1"),
          session: {
            threadId: ThreadId.make("thread-1"),
            status: "running",
            providerName: "codex",
            runtimeMode: "approval-required",
            activeTurnId: asTurnId("turn-1"),
            lastError: null,
            updatedAt: now,
          },
          createdAt: now,
        });

        yield* harness.engine.dispatch({
          type: "thread.turn.interrupt",
          commandId: CommandId.make("cmd-turn-interrupt-provider-failure"),
          threadId: ThreadId.make("thread-1"),
          turnId: asTurnId("turn-1"),
          createdAt: now,
        });

        yield* Effect.promise(() =>
          waitFor(async () => {
            const thread = (await harness.readModel()).threads.find(
              (entry) => entry.id === ThreadId.make("thread-1"),
            );
            return thread?.session?.status === "stopped";
          }),
        );

        const thread = (yield* Effect.promise(() => harness.readModel())).threads.find(
          (entry) => entry.id === ThreadId.make("thread-1"),
        );
        expect(thread?.session).toMatchObject({
          status: "stopped",
          activeTurnId: null,
          lastError: "provider session disappeared",
        });
        expect(
          thread?.activities.find((activity) => activity.kind === "provider.turn.interrupt.failed"),
        ).toMatchObject({
          summary: "Provider turn interrupt failed",
          payload: { detail: "provider session disappeared" },
        });
        expect(harness.stopSession).toHaveBeenCalledWith({ threadId: ThreadId.make("thread-1") });
      }),
  );

  effectIt.effect("stops a starting session without a bound turn when interrupt fails", () =>
    Effect.gen(function* () {
      const harness = yield* Effect.promise(() =>
        createHarness({
          interruptTurnEffect: () =>
            Effect.fail(
              new ProviderAdapterRequestError({
                provider: "codex",
                method: "thread.interrupt",
                detail: "provider session disappeared",
              }),
            ),
        }),
      );
      const now = "2026-01-01T00:00:00.000Z";

      yield* harness.engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.make("cmd-session-set-interrupt-starting"),
        threadId: ThreadId.make("thread-1"),
        session: {
          threadId: ThreadId.make("thread-1"),
          status: "starting",
          providerName: "codex",
          runtimeMode: "approval-required",
          activeTurnId: null,
          lastError: null,
          updatedAt: now,
        },
        createdAt: now,
      });

      yield* harness.engine.dispatch({
        type: "thread.turn.interrupt",
        commandId: CommandId.make("cmd-turn-interrupt-starting-provider-failure"),
        threadId: ThreadId.make("thread-1"),
        createdAt: now,
      });

      yield* Effect.promise(() => harness.drain());

      const thread = (yield* Effect.promise(() => harness.readModel())).threads.find(
        (entry) => entry.id === ThreadId.make("thread-1"),
      );
      expect(thread?.session).toMatchObject({
        status: "stopped",
        activeTurnId: null,
        lastError: "provider session disappeared",
      });
      expect(harness.stopSession).toHaveBeenCalledWith({ threadId: ThreadId.make("thread-1") });
      expect(
        thread?.activities.find((activity) => activity.kind === "provider.turn.interrupt.failed"),
      ).toMatchObject({ payload: { detail: "provider session disappeared" } });
    }),
  );

  effectIt.effect("does not overwrite a session that became ready while an interrupt failed", () =>
    Effect.gen(function* () {
      const harness = yield* Effect.promise(() => createHarness());
      const now = "2026-01-01T00:00:00.000Z";
      const completedAt = "2026-01-01T00:00:01.000Z";

      yield* harness.engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.make("cmd-session-set-interrupt-race"),
        threadId: ThreadId.make("thread-1"),
        session: {
          threadId: ThreadId.make("thread-1"),
          status: "running",
          providerName: "codex",
          runtimeMode: "approval-required",
          activeTurnId: asTurnId("turn-1"),
          lastError: null,
          updatedAt: now,
        },
        createdAt: now,
      });

      harness.interruptTurn.mockImplementation(() =>
        harness.engine
          .dispatch({
            type: "thread.session.set",
            commandId: CommandId.make("cmd-session-set-natural-completion"),
            threadId: ThreadId.make("thread-1"),
            session: {
              threadId: ThreadId.make("thread-1"),
              status: "ready",
              providerName: "codex",
              runtimeMode: "approval-required",
              activeTurnId: null,
              lastError: null,
              updatedAt: completedAt,
            },
            createdAt: completedAt,
          })
          .pipe(
            Effect.catchCause((cause) => Effect.die(cause)),
            Effect.andThen(
              Effect.fail(
                new ProviderAdapterRequestError({
                  provider: "codex",
                  method: "thread.interrupt",
                  detail: "provider session disappeared",
                }),
              ),
            ),
          ),
      );

      yield* harness.engine.dispatch({
        type: "thread.turn.interrupt",
        commandId: CommandId.make("cmd-turn-interrupt-race"),
        threadId: ThreadId.make("thread-1"),
        turnId: asTurnId("turn-1"),
        createdAt: now,
      });

      yield* Effect.promise(() => harness.drain());

      const thread = (yield* Effect.promise(() => harness.readModel())).threads.find(
        (entry) => entry.id === ThreadId.make("thread-1"),
      );
      expect(thread?.session).toMatchObject({
        status: "ready",
        activeTurnId: null,
        lastError: null,
        updatedAt: completedAt,
      });
      expect(harness.stopSession).not.toHaveBeenCalled();
      expect(
        thread?.activities.some((activity) => activity.kind === "provider.turn.interrupt.failed"),
      ).toBe(false);
    }),
  );

  it("starts a fresh session when only projected session state exists", async () => {
    const harness = await createHarness();
    const now = "2026-01-01T00:00:00.000Z";

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.make("cmd-session-set-stale"),
        threadId: ThreadId.make("thread-1"),
        session: {
          threadId: ThreadId.make("thread-1"),
          status: "ready",
          providerName: "codex",
          runtimeMode: "approval-required",
          activeTurnId: null,
          lastError: null,
          updatedAt: now,
        },
        createdAt: now,
      }),
    );

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-turn-start-stale"),
        threadId: ThreadId.make("thread-1"),
        message: {
          messageId: asMessageId("user-message-stale"),
          role: "user",
          text: "resume codex",
          attachments: [],
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: now,
      }),
    );

    await waitFor(() => harness.startSession.mock.calls.length === 1);
    await waitFor(() => harness.sendTurn.mock.calls.length === 1);

    expect(harness.startSession.mock.calls[0]?.[1]).toMatchObject({
      threadId: ThreadId.make("thread-1"),
      modelSelection: {
        instanceId: ProviderInstanceId.make("codex"),
        model: "gpt-5-codex",
      },
      runtimeMode: "approval-required",
    });
    expect(harness.sendTurn.mock.calls[0]?.[0]).toMatchObject({
      threadId: ThreadId.make("thread-1"),
    });
  });

  it("rejects active runtime sessions that are missing provider instance ids", async () => {
    const harness = await createHarness();
    const now = "2026-01-01T00:00:00.000Z";

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.make("cmd-session-set-missing-instance"),
        threadId: ThreadId.make("thread-1"),
        session: {
          threadId: ThreadId.make("thread-1"),
          status: "ready",
          providerName: "codex",
          runtimeMode: "approval-required",
          activeTurnId: null,
          lastError: null,
          updatedAt: now,
        },
        createdAt: now,
      }),
    );
    harness.runtimeSessions.push({
      provider: ProviderDriverKind.make("codex"),
      status: "ready",
      runtimeMode: "approval-required",
      threadId: ThreadId.make("thread-1"),
      cwd: "/tmp/provider-project",
      resumeCursor: { opaque: "resume-without-instance" },
      createdAt: now,
      updatedAt: now,
    });

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-turn-start-missing-instance"),
        threadId: ThreadId.make("thread-1"),
        message: {
          messageId: asMessageId("user-message-missing-instance"),
          role: "user",
          text: "resume codex",
          attachments: [],
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: now,
      }),
    );

    await waitFor(async () => {
      const readModel = await harness.readModel();
      const thread = readModel.threads.find((entry) => entry.id === ThreadId.make("thread-1"));
      return (
        thread?.activities.some((activity) => activity.kind === "provider.turn.start.failed") ??
        false
      );
    });

    expect(harness.startSession.mock.calls.length).toBe(0);
    expect(harness.sendTurn.mock.calls.length).toBe(0);
    const readModel = await harness.readModel();
    const thread = readModel.threads.find((entry) => entry.id === ThreadId.make("thread-1"));
    expect(
      thread?.activities.find((activity) => activity.kind === "provider.turn.start.failed"),
    ).toMatchObject({
      payload: {
        detail: expect.stringContaining("without a provider instance id"),
      },
    });
  });

  it("forwards approval responses without reading unrelated message bodies", async () => {
    const harness = await createHarness({ unreadableHistory: true });
    const now = "2026-01-01T00:00:00.000Z";

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.make("cmd-session-set-for-approval"),
        threadId: ThreadId.make("thread-1"),
        session: {
          threadId: ThreadId.make("thread-1"),
          status: "running",
          providerName: "codex",
          runtimeMode: "approval-required",
          activeTurnId: null,
          lastError: null,
          updatedAt: now,
        },
        createdAt: now,
      }),
    );

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.approval.respond",
        commandId: CommandId.make("cmd-approval-respond"),
        threadId: ThreadId.make("thread-1"),
        requestId: asApprovalRequestId("approval-request-1"),
        decision: "accept",
        createdAt: now,
      }),
    );

    await harness.drain();
    expect(harness.respondToRequest.mock.calls[0]?.[0]).toEqual({
      threadId: "thread-1",
      requestId: "approval-request-1",
      decision: "accept",
    });
  });

  effectIt.effect(
    "routes a paired local approval through the owner's verified relay decision",
    () =>
      Effect.gen(function* () {
        const grantId = "issue-write-grant";
        const storedGrant = yield* encodeJson({
          authorization: "turn-token",
          relayUrl: "https://relay.test",
          claims: {
            ownerUserId: "authenticated-user",
            environmentId: "test",
            threadId: "thread-1",
            commandId: "issue-write-command",
            commandDigest: "a".repeat(64),
            expiresAt: 4102444800000,
            connections: { jira: "version-1" },
          },
        });
        const grants = new Map([
          [
            `issue-tracker-turn-${Buffer.from(grantId).toString("base64url")}`,
            new TextEncoder().encode(storedGrant),
          ],
        ]);
        const harness = yield* Effect.promise(() =>
          createHarness({
            unreadableHistory: true,
            personalGrants: grants,
            issueWriteDecision: "accept",
          }),
        );
        const now = "2026-01-01T00:00:00.000Z";
        const { requestId, deferred } = (yield* registerIssueWrite(
          "reactor-edit-1",
          ThreadId.make("thread-1"),
          "provider-session-1",
          "authenticated-user",
          EnvironmentId.make("test"),
          grantId,
        ))!;
        return yield* Effect.gen(function* () {
          yield* harness.engine.dispatch({
            type: "thread.approval.respond",
            commandId: CommandId.make("cmd-issue-edit-approval"),
            threadId: ThreadId.make("thread-1"),
            requestId,
            decision: "accept",
            createdAt: now,
          });
          yield* Effect.promise(() => harness.drain());
          expect(yield* Deferred.await(deferred)).toEqual({
            decision: "accept",
            actorUserId: "authenticated-user",
          });
          expect(harness.respondToRequest).not.toHaveBeenCalled();
        }).pipe(Effect.ensuring(releaseIssueWrite(requestId, deferred)));
      }),
  );

  it("marks a lost issue write approval as stale after a server restart", async () => {
    const harness = await createHarness();
    const requestId = asApprovalRequestId("issue-write:missing-operation");
    const now = "2026-01-01T00:00:00.000Z";
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.activity.append",
        commandId: CommandId.make("cmd-missing-issue-write-request"),
        threadId: ThreadId.make("thread-1"),
        activity: {
          id: EventId.make("missing-issue-write-request"),
          tone: "approval",
          kind: "approval.requested",
          summary: "Issue change approval requested",
          payload: { requestId, requestKind: "mcp-elicitation" },
          turnId: null,
          createdAt: now,
        },
        createdAt: now,
      }),
    );
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.approval.respond",
        commandId: CommandId.make("cmd-missing-issue-write-approval"),
        threadId: ThreadId.make("thread-1"),
        requestId,
        decision: "accept",
        createdAt: now,
      }),
    );
    await harness.drain();
    const thread = (await harness.readModel()).threads.find(
      (entry) => entry.id === ThreadId.make("thread-1"),
    );
    expect(thread?.activities).toContainEqual(
      expect.objectContaining({
        kind: "provider.approval.respond.failed",
        payload: expect.objectContaining({
          requestId: "issue-write:missing-operation",
          detail: expect.stringContaining("Stale pending approval request"),
        }),
      }),
    );
  });

  it("forwards user input answers without reading unrelated message bodies", async () => {
    const harness = await createHarness({ unreadableHistory: true });
    const now = "2026-01-01T00:00:00.000Z";

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.make("cmd-session-set-for-user-input"),
        threadId: ThreadId.make("thread-1"),
        session: {
          threadId: ThreadId.make("thread-1"),
          status: "running",
          providerName: "codex",
          runtimeMode: "approval-required",
          activeTurnId: null,
          lastError: null,
          updatedAt: now,
        },
        createdAt: now,
      }),
    );

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.activity.append",
        commandId: CommandId.make("input-requested"),
        threadId: ThreadId.make("thread-1"),
        createdAt: now,
        activity: {
          id: EventId.make("input-requested"),
          kind: "user-input.requested",
          tone: "info",
          summary: "Question",
          turnId: null,
          createdAt: now,
          payload: {
            requestId: "user-input-request-1",
            questions: [
              { id: "sandbox_mode", header: "Permissions", question: "Which mode?", options: [] },
            ],
          },
        },
      }),
    );

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.user-input.respond",
        commandId: CommandId.make("cmd-user-input-respond"),
        threadId: ThreadId.make("thread-1"),
        requestId: asApprovalRequestId("user-input-request-1"),
        answers: {
          sandbox_mode: "workspace-write",
        },
        createdAt: now,
      }),
    );

    await harness.drain();
    expect(harness.respondToUserInput.mock.calls[0]?.[0]).toEqual({
      threadId: "thread-1",
      requestId: "user-input-request-1",
      answers: {
        sandbox_mode: "workspace-write",
      },
    });
  });

  it("normalizes stale Codex approval callbacks without faking approval resolution", async () => {
    const harness = await createHarness();
    const now = "2026-01-01T00:00:00.000Z";
    harness.respondToRequest.mockImplementation(() =>
      Effect.fail(
        new ProviderAdapterRequestError({
          provider: ProviderDriverKind.make("codex"),
          method: "item/requestApproval/decision",
          detail: "Unknown pending Codex approval request: approval-request-1",
        }),
      ),
    );

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.make("cmd-session-set-for-approval-error"),
        threadId: ThreadId.make("thread-1"),
        session: {
          threadId: ThreadId.make("thread-1"),
          status: "running",
          providerName: "codex",
          runtimeMode: "approval-required",
          activeTurnId: null,
          lastError: null,
          updatedAt: now,
        },
        createdAt: now,
      }),
    );

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.activity.append",
        commandId: CommandId.make("cmd-approval-requested"),
        threadId: ThreadId.make("thread-1"),
        activity: {
          id: EventId.make("activity-approval-requested"),
          tone: "approval",
          kind: "approval.requested",
          summary: "Command approval requested",
          payload: {
            requestId: "approval-request-1",
            requestKind: "command",
          },
          turnId: null,
          createdAt: now,
        },
        createdAt: now,
      }),
    );

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.approval.respond",
        commandId: CommandId.make("cmd-approval-respond-stale"),
        threadId: ThreadId.make("thread-1"),
        requestId: asApprovalRequestId("approval-request-1"),
        decision: "acceptForSession",
        createdAt: now,
      }),
    );

    await waitFor(async () => {
      const readModel = await harness.readModel();
      const thread = readModel.threads.find((entry) => entry.id === ThreadId.make("thread-1"));
      if (!thread) return false;
      return thread.activities.some(
        (activity) => activity.kind === "provider.approval.respond.failed",
      );
    });

    const readModel = await harness.readModel();
    const thread = readModel.threads.find((entry) => entry.id === ThreadId.make("thread-1"));
    expect(thread).toBeDefined();

    const failureActivity = thread?.activities.find(
      (activity) => activity.kind === "provider.approval.respond.failed",
    );
    expect(failureActivity).toBeDefined();
    expect(failureActivity?.payload).toMatchObject({
      requestId: "approval-request-1",
      detail: expect.stringContaining("Stale pending approval request: approval-request-1"),
    });

    const resolvedActivity = thread?.activities.find(
      (activity) =>
        activity.kind === "approval.resolved" &&
        typeof activity.payload === "object" &&
        activity.payload !== null &&
        (activity.payload as Record<string, unknown>).requestId === "approval-request-1",
    );
    expect(resolvedActivity).toBeUndefined();
  });

  effectIt.effect("surfaces non-resumable provider user-input callbacks as stale failures", () =>
    Effect.gen(function* () {
      const harness = yield* Effect.promise(() => createHarness());
      const now = "2026-01-01T00:00:00.000Z";
      harness.respondToUserInput.mockImplementation(() =>
        Effect.fail(
          new ProviderAdapterRequestError({
            provider: ProviderDriverKind.make("claudeAgent"),
            method: "item/tool/respondToUserInput",
            detail: "Unknown pending Codex user input request: user-input-request-1",
          }),
        ),
      );

      yield* harness.engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.make("cmd-session-set-for-user-input-error"),
        threadId: ThreadId.make("thread-1"),
        session: {
          threadId: ThreadId.make("thread-1"),
          status: "running",
          providerName: "claudeAgent",
          runtimeMode: "approval-required",
          activeTurnId: null,
          lastError: null,
          updatedAt: now,
        },
        createdAt: now,
      });

      yield* harness.engine.dispatch({
        type: "thread.activity.append",
        commandId: CommandId.make("cmd-user-input-requested"),
        threadId: ThreadId.make("thread-1"),
        activity: {
          id: EventId.make("activity-user-input-requested"),
          tone: "info",
          kind: "user-input.requested",
          summary: "User input requested",
          payload: {
            requestId: "user-input-request-1",
            questions: [
              {
                id: "sandbox_mode",
                header: "Sandbox",
                question: "Which mode should be used?",
                options: [
                  {
                    label: "workspace-write",
                    description: "Allow workspace writes only",
                  },
                ],
              },
            ],
          },
          turnId: null,
          createdAt: now,
        },
        createdAt: now,
      });

      yield* harness.engine.dispatch({
        type: "thread.user-input.respond",
        commandId: CommandId.make("cmd-user-input-respond-stale"),
        threadId: ThreadId.make("thread-1"),
        requestId: asApprovalRequestId("user-input-request-1"),
        answers: {
          sandbox_mode: "workspace-write",
        },
        createdAt: now,
      });

      yield* Effect.promise(() => harness.drain());

      const readModel = yield* Effect.promise(() => harness.readModel());
      const thread = readModel.threads.find((entry) => entry.id === ThreadId.make("thread-1"));
      expect(thread).toBeDefined();

      const failureActivity = thread?.activities.find(
        (activity) => activity.kind === "provider.user-input.respond.failed",
      );
      expect(failureActivity).toBeDefined();
      expect(failureActivity?.payload).toMatchObject({
        requestId: "user-input-request-1",
        detail: expect.stringContaining("Stale pending user-input request: user-input-request-1"),
      });

      const resolvedActivity = thread?.activities.find(
        (activity) =>
          activity.kind === "user-input.resolved" &&
          typeof activity.payload === "object" &&
          activity.payload !== null &&
          (activity.payload as Record<string, unknown>).requestId === "user-input-request-1",
      );
      expect(resolvedActivity).toBeUndefined();
    }),
  );

  effectIt.effect("stops a provider session without reading unrelated message bodies", () =>
    Effect.gen(function* () {
      const harness = yield* Effect.promise(() => createHarness({ unreadableHistory: true }));
      const now = "2026-01-01T00:00:00.000Z";

      yield* harness.engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.make("cmd-session-set-for-stop"),
        threadId: ThreadId.make("thread-1"),
        session: {
          threadId: ThreadId.make("thread-1"),
          status: "ready",
          providerName: "codex",
          providerInstanceId: ProviderInstanceId.make("codex_work"),
          runtimeMode: "approval-required",
          activeTurnId: null,
          lastError: null,
          updatedAt: now,
        },
        createdAt: now,
      });

      yield* harness.engine.dispatch({
        type: "thread.session.stop",
        commandId: CommandId.make("cmd-session-stop"),
        threadId: ThreadId.make("thread-1"),
        createdAt: now,
      });

      yield* Effect.promise(() => harness.drain());
      expect(harness.stopSession).toHaveBeenCalledWith({ threadId: ThreadId.make("thread-1") });
      const thread = yield* harness.snapshotQuery
        .getThreadShellById(ThreadId.make("thread-1"))
        .pipe(Effect.map(Option.getOrThrow));
      expect(thread.session).not.toBeNull();
      expect(thread.session?.status).toBe("stopped");
      expect(thread.session?.threadId).toBe("thread-1");
      expect(thread.session?.providerInstanceId).toBe(ProviderInstanceId.make("codex_work"));
      expect(thread.session?.activeTurnId).toBeNull();
    }),
  );

  effectIt.effect("correlates a failed stop and executes one fresh stop after receipt replay", () =>
    Effect.gen(function* () {
      let failStop = true;
      const harness = yield* Effect.promise(() =>
        createHarness({
          stopSessionEffect: () =>
            failStop
              ? Effect.fail(
                  new ProviderAdapterRequestError({
                    provider: "codex",
                    method: "session.stop",
                    detail: "Stop failed",
                  }),
                )
              : Effect.void,
        }),
      );
      const now = "2026-10-08T12:00:00.000Z";
      const threadId = ThreadId.make("thread-1");
      yield* harness.engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.make("session-before-failed-stop"),
        threadId,
        createdAt: now,
        session: {
          threadId,
          status: "ready",
          providerName: "codex",
          runtimeMode: "approval-required",
          activeTurnId: null,
          lastError: null,
          updatedAt: now,
        },
      });
      const stop = {
        type: "thread.session.stop" as const,
        commandId: CommandId.make("failed-stop-attempt"),
        threadId,
        createdAt: now,
      };
      yield* harness.engine.dispatch(stop);
      yield* Effect.promise(() => harness.drain());
      const failed = (yield* Effect.promise(() => harness.readModel())).threads.find(
        (thread) => thread.id === threadId,
      )!;
      expect(
        failed.activities.find((activity) => activity.kind === "provider.session.stop.failed"),
      ).toMatchObject({ payload: { stopCommandId: stop.commandId } });
      expect(failed.session?.status).toBe("ready");
      yield* harness.engine.dispatch(stop);
      yield* Effect.promise(() => harness.drain());
      expect(harness.stopSession).toHaveBeenCalledTimes(1);
      failStop = false;
      yield* harness.engine.dispatch({
        ...stop,
        commandId: CommandId.make("retried-stop-attempt"),
      });
      yield* Effect.promise(() => harness.drain());
      expect(harness.stopSession).toHaveBeenCalledTimes(2);
      expect(
        (yield* Effect.promise(() => harness.readModel())).threads.find(
          (thread) => thread.id === threadId,
        )?.session?.status,
      ).toBe("stopped");
    }),
  );

  effectIt.effect("stops a ready provider session after automatic settlement", () =>
    Effect.gen(function* () {
      const sessionStopped = yield* Deferred.make<void>();
      const harness = yield* Effect.promise(() =>
        createHarness({
          stopSessionEffect: () => Deferred.succeed(sessionStopped, undefined).pipe(Effect.asVoid),
        }),
      );
      const now = "2026-01-01T00:00:00.000Z";

      yield* harness.engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.make("cmd-session-set-for-auto-settle"),
        threadId: ThreadId.make("thread-1"),
        session: {
          threadId: ThreadId.make("thread-1"),
          status: "ready",
          providerName: "codex",
          providerInstanceId: ProviderInstanceId.make("codex_work"),
          runtimeMode: "approval-required",
          activeTurnId: null,
          lastError: null,
          updatedAt: now,
        },
        createdAt: now,
      });
      const beforeSettlement = yield* Effect.promise(() => harness.readModel());

      yield* harness.engine.dispatch({
        type: "thread.auto-settle",
        commandId: CommandId.make("cmd-auto-settle-with-session"),
        threadId: ThreadId.make("thread-1"),
        snapshotSequence: beforeSettlement.snapshotSequence,
        settledAt: now,
      });

      yield* Deferred.await(sessionStopped);
      yield* Effect.promise(() => harness.drain());
      const readModel = yield* Effect.promise(() => harness.readModel());
      const thread = readModel.threads.find((entry) => entry.id === ThreadId.make("thread-1"));
      expect(thread?.settledOverride).toBe("settled");
      expect(thread?.session?.status).toBe("stopped");
      expect(thread?.session?.providerInstanceId).toBe(ProviderInstanceId.make("codex_work"));
    }),
  );
  effectIt.effect.each(["continue", "stop"] as const)(
    "queued startup waits for cleanup and respects %s",
    (action) =>
      Effect.gen(function* () {
        const attempting = yield* Deferred.make<void>();
        const held = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        const admitted = yield* Deferred.make<void>();
        const finishTurn = yield* Deferred.make<void>();
        const steered = yield* Deferred.make<void>();
        yield* Effect.addFinalizer(() =>
          Effect.all([
            Deferred.succeed(release, undefined),
            Deferred.succeed(finishTurn, undefined),
          ]),
        );
        const harness = yield* Effect.promise(() =>
          createHarness({
            sendTurnEffect: (input, callbacks) =>
              Effect.gen(function* () {
                const result = { threadId: input.threadId, turnId: TurnId.make("lease-turn") };
                yield* callbacks!.beforeDispatch ?? Effect.void;
                yield* callbacks!.onAdmitted(result, "provider-ack");
                if (input.delivery?.mode === "steer") yield* Deferred.succeed(steered, undefined);
                else {
                  yield* Deferred.succeed(admitted, undefined);
                  yield* Deferred.await(finishTurn);
                }
                return result;
              }),
          }),
        );
        const threadId = ThreadId.make("thread-1");
        const cwd = NodePath.join(harness.stateDir, "worktree");
        yield* Effect.sync(() => NodeFS.mkdirSync(cwd));
        yield* harness.engine.dispatch({
          type: "thread.meta.update",
          commandId: CommandId.make("worktree"),
          threadId,
          branch: "feature/test",
          worktreePath: cwd,
        });
        const originalLease = WorkspaceLease.withWorkspaceLease;
        const owner = yield* originalLease(
          cwd,
          Deferred.succeed(held, undefined).pipe(Effect.andThen(Deferred.await(release))),
        ).pipe(Effect.forkScoped);
        yield* Deferred.await(held);
        const observeLease = <A, E, R>(path: string, effect: Effect.Effect<A, E, R>) =>
          Deferred.succeed(attempting, undefined).pipe(Effect.andThen(originalLease(path, effect)));
        const spy = vi.spyOn(WorkspaceLease, "withWorkspaceLease").mockImplementation(observeLease);
        yield* Effect.addFinalizer(() => Effect.sync(() => spy.mockRestore()));
        const createdAt = "2026-01-01T00:00:00Z";
        const enqueue = (id: string) =>
          harness.engine.dispatch({
            type: "thread.prompt.enqueue",
            commandId: CommandId.make(id),
            threadId,
            message: { messageId: MessageId.make(id), text: "work", attachments: [] },
            runtimeMode: "approval-required",
            interactionMode: "default",
            createdAt,
          });
        yield* enqueue("queued");
        yield* Deferred.await(attempting);
        expect(harness.startSession).not.toHaveBeenCalled();
        expect(harness.sendTurn).not.toHaveBeenCalled();
        if (action === "stop") {
          const events = yield* harness.engine.subscribeDomainEvents;
          const released = yield* events.pipe(
            Stream.filter(
              (event) =>
                event.type === "thread.prompt-queue-changed" &&
                event.payload.entry?.messageId === "queued" &&
                event.payload.entry.state === "pending",
            ),
            Stream.take(1),
            Stream.runDrain,
            Effect.forkScoped({ startImmediately: true }),
          );
          yield* harness.engine.dispatch({
            type: "thread.queue.pause",
            commandId: CommandId.make("stop-before-start"),
            threadId,
            createdAt,
          });
          yield* Deferred.succeed(release, undefined);
          yield* Fiber.join(owner);
          yield* Fiber.join(released);
          expect(harness.startSession).not.toHaveBeenCalled();
          expect(harness.sendTurn).not.toHaveBeenCalled();
          return;
        }
        yield* Deferred.succeed(release, undefined);
        yield* Fiber.join(owner);
        yield* Deferred.await(admitted);
        yield* harness.engine.dispatch({
          type: "thread.session.set",
          commandId: CommandId.make("running"),
          threadId,
          createdAt,
          session: {
            threadId,
            status: "running",
            activeTurnId: TurnId.make("lease-turn"),
            providerName: "codex",
            providerInstanceId: ProviderInstanceId.make("codex"),
            runtimeMode: "approval-required",
            lastError: null,
            updatedAt: createdAt,
          },
        });
        yield* enqueue("steer");
        yield* harness.engine.dispatch({
          type: "thread.prompt.steer",
          commandId: CommandId.make("steer-now"),
          threadId,
          messageId: MessageId.make("steer"),
          expectedRevision: 1,
          expectedTurnId: TurnId.make("lease-turn"),
          createdAt,
        });
        yield* Deferred.await(steered);
        expect(harness.sendTurn).toHaveBeenCalledTimes(2);
        yield* Deferred.succeed(finishTurn, undefined);
      }),
  );
  effectIt.effect("late known failure preserves the successor session", () =>
    Effect.gen(function* () {
      const firstAdmitted = yield* Deferred.make<void>();
      const secondAdmitted = yield* Deferred.make<void>();
      const rejectFirst = yield* Deferred.make<void>();
      let calls = 0;
      const harness = yield* Effect.promise(() =>
        createHarness({
          sendTurnEffect: (input, callbacks) =>
            Effect.gen(function* () {
              const index = ++calls;
              const result = { threadId: input.threadId, turnId: TurnId.make(`late-${index}`) };
              yield* callbacks!.onAdmitted(result, "provider-ack");
              yield* Deferred.succeed(index === 1 ? firstAdmitted : secondAdmitted, undefined);
              if (index === 1) {
                yield* Deferred.await(rejectFirst);
                return yield* new ProviderAdapterRequestError({
                  provider: "codex",
                  method: "turn.start",
                  detail: "late error for failed first turn",
                });
              }
              return result;
            }),
        }),
      );
      const threadId = ThreadId.make("thread-1");
      const createdAt = "2026-01-01T00:00:00Z";
      const enqueue = (id: string) =>
        harness.engine.dispatch({
          type: "thread.prompt.enqueue",
          commandId: CommandId.make(id),
          threadId,
          message: { messageId: MessageId.make(id), text: id, attachments: [] },
          runtimeMode: "approval-required",
          interactionMode: "default",
          createdAt,
        });
      yield* enqueue("first");
      yield* Deferred.await(firstAdmitted);
      yield* enqueue("second");
      yield* harness.emitRuntime({
        type: "turn.completed",
        eventId: EventId.make("first-failed"),
        provider: ProviderDriverKind.make("codex"),
        threadId,
        turnId: TurnId.make("late-1"),
        createdAt,
        payload: { state: "failed" },
      });
      const setSession = (status: "ready" | "running", activeTurnId: TurnId | null) =>
        harness.engine.dispatch({
          type: "thread.session.set",
          commandId: CommandId.make(`session:${status}`),
          threadId,
          createdAt,
          session: {
            threadId,
            status,
            activeTurnId,
            providerName: "codex",
            providerInstanceId: ProviderInstanceId.make("codex"),
            runtimeMode: "approval-required",
            lastError: null,
            updatedAt: createdAt,
          },
        });
      yield* setSession("ready", null);
      yield* harness.engine.dispatch({
        type: "thread.queue.finalize",
        commandId: CommandId.make("finalize-first"),
        threadId,
        turnId: TurnId.make("late-1"),
        outcome: "failed",
        checkpoint: "ready",
        createdAt,
      });
      const first = (yield* Effect.promise(harness.readModel)).threads[0]!;
      yield* harness.engine.dispatch({
        type: "thread.queue.resume",
        commandId: CommandId.make("resume"),
        threadId,
        expectedRevision: first.promptQueue!.revision,
        createdAt,
      });
      yield* Deferred.await(secondAdmitted);
      yield* setSession("running", TurnId.make("late-2"));
      const events = yield* harness.engine.subscribeDomainEvents;
      const reported = yield* events.pipe(
        Stream.filter(
          (event) =>
            event.type === "thread.activity-appended" &&
            event.payload.activity.summary === "The provider turn failed",
        ),
        Stream.take(1),
        Stream.runDrain,
        Effect.forkScoped({ startImmediately: true }),
      );
      yield* Deferred.succeed(rejectFirst, undefined);
      yield* Fiber.join(reported);
      const current = (yield* Effect.promise(harness.readModel)).threads[0]!;
      expect(current.session?.activeTurnId).toBe("late-2");
      expect(current.session?.status).toBe("running");
    }),
  );

  effectIt.effect(
    "workflow progress identifies a real queued provider rejection and ignores an older prompt's failure",
    () =>
      Effect.gen(function* () {
        const harness = yield* Effect.promise(() => createHarness());
        const threadId = ThreadId.make("thread-1");
        const createdAt = "2026-01-01T00:00:00.000Z";
        const messageId = MessageId.make("workflow:boundary:step:second:0:prompt");
        yield* harness.engine.dispatch({
          type: "thread.session.set",
          commandId: CommandId.make("workflow-boundary-session"),
          threadId,
          createdAt,
          session: {
            threadId,
            status: "stopped",
            providerName: "codex",
            providerInstanceId: ProviderInstanceId.make("codex"),
            runtimeMode: "approval-required",
            activeTurnId: null,
            lastError: null,
            updatedAt: createdAt,
          },
        });
        const events = yield* harness.engine.subscribeDomainEvents;
        const rejection = yield* events.pipe(
          Stream.filter(
            (event) =>
              event.type === "thread.prompt-queue-changed" &&
              event.payload.control?.pauseReason?.messageId === messageId,
          ),
          Stream.take(1),
          Stream.runDrain,
          Effect.forkScoped({ startImmediately: true }),
        );
        yield* harness.engine.dispatch({
          type: "thread.prompt.enqueue",
          commandId: CommandId.make("workflow-boundary-enqueue"),
          threadId,
          message: { messageId, text: "Continue with Claude", attachments: [] },
          modelSelection: {
            instanceId: ProviderInstanceId.make("claudeAgent"),
            model: "claude-opus-4-6",
          },
          runtimeMode: "approval-required",
          interactionMode: "default",
          createdAt,
        });
        yield* Fiber.join(rejection);
        yield* Effect.promise(() => harness.drain());
        const snapshot = yield* Effect.promise(() => harness.readModel());
        const thread = snapshot.threads.find((thread) => thread.id === threadId)!;
        const checkpoint = {
          checkpointId: "previous",
          turnId: "previous-turn",
          checkpointRef: "refs/t3/previous",
          checkpointTurnCount: 1,
        };
        const run = yield* decodeWorkflowRun({
          jobId: "boundary",
          userId: "user",
          repositoryCanonicalKey: "github.com/acme/repo",
          instruction: "Work",
          modelSelection: { instanceId: "claudeAgent", model: "claude-opus-4-6" },
          baseBranch: "main",
          baseSha: "base",
          createdAt,
          promptDispatched: true,
          executionReserved: true,
          worktreePath: null,
          preparedHead: null,
          approvedBy: null,
          runtime: { kind: "machine", environmentId: "env", projectId: "project-1" },
          providerContinuation: { driver: "codex", continuationKey: "codex-home" },
          sequence: {
            cursor: 1,
            generation: 0,
            started: true,
            stepStartedAt: createdAt,
            completed: [{ stepId: "first", generation: 0, checkpoint, head: "base" }],
            responses: [],
            feedback: null,
          },
          workflow: {
            workflowId: "workflow",
            organizationId: "org",
            repositoryId: "repo",
            revision: 1,
            archived: false,
            createdAt,
            updatedAt: createdAt,
            definition: {
              name: "Workflow",
              target: { kind: "machine", environmentId: "env", projectId: "project-1" },
              steps: [
                {
                  id: "first",
                  kind: "agent",
                  title: "First",
                  instruction: "Work",
                  modelSelection: { instanceId: "codex", model: "gpt-test" },
                },
                {
                  id: "second",
                  kind: "agent",
                  title: "Second",
                  instruction: "Continue",
                  modelSelection: { instanceId: "claudeAgent", model: "claude-opus-4-6" },
                },
              ],
            },
          },
          progress: { revision: 2, status: "preparing", threadId, detail: null, checkpoint: null },
        });
        const paused = reconcileWorkflowRun(run, thread);
        expect(paused.progress.status).toBe("paused");
        expect(paused.progress.detail).toContain("cannot switch to 'claudeAgent'");
        expect(paused.executionReserved).toBe(true);
        expect(paused.progress.retryablePreparation).toBe(false);
        expect(harness.sendTurn).not.toHaveBeenCalled();
        const stale = {
          ...thread,
          promptQueue: {
            ...thread.promptQueue!,
            pauseReason: {
              ...thread.promptQueue!.pauseReason!,
              messageId: MessageId.make("older-workflow-prompt"),
            },
          },
        };
        expect(reconcileWorkflowRun(run, stale).progress.status).toBe("preparing");
      }),
  );

  const continuityQueueAdapter = Effect.fnUntraced(function* (
    instanceId: ProviderInstanceId,
    beforeAdmission: Effect.Effect<void> = Effect.void,
    beforeStop: Effect.Effect<void, ProviderAdapterRequestError> = Effect.void,
  ) {
    const sessions = new Map<ThreadId, ProviderSession>();
    const closing = new Set<ThreadId>();
    const events = yield* PubSub.unbounded<ProviderRuntimeEvent>();
    const subscribed = Deferred.makeUnsafe<void>();
    const stopped = new Set<ThreadId>();
    const nativePrompts: Array<string | undefined> = [];
    const starts: Array<unknown> = [];
    let turns = 0;
    const adapter: ProviderAdapterShape<ProviderAdapterError> = {
      provider: ProviderDriverKind.make("codex"),
      capabilities: { sessionModelSwitch: "in-session" },
      startSession: (input, options) =>
        (
          options?.beforeStart?.(`queue-fixture-${instanceId}-${starts.length}`) ?? Effect.void
        ).pipe(
          Effect.andThen(
            Effect.sync(() => {
              starts.push(input.resumeCursor);
              stopped.delete(input.threadId);
              closing.delete(input.threadId);
              const session: ProviderSession = {
                threadId: input.threadId,
                provider: ProviderDriverKind.make("codex"),
                providerInstanceId: instanceId,
                status: "ready",
                runtimeMode: input.runtimeMode,
                cwd: input.cwd,
                model: input.modelSelection?.model,
                createdAt: "2026-10-12T10:00:00.000Z",
                updatedAt: "2026-10-12T10:00:00.000Z",
                resumeCursor: input.resumeCursor ?? { opaque: `${instanceId}:native-original` },
              };
              sessions.set(input.threadId, session);
              return session;
            }),
          ),
        ),
      sendTurn: (
        input: Parameters<ProviderAdapterShape<ProviderAdapterError>["sendTurn"]>[0],
        hooks?: ProviderSendTurnCallbacks,
      ): Effect.Effect<ProviderTurnStartResult, ProviderAdapterError> =>
        Effect.gen(function* () {
          yield* beforeAdmission;
          yield* hooks?.beforeDispatch ?? Effect.void;
          nativePrompts.push(input.input);
          const result = {
            threadId: input.threadId,
            turnId: TurnId.make(`native-${instanceId}-${++turns}`),
          };
          yield* hooks?.onAdmitted(result, "harness-dispatch") ?? Effect.void;
          return result;
        }),
      stopSession: (id) =>
        Effect.sync(() => closing.add(id)).pipe(
          Effect.andThen(beforeStop),
          Effect.andThen(
            Effect.sync(() => {
              sessions.delete(id);
              stopped.add(id);
            }),
          ),
        ),
      isSessionStopConfirmed: (id) => Effect.sync(() => stopped.has(id)),
      getSessionRuntimeEpisode: (id) =>
        Effect.sync(() =>
          sessions.has(id) ? `queue-fixture-${instanceId}-${starts.length - 1}` : undefined,
        ),
      hasSession: (id) => Effect.sync(() => sessions.has(id) && !closing.has(id)),
      listSessions: () =>
        Effect.sync(() =>
          [...sessions.values()].filter((session) => !closing.has(session.threadId)),
        ),
      stopAll: () =>
        Effect.sync(() => {
          for (const id of sessions.keys()) stopped.add(id);
          sessions.clear();
        }),
      interruptTurn: () => Effect.void,
      respondToRequest: () => Effect.void,
      respondToUserInput: () => Effect.void,
      readThread: (threadId) => Effect.succeed({ threadId, turns: [] }),
      rollbackThread: (threadId) => Effect.succeed({ threadId, turns: [] }),
      streamEvents: Stream.unwrap(
        PubSub.subscribe(events).pipe(
          Effect.tap(() => Deferred.succeed(subscribed, undefined)),
          Effect.map(Stream.fromSubscription),
        ),
      ),
    };
    return {
      adapter,
      starts,
      nativePrompts,
      subscribed,
      emit: (event: ProviderRuntimeEvent) => PubSub.publish(events, event),
    };
  });
  const continuityQueueRun = (id: string) =>
    decodeContinuityWorkflowRun({
      jobId: id,
      userId: "user",
      repositoryCanonicalKey: "github.com/acme/repo",
      instruction: "Work",
      modelSelection: { instanceId: "codex", model: "gpt-test" },
      providerContinuation: { driver: "codex", continuationKey: "codex:shared-queue-home" },
      baseBranch: "main",
      baseSha: "base",
      createdAt: "2026-10-12T10:00:00.000Z",
      promptDispatched: true,
      executionReserved: true,
      worktreePath: null,
      preparedHead: null,
      approvedBy: null,
      runtime: { kind: "machine", environmentId: "env", projectId: "project-1" },
      workflow: {
        workflowId: "workflow",
        organizationId: "org",
        repositoryId: "repo",
        revision: 1,
        archived: false,
        createdAt: "2026-10-12T10:00:00.000Z",
        updatedAt: "2026-10-12T10:00:00.000Z",
        definition: {
          name: "Workflow",
          target: { kind: "machine", environmentId: "env", projectId: "project-1" },
          steps: [
            {
              id: "first",
              kind: "agent",
              title: "First",
              instruction: "Work",
              modelSelection: null,
            },
            { id: "review", kind: "review", title: "Review", role: "maintainer" },
            {
              id: "second",
              kind: "agent",
              title: "Second",
              instruction: "Continue",
              modelSelection: { instanceId: "codex_peer", model: "gpt-other" },
            },
          ],
        },
      },
      progress: {
        revision: 1,
        status: "preparing",
        threadId: "thread-1",
        detail: null,
        checkpoint: null,
      },
    });
  function queueRegistry(
    entries: Map<
      ProviderInstanceId,
      { adapter: ProviderAdapterShape<ProviderAdapterError>; key: string }
    >,
  ) {
    return withResolvedInstance({
      getByInstance: (id) =>
        entries.has(id)
          ? Effect.succeed(entries.get(id)!.adapter)
          : Effect.fail(new ProviderUnsupportedError({ provider: id })),
      getInstanceInfo: (id) =>
        Effect.sync(() => {
          const entry = entries.get(id)!;
          return {
            instanceId: id,
            driverKind: ProviderDriverKind.make("codex"),
            displayName: undefined,
            enabled: true,
            continuationIdentity: {
              driverKind: ProviderDriverKind.make("codex"),
              continuationKey: entry.key,
            },
          };
        }),
      listInstances: () => Effect.sync(() => [...entries.keys()]),
      subscribeChanges: Effect.flatMap(PubSub.unbounded<void>(), (pubsub) =>
        PubSub.subscribe(pubsub),
      ),
    });
  }
  const enqueueContinuity = (
    harness: Awaited<ReturnType<typeof createHarness>>,
    id: string,
    selection?: ModelSelection,
  ) =>
    harness.engine.dispatch({
      type: "thread.prompt.enqueue",
      commandId: CommandId.make(`${id}:enqueue`),
      threadId: ThreadId.make("thread-1"),
      message: { messageId: MessageId.make(id), text: "Continue workflow", attachments: [] },
      ...(selection ? { modelSelection: selection } : {}),
      runtimeMode: "approval-required",
      interactionMode: "default",
      createdAt: "2026-10-12T10:00:00.000Z",
    });
  effectIt.effect.each(["approval", "user-input"] as const)(
    "admits a finished-workflow %s response under the authenticated relay command",
    (kind) =>
      Effect.gen(function* () {
        const template = continuityQueueRun(`follow-up-${kind}`);
        const threadId = ThreadId.make(`workflow:${template.jobId}`);
        const commandId = CommandId.make(`follow-up-${kind}-command`);
        const requestId = ApprovalRequestId.make(`follow-up-${kind}-request`);
        const instanceId = template.modelSelection.instanceId;
        const original = yield* continuityQueueAdapter(instanceId);
        const respond = vi.fn(() => Effect.void);
        const harness = yield* Effect.promise(() =>
          createHarness({
            threadId,
            workflowGuest: true,
            threadModelSelection: template.modelSelection,
            workflowVmAuthority: {
              admit: (work) =>
                work.workId !== `provider:${kind}:${requestId}` ||
                (work.followUpUserId === "authenticated-maintainer" &&
                  work.followUpCommandId === commandId &&
                  work.generation === 1)
                  ? Effect.succeed({ newlyAdmitted: true, completed: false })
                  : Effect.fail(
                      new ThreadExecutionRelayError({
                        threadId,
                        operation: "admit",
                        detail: "The finished workflow has released execution.",
                      }),
                    ),
              complete: () => Effect.void,
            },
            adapterRegistry: queueRegistry(
              new Map([
                [
                  instanceId,
                  {
                    adapter: {
                      ...original.adapter,
                      respondToRequest: respond,
                      respondToUserInput: respond,
                    },
                    key: "codex:shared-queue-home",
                  },
                ],
              ]),
            ),
          }),
        );
        const environmentId = EnvironmentId.make("workflow-vm");
        yield* harness.sql`INSERT INTO thread_execution_fences
          (thread_id, relay_url, environment_id, project_id, generation, operation_id, phase)
          VALUES (${threadId}, 'https://relay.example', ${environmentId}, 'project-1', 1, 'operation', 'active')`;
        yield* harness.providerService.startSession(threadId, {
          threadId,
          providerInstanceId: instanceId,
          runtimeMode: "approval-required",
        });
        const createdAt = template.createdAt;
        yield* harness.engine.dispatch({
          type: "thread.session.set",
          commandId: CommandId.make("follow-up-session"),
          threadId,
          session: {
            threadId,
            status: "running",
            providerName: "codex",
            providerInstanceId: instanceId,
            runtimeMode: "approval-required",
            activeTurnId: null,
            lastError: null,
            updatedAt: createdAt,
          },
          createdAt,
        });
        if (kind === "user-input")
          yield* harness.engine.dispatch({
            type: "thread.activity.append",
            commandId: CommandId.make("follow-up-question"),
            threadId,
            activity: {
              id: EventId.make("follow-up-question"),
              kind: "user-input.requested",
              tone: "info",
              summary: "Question",
              turnId: null,
              createdAt,
              payload: {
                requestId,
                questions: [{ id: "context", header: "Context", question: "More?", options: [] }],
              },
            },
            createdAt,
          });
        const command = {
          threadId,
          commandId,
          requestId,
          createdAt,
          ...(kind === "approval"
            ? { type: "thread.approval.respond" as const, decision: "accept" as const }
            : { type: "thread.user-input.respond" as const, answers: { context: "Yes" } }),
        };
        const inboxEntry = yield* encodeJson({
          threadId,
          commandId,
          position: 1,
          acceptedGeneration: 1,
          actor: { userId: "authenticated-maintainer", displayName: null, imageUrl: null },
          receipt: null,
          command,
        });
        const normalized = yield* encodeRelayCommand(command);
        yield* harness.sql`INSERT INTO thread_relay_command_deliveries
          (command_id,thread_id,generation,position,entry_json,normalized_json)
          VALUES (${commandId},${threadId},1,1,${inboxEntry},${normalized})`;
        yield* harness.engine.dispatch(command);
        yield* Effect.promise(harness.drain);
        expect(respond.mock.calls).toEqual([
          [threadId, requestId, kind === "approval" ? "accept" : { context: "Yes" }],
        ]);
      }),
  );

  effectIt.effect.each([
    { kind: "approval", outcome: "recovered" },
    { kind: "user-input", outcome: "recovered" },
    { kind: "approval", outcome: "runtime stopped" },
  ] as const)(
    "retries a workflow VM supervisor $kind through the original execution fence: $outcome",
    ({ kind, outcome }) =>
      Effect.gen(function* () {
        const requestId = ApprovalRequestId.make(`supervisor-${kind}`);
        const workId = `provider:${kind}:${requestId}`;
        const template = continuityQueueRun(`supervisor-${kind}`);
        const threadId = ThreadId.make(`workflow:${template.jobId}`);
        const instanceId = template.modelSelection.instanceId;
        const original = yield* continuityQueueAdapter(instanceId);
        const response = vi.fn();
        const delivered = yield* Deferred.make<void>();
        const retryRequested = yield* Deferred.make<void>();
        const releaseGrant = yield* Deferred.make<void>();
        const attempts: string[] = [];
        const respond = (...args: unknown[]) =>
          Effect.sync(() => void response(...args)).pipe(
            Effect.andThen(Deferred.succeed(delivered, undefined)),
            Effect.asVoid,
          );
        const adapter = {
          ...original.adapter,
          respondToRequest: respond,
          respondToUserInput: respond,
        };
        const harness = yield* Effect.promise(() =>
          createHarness({
            threadId,
            threadModelSelection: template.modelSelection,
            workflowVmAuthority: {
              admit: (work) =>
                Effect.gen(function* () {
                  if (work.workId !== workId) return { newlyAdmitted: true, completed: false };
                  attempts.push(work.workId);
                  if (attempts.length === 1)
                    return yield* new ThreadExecutionRelayError({
                      threadId,
                      operation: "admit",
                      detail: "Temporary relay failure",
                      retryableAdmission: true,
                    });
                  if (outcome === "runtime stopped") {
                    yield* Deferred.succeed(retryRequested, undefined);
                    yield* Deferred.await(releaseGrant);
                  }
                  return { newlyAdmitted: false, completed: false };
                }),
              complete: () => Effect.void,
            },
            adapterRegistry: queueRegistry(
              new Map([[instanceId, { adapter, key: "codex:shared-queue-home" }]]),
            ),
          }),
        );
        const runtime = {
          kind: "vm" as const,
          jobId: template.jobId,
          threadId,
          organizationId: template.workflow.organizationId,
          repositoryId: template.workflow.repositoryId,
          allocationId: "allocation",
          operationId: "operation",
          environmentId: EnvironmentId.make("workflow-vm"),
          projectId: ProjectId.make("project-1"),
          generation: 1,
        };
        yield* harness.sql`INSERT INTO thread_execution_fences
          (thread_id, relay_url, environment_id, project_id, generation, operation_id, phase)
          VALUES (${threadId}, 'https://relay.example', ${runtime.environmentId},
            ${runtime.projectId}, ${runtime.generation}, ${runtime.operationId}, 'active')`;
        const store = yield* Effect.promise(() => harness.runEffect(WorkflowRunStore));
        yield* store.save({
          ...template,
          runtime,
          workflow: {
            ...template.workflow,
            definition: {
              ...template.workflow.definition,
              target: { kind: "vm", baseBranch: null },
            },
          },
          progress: { ...template.progress, threadId, status: "running" },
        });
        yield* harness.providerService.startSession(threadId, {
          threadId,
          providerInstanceId: instanceId,
          runtimeMode: "approval-required",
        });
        const createdAt = template.createdAt;
        yield* harness.engine.dispatch({
          type: "thread.session.set",
          commandId: CommandId.make("supervisor-retry-session"),
          threadId,
          session: {
            threadId,
            status: "running",
            providerName: "codex",
            providerInstanceId: instanceId,
            runtimeMode: "approval-required",
            activeTurnId: null,
            lastError: null,
            updatedAt: createdAt,
          },
          createdAt,
        });
        if (kind === "user-input")
          yield* harness.engine.dispatch({
            type: "thread.activity.append",
            commandId: CommandId.make("supervisor-retry-question"),
            threadId,
            activity: {
              id: EventId.make("supervisor-retry-question"),
              kind: "user-input.requested",
              tone: "info",
              summary: "Question",
              turnId: null,
              createdAt,
              payload: {
                requestId,
                questions: [{ id: "context", header: "Context", question: "More?", options: [] }],
              },
            },
            createdAt,
          });
        const command = {
          commandId: CommandId.make(`server:supervisor:${threadId}:${requestId}:respond`),
          threadId,
          requestId,
          createdAt,
          ...(kind === "approval"
            ? { type: "thread.approval.respond" as const, decision: "decline" as const }
            : { type: "thread.user-input.respond" as const, answers: {} }),
        };
        const failed =
          outcome === "runtime stopped"
            ? yield* harness.engine.subscribeDomainEvents.pipe(
                Effect.flatMap((events) =>
                  events.pipe(
                    Stream.filter(
                      (event) =>
                        event.type === "thread.activity-appended" &&
                        event.payload.activity.kind === "provider.approval.respond.failed",
                    ),
                    Stream.runHead,
                  ),
                ),
                Effect.forkScoped({ startImmediately: true }),
              )
            : undefined;
        yield* harness.engine.dispatch(command);
        yield* Effect.promise(harness.drain);
        expect(attempts).toContain(workId);
        if (failed) {
          yield* Deferred.await(retryRequested);
          yield* original.adapter.stopSession(threadId);
          yield* Deferred.succeed(releaseGrant, undefined);
          expect(Option.getOrUndefined(yield* Fiber.join(failed))).toMatchObject({
            payload: {
              activity: {
                payload: { detail: expect.stringContaining("Unknown codex adapter thread") },
              },
            },
          });
          expect(attempts).toEqual([workId, workId]);
          expect(original.starts).toHaveLength(1);
          expect(response).not.toHaveBeenCalled();
          return;
        }
        yield* Deferred.await(delivered);
        yield* harness.engine.dispatch(command);
        yield* Effect.promise(harness.drain);
        expect(attempts).toEqual([workId, workId]);
        expect(response.mock.calls).toEqual([
          [threadId, requestId, kind === "approval" ? "decline" : {}],
        ]);
      }),
  );

  effectIt.effect.each(["input-first", "before-native-start"] as const)(
    "confirms safe no-native cancellation from durable evidence: %s",
    (mode) =>
      Effect.gen(function* () {
        const id = ProviderInstanceId.make("codex");
        const original = yield* continuityQueueAdapter(id);
        const harness = yield* Effect.promise(() =>
          createHarness({
            adapterRegistry: queueRegistry(
              new Map([[id, { adapter: original.adapter, key: "codex:shared-queue-home" }]]),
            ),
            deferReactorStart: true,
          }),
        );
        const initial = continuityQueueRun(`never-native-${mode}`);
        const stopCommandId = CommandId.make(`never-native-stop:${mode}`);
        const preparationAttemptId = CommandId.make(`never-native-setup:${mode}`);
        const run: WorkflowRun = {
          ...initial,
          promptDispatched: mode !== "input-first",
          sequence: {
            cursor: 0,
            generation: 0,
            started: true,
            stepStartedAt: initial.createdAt,
            completed: [],
            responses: [],
            feedback: null,
          },
          cancellationAttempt: {
            commandId: stopCommandId,
            createdAt: initial.createdAt,
            ...(mode === "before-native-start"
              ? {
                  setupCleanup: {
                    attemptId: preparationAttemptId,
                    state: "done" as const,
                    detail: null,
                  },
                }
              : {}),
          },
          progress: { ...initial.progress, status: "cancelling" },
        };
        if (mode === "before-native-start") {
          yield* enqueueContinuity(harness, workflowPromptId(run), run.modelSelection);
          yield* harness.engine.dispatch({
            type: "thread.preparation.update",
            threadId: run.progress.threadId,
            commandId: CommandId.make(`never-native-setup-failed:${mode}`),
            expectedRevision: null,
            preparation: {
              originalCommandId: preparationAttemptId,
              attemptId: preparationAttemptId,
              revision: 0,
              state: "failed",
              settled: true,
              recipe: null,
              script: { id: "setup", name: "Setup", command: "false", async: false },
              failure: { reason: "failed", detail: "Setup failed before native startup" },
            },
            createdAt: run.createdAt,
          });
        }
        const store = yield* Effect.promise(() => harness.runEffect(WorkflowRunStore));
        yield* store.save(run);
        expect(yield* store.isExecuting()).toBe(true);
        expect(
          yield* harness.providerService.isWorkflowSessionStopConfirmed({
            jobId: run.jobId,
            threadId: run.progress.threadId,
          }),
        ).toBe(true);
        yield* Effect.promise(harness.startReactor);
        const projectedStop = yield* harness.engine.subscribeDomainEvents.pipe(
          Effect.flatMap((events) =>
            events.pipe(
              Stream.filter(
                (event) =>
                  event.type === "thread.session-set" &&
                  event.payload.threadId === run.progress.threadId &&
                  event.payload.session.status === "stopped",
              ),
              Stream.take(1),
              Stream.runDrain,
            ),
          ),
          Effect.forkScoped({ startImmediately: true }),
        );
        yield* harness.engine.dispatch({
          type: "thread.session.stop",
          commandId: stopCommandId,
          threadId: run.progress.threadId,
          createdAt: run.createdAt,
        });
        yield* Fiber.join(projectedStop);
        yield* Effect.promise(harness.drain);
        expect(original.starts).toEqual([]);
        const thread = (yield* Effect.promise(harness.readModel)).threads[0]!;
        expect(thread.session).toMatchObject({
          status: "stopped",
          providerName: null,
          activeTurnId: null,
        });
        expect(thread.session?.providerInstanceId).toBeUndefined();
        const shutdownConfirmed = yield* harness.providerService.isWorkflowSessionStopConfirmed({
          jobId: run.jobId,
          threadId: run.progress.threadId,
        });
        expect(shutdownConfirmed).toBe(true);
        if (mode === "before-native-start") {
          expect(thread.promptQueue).toMatchObject({
            enabled: false,
            pauseReason: { code: "stopped" },
            entries: [{ messageId: workflowPromptId(run), state: "pending" }],
            preparation: { state: "failed", settled: true },
          });
          const waiting = reconcileWorkflowRun(run, thread, false, shutdownConfirmed);
          expect(waiting.progress.status).toBe("cancelling");
          expect(waiting.executionReserved).toBe(true);
        }
        const cancelled = reconcileWorkflowRun(run, thread, true, shutdownConfirmed);
        expect(cancelled.progress.status).toBe("cancelled");
        expect(cancelled.executionReserved).toBe(false);
        expect(cancelled.cancellationAttempt).toBeNull();
        expect(reconcileWorkflowRun(cancelled, thread, true, shutdownConfirmed)).toEqual(cancelled);
        yield* store.save(cancelled);
        expect(yield* store.isExecuting()).toBe(false);
        expect(original.nativePrompts).toEqual([]);
      }),
  );
  effectIt.effect.each(["success", "failure-retry"] as const)(
    "real exit ingestion retains workflow capacity until durable shutdown: %s",
    (outcome) =>
      Effect.gen(function* () {
        const entered = yield* Deferred.make<void>();
        const released = yield* Deferred.make<void>();
        let stops = 0;
        const id = ProviderInstanceId.make("codex");
        const original = yield* continuityQueueAdapter(
          id,
          Effect.void,
          Effect.gen(function* () {
            stops++;
            yield* Deferred.succeed(entered, undefined);
            if (stops === 1) {
              yield* Deferred.await(released);
              if (outcome === "failure-retry")
                return yield* new ProviderAdapterRequestError({
                  provider: "codex",
                  method: "stopSession",
                  detail: "original cleanup failed",
                });
            }
          }),
        );
        const harness = yield* Effect.promise(() =>
          createHarness({
            adapterRegistry: queueRegistry(
              new Map([[id, { adapter: original.adapter, key: "codex:shared-queue-home" }]]),
            ),
            withRuntimeIngestion: true,
          }),
        );
        const initial = continuityQueueRun(`exit-proof-${outcome}`);
        const run: WorkflowRun = {
          ...initial,
          progress: { ...initial.progress, status: "cancelling" },
        };
        yield* Effect.promise(() =>
          harness.runEffect(WorkflowRunStore.pipe(Effect.flatMap((store) => store.save(initial)))),
        );
        const threadId = run.progress.threadId;
        yield* harness.providerService.startSession(threadId, {
          threadId,
          providerInstanceId: id,
          runtimeMode: "approval-required",
        });
        yield* Deferred.await(original.subscribed);
        yield* harness.engine.dispatch({
          type: "thread.session.set",
          commandId: CommandId.make("before-native-exit"),
          threadId,
          session: {
            threadId,
            status: "ready",
            providerName: "codex",
            providerInstanceId: id,
            runtimeMode: "approval-required",
            activeTurnId: null,
            lastError: null,
            updatedAt: run.createdAt,
          },
          createdAt: run.createdAt,
        });
        yield* Effect.promise(() =>
          harness.runEffect(WorkflowRunStore.pipe(Effect.flatMap((store) => store.save(run)))),
        );
        const projected = yield* harness.engine.subscribeDomainEvents.pipe(
          Effect.flatMap((events) =>
            events.pipe(
              Stream.filter(
                (event) =>
                  event.type === "thread.session-set" && event.payload.session.status === "stopped",
              ),
              Stream.take(1),
              Stream.runDrain,
            ),
          ),
          Effect.forkScoped({ startImmediately: true }),
        );
        yield* harness.engine.dispatch({
          type: "thread.session.stop",
          commandId: CommandId.make("stop-before-exit"),
          threadId,
          createdAt: run.createdAt,
        });
        yield* Deferred.await(entered);
        yield* original.emit({
          type: "session.exited",
          eventId: EventId.make("early-native-exit"),
          provider: ProviderDriverKind.make("codex"),
          threadId,
          createdAt: run.createdAt,
          payload: { reason: "leader exited" },
          providerRefs: {},
        });
        yield* Fiber.join(projected);
        const proofBefore = yield* harness.providerService.isWorkflowSessionStopConfirmed({
          jobId: run.jobId,
          threadId,
        });
        const current = (yield* Effect.promise(harness.readModel)).threads[0]!;
        expect(current.session?.status).toBe("stopped");
        expect(proofBefore).toBe(false);
        expect(reconcileWorkflowRun(run, current, false, proofBefore).executionReserved).toBe(true);
        yield* Deferred.succeed(released, undefined);
        yield* Effect.promise(harness.drain);
        if (outcome === "failure-retry") {
          expect(
            yield* harness.providerService.isWorkflowSessionStopConfirmed({
              jobId: run.jobId,
              threadId,
            }),
          ).toBe(false);
          expect(yield* original.adapter.hasSession(threadId)).toBe(false);
          yield* harness.engine.dispatch({
            type: "thread.session.stop",
            commandId: CommandId.make("retry-after-exit"),
            threadId,
            createdAt: run.createdAt,
          });
          yield* Effect.promise(harness.drain);
        }
        expect(stops).toBe(outcome === "success" ? 1 : 2);
        const proof = yield* harness.providerService.isWorkflowSessionStopConfirmed({
          jobId: run.jobId,
          threadId,
        });
        expect(proof).toBe(true);
        expect(
          reconcileWorkflowRun(
            run,
            (yield* Effect.promise(harness.readModel)).threads[0]!,
            false,
            proof,
          ).progress.status,
        ).toBe("cancelled");
      }),
  );

  const queueMilestone = (
    harness: Awaited<ReturnType<typeof createHarness>>,
    messageId: string,
    outcome: "admitted" | "rejected",
  ) =>
    harness.engine.subscribeDomainEvents.pipe(
      Effect.flatMap((events) =>
        events.pipe(
          Stream.filter(
            (event) =>
              event.type === "thread.prompt-queue-changed" &&
              (event.payload.control?.pauseReason?.messageId === messageId ||
                (outcome === "admitted" && event.payload.admission?.messageId === messageId)),
          ),
          Stream.tap((event) =>
            outcome === "admitted" &&
            event.type === "thread.prompt-queue-changed" &&
            event.payload.control?.pauseReason?.messageId === messageId
              ? Effect.fail(
                  new ProviderAdapterRequestError({
                    provider: "codex",
                    method: "sendTurn",
                    detail: event.payload.control.pauseReason.detail,
                  }),
                )
              : Effect.void,
          ),
          Stream.take(1),
          Stream.runDrain,
        ),
      ),
      Effect.forkScoped({ startImmediately: true }),
    );

  effectIt.effect.each(["before-start", "before-admission"] as const)(
    "real provider queue blocks home drift %s",
    (stage) =>
      Effect.gen(function* () {
        const held = yield* Deferred.make<void>();
        const entered = yield* Deferred.make<void>();
        const stopping = yield* Deferred.make<void>();
        const stopReleased = yield* Deferred.make<void>();
        const id = ProviderInstanceId.make("codex");
        const original = yield* continuityQueueAdapter(
          id,
          stage === "before-admission"
            ? Deferred.succeed(entered, undefined).pipe(Effect.andThen(Deferred.await(held)))
            : Effect.void,
          Deferred.succeed(stopping, undefined).pipe(Effect.andThen(Deferred.await(stopReleased))),
        );
        const replacement = yield* continuityQueueAdapter(id);
        const entries = new Map([
          [id, { adapter: original.adapter, key: "codex:shared-queue-home" }],
        ]);
        const harness = yield* Effect.promise(() =>
          createHarness({
            adapterRegistry: queueRegistry(entries),
            deferReactorStart: stage === "before-start",
          }),
        );
        const run = continuityQueueRun(`drift-${stage}`);
        yield* Effect.promise(() =>
          harness.runEffect(WorkflowRunStore.pipe(Effect.flatMap((store) => store.save(run)))),
        );
        const prompt = `workflow:${run.jobId}:prompt`;
        const rejected = yield* queueMilestone(harness, prompt, "rejected");
        yield* enqueueContinuity(harness, prompt, run.modelSelection);
        if (stage === "before-admission") yield* Deferred.await(entered);
        entries.set(id, { adapter: replacement.adapter, key: "codex:changed-queue-home" });
        if (stage === "before-start") yield* Effect.promise(harness.startReactor);
        else yield* Deferred.succeed(held, undefined);
        yield* Fiber.join(rejected);
        yield* Effect.promise(harness.drain);
        const thread = (yield* Effect.promise(harness.readModel)).threads[0]!;
        expect(reconcileWorkflowRun(run, thread).progress.status).toBe("paused");
        expect(original.nativePrompts).toEqual([]);
        expect(replacement.starts).toEqual([]);
        expect(replacement.nativePrompts).toEqual([]);
        if (stage === "before-start") expect(original.starts).toEqual([]);
        else {
          const cancelling: WorkflowRun = {
            ...run,
            cancellationAttempt: { commandId: "cancel-home-drift", createdAt: run.createdAt },
            progress: { ...run.progress, status: "cancelling" },
          };
          yield* Effect.promise(() =>
            harness.runEffect(
              WorkflowRunStore.pipe(Effect.flatMap((store) => store.save(cancelling))),
            ),
          );
          const stopped = yield* harness.engine.subscribeDomainEvents.pipe(
            Effect.flatMap((events) =>
              events.pipe(
                Stream.filter(
                  (event) =>
                    event.type === "thread.session-set" &&
                    event.payload.session.status === "stopped",
                ),
                Stream.take(1),
                Stream.runDrain,
              ),
            ),
            Effect.forkScoped({ startImmediately: true }),
          );
          yield* harness.engine.dispatch({
            type: "thread.session.stop",
            commandId: CommandId.make("cancel-home-drift"),
            threadId: ThreadId.make("thread-1"),
            createdAt: run.createdAt,
          });
          yield* Deferred.await(stopping);
          const during = (yield* Effect.promise(harness.readModel)).threads[0]!;
          expect(reconcileWorkflowRun(cancelling, during).executionReserved).toBe(true);
          expect(reconcileWorkflowRun(cancelling, during).progress.status).toBe("cancelling");
          yield* Deferred.succeed(stopReleased, undefined);
          yield* Fiber.join(stopped);
          yield* Effect.promise(harness.drain);
          const final = reconcileWorkflowRun(
            cancelling,
            (yield* Effect.promise(harness.readModel)).threads[0]!,
            false,
            yield* harness.providerService.isWorkflowSessionStopConfirmed({
              jobId: cancelling.jobId,
              threadId: cancelling.progress.threadId,
            }),
          );
          expect(final.progress.status).toBe("cancelled");
          expect(final.executionReserved).toBe(false);
        }
      }),
  );

  effectIt.effect.each([
    "first",
    "overlapping-wakes",
    "setup-retried",
    "provider-drift",
    "capture-failed",
    "recovered-pinned",
    "recovered-legacy-ignore-rules",
    "recovered-unpinned",
    "recovered-missing-object",
  ] as const)("workflow VM starts Codex only after a trusted baseline: %s", (mode) =>
    Effect.gen(function* () {
      const threadId = ThreadId.make("thread-1");
      const checkpointRef = checkpointRefForThreadTurn(threadId, 0);
      const baseline = {
        checkpointRef,
        commitId: "baseline-commit",
        treeId: "baseline-tree",
        baselineCommitId: "baseline-commit",
      };
      const workflowIgnoreRules =
        mode === "first" ? new Uint8Array() : new TextEncoder().encode("setup-local.txt\n");
      const overlap =
        mode === "overlapping-wakes"
          ? {
              firstCapture: yield* Deferred.make<void>(),
              competingWake: yield* Deferred.make<void>(),
              releaseFirstCapture: yield* Deferred.make<void>(),
              firstClaim: yield* Deferred.make<void>(),
              captureCount: 0,
              writtenCommit: null as string | null,
            }
          : null;
      const capture = vi.fn(() => {
        if (overlap) {
          const first = overlap.captureCount++ === 0;
          return Effect.gen(function* () {
            yield* Deferred.succeed(
              first ? overlap.firstCapture : overlap.competingWake,
              undefined,
            );
            yield* Deferred.await(first ? overlap.releaseFirstCapture : overlap.firstClaim);
            const commitId = first ? baseline.commitId : "later-baseline-commit";
            overlap.writtenCommit = commitId;
            return { ...baseline, commitId, workflowIgnoreRules };
          });
        }
        return mode === "capture-failed"
          ? Effect.fail(
              new VcsProcessSpawnError({
                operation: "captureCheckpoint",
                command: "git",
                cwd: "/tmp/provider-project",
                cause: "test capture failure",
              }),
            )
          : Effect.succeed({ ...baseline, workflowIgnoreRules });
      });
      const harness = yield* Effect.promise(() =>
        createHarness({
          deferReactorStart: true,
          captureCheckpoint: capture,
          resolvePinnedTree: () =>
            Effect.succeed(mode === "recovered-missing-object" ? null : baseline.treeId),
          startSessionEffect: (session) =>
            Effect.sync(() => {
              if (!overlap)
                expect(capture).toHaveBeenCalledTimes(
                  mode === "first" || mode === "setup-retried" ? 1 : 0,
                );
              return session;
            }),
        }),
      );
      const template = continuityQueueRun("pin-test");
      const runtime = {
        kind: "vm" as const,
        jobId: template.jobId,
        threadId,
        organizationId: "org",
        repositoryId: "repo",
        allocationId: "allocation",
        operationId: "operation",
        environmentId: EnvironmentId.make("workflow-vm"),
        projectId: ProjectId.make("project-1"),
        generation: 1,
      };
      const run: WorkflowRun = {
        ...template,
        runtime,
        worktreePath: harness.stateDir,
        providerContinuation: {
          driver: ProviderDriverKind.make("codex"),
          continuationKey:
            mode === "provider-drift" ? "codex:old-home" : "codex:home:/shared-codex",
        },
      };
      yield* harness.sql`INSERT INTO thread_execution_fences
          (thread_id, relay_url, environment_id, project_id, generation, operation_id, phase)
          VALUES (${threadId}, 'https://relay.example', ${runtime.environmentId},
            ${runtime.projectId}, ${runtime.generation}, ${runtime.operationId}, 'active')`;
      const store = yield* Effect.promise(() => harness.runEffect(WorkflowRunStore));
      yield* store.save(run);
      const recoveredMode = mode.startsWith("recovered");
      const savedPin =
        mode === "recovered-pinned" ||
        mode === "recovered-legacy-ignore-rules" ||
        mode === "recovered-missing-object";
      const capturesBaseline = mode === "first" || mode === "setup-retried" || overlap !== null;
      if (overlap) {
        const originalLease = WorkspaceLease.withWorkspaceLease;
        const observeLease = <A, E, R>(cwd: string, effect: Effect.Effect<A, E, R>) =>
          (cwd === harness.stateDir && overlap.captureCount > 0
            ? Deferred.succeed(overlap.competingWake, undefined)
            : Effect.void
          ).pipe(Effect.andThen(originalLease(cwd, effect)));
        const spy = vi.spyOn(WorkspaceLease, "withWorkspaceLease").mockImplementation(observeLease);
        yield* Effect.addFinalizer(() => Effect.sync(() => spy.mockRestore()));
      }
      if (savedPin)
        expect(
          yield* store.saveCheckpointPin(
            runtime,
            "",
            0,
            baseline,
            null,
            undefined,
            mode === "recovered-legacy-ignore-rules" ? undefined : workflowIgnoreRules,
          ),
        ).toEqual(baseline);
      if (mode === "setup-retried") {
        yield* store.saveCheckpointPin(
          runtime,
          "",
          0,
          { ...baseline, commitId: "old-baseline", baselineCommitId: "old-baseline" },
          "old-setup",
          undefined,
          new TextEncoder().encode("old-setup.txt\n"),
        );
      }
      const prompt = `workflow:${run.jobId}:prompt`;
      yield* enqueueContinuity(harness, prompt, run.modelSelection);
      if (mode === "setup-retried") {
        const attemptId = CommandId.make("new-setup");
        yield* harness.engine.dispatch({
          type: "thread.preparation.update",
          threadId,
          commandId: CommandId.make("new-setup-ready"),
          expectedRevision: null,
          preparation: {
            originalCommandId: attemptId,
            attemptId,
            revision: 0,
            state: "ready",
            settled: true,
            recipe: null,
          },
          createdAt: run.createdAt,
        });
      }
      if (recoveredMode) {
        yield* harness.engine.dispatch({
          type: "thread.prompt.claim",
          commandId: CommandId.make("before-restart"),
          threadId,
          messageId: MessageId.make(prompt),
          expectedRevision: 1,
          expectedControlRevision: 0,
          createdAt: run.createdAt,
        });
        const recovered = yield* harness.engine.subscribeDomainEvents.pipe(
          Effect.flatMap((events) =>
            events.pipe(
              Stream.filter(
                (event) =>
                  event.type === "thread.prompt-queue-changed" &&
                  event.payload.control?.pauseReason?.code === "delivery-unknown",
              ),
              Stream.take(1),
              Stream.runDrain,
            ),
          ),
          Effect.forkScoped({ startImmediately: true }),
        );
        yield* Effect.promise(harness.startReactor);
        yield* Fiber.join(recovered);
        const queue = (yield* Effect.promise(harness.readModel)).threads[0]!.promptQueue!;
        yield* harness.engine.dispatch({
          type: "thread.queue.resolve",
          commandId: CommandId.make("resolve-restart"),
          threadId,
          expectedRevision: queue.revision,
          resolution: "retry",
          createdAt: run.createdAt,
        });
      }
      const rejected = !capturesBaseline && mode !== "recovered-pinned";
      const milestone = yield* queueMilestone(harness, prompt, rejected ? "rejected" : "admitted");
      if (!recoveredMode) {
        yield* Effect.promise(harness.startReactor);
        if (overlap) {
          yield* Deferred.await(overlap.firstCapture);
          yield* harness.engine.dispatch({
            type: "thread.activity.append",
            commandId: CommandId.make("overlapping-live-wake"),
            threadId,
            activity: {
              id: EventId.make("overlapping-live-wake"),
              kind: "approval.resolved",
              tone: "info",
              summary: "A live queue wake while startup captures the baseline",
              payload: {},
              turnId: null,
              createdAt: run.createdAt,
            },
            createdAt: run.createdAt,
          });
          yield* Deferred.await(overlap.competingWake);
          const claimed = yield* harness.engine.subscribeDomainEvents.pipe(
            Effect.flatMap((events) =>
              events.pipe(
                Stream.filter(
                  (event) =>
                    event.type === "thread.prompt-queue-changed" &&
                    event.payload.handoff?.messageId === prompt,
                ),
                Stream.take(1),
                Stream.runDrain,
              ),
            ),
            Effect.forkScoped({ startImmediately: true }),
          );
          yield* Deferred.succeed(overlap.releaseFirstCapture, undefined);
          yield* Fiber.join(claimed);
          yield* Deferred.succeed(overlap.firstClaim, undefined);
        }
      } else {
        const queue = (yield* Effect.promise(harness.readModel)).threads[0]!.promptQueue!;
        yield* harness.engine.dispatch({
          type: "thread.queue.resume",
          commandId: CommandId.make("resume-after-restart"),
          threadId,
          expectedRevision: queue.revision,
          createdAt: run.createdAt,
        });
      }
      yield* Fiber.join(milestone);
      yield* Effect.promise(harness.drain);
      expect(capture).toHaveBeenCalledTimes(capturesBaseline || mode === "capture-failed" ? 1 : 0);
      if (overlap) expect(overlap.writtenCommit).toBe(baseline.commitId);
      expect(harness.startSession).toHaveBeenCalledTimes(rejected ? 0 : 1);
      expect(harness.sendTurn).toHaveBeenCalledTimes(rejected ? 0 : 1);
      if (!rejected)
        expect(harness.sendTurn.mock.calls[0]?.[0]).toMatchObject({ literalSkillMentions: true });
      expect(yield* store.getCheckpointPinForRun(runtime, "", checkpointRef)).toEqual(
        capturesBaseline || savedPin ? baseline : null,
      );
      expect(yield* store.getWorkflowIgnoreRules(runtime)).toEqual(
        capturesBaseline || (savedPin && mode !== "recovered-legacy-ignore-rules")
          ? workflowIgnoreRules
          : null,
      );
      if (mode === "setup-retried")
        expect(
          yield* store.getCheckpointPinForRun(runtime, "", checkpointRef, "old-setup"),
        ).toBeNull();
      if (rejected) {
        const thread = (yield* Effect.promise(harness.readModel)).threads[0]!;
        expect(thread.promptQueue?.handoff).toBeNull();
        expect(thread.promptQueue?.pauseReason?.detail).toContain(
          mode === "provider-drift"
            ? "continuation identity changed"
            : "no trusted review baseline",
        );
        expect(
          reconcileWorkflowRun(
            {
              ...run,
              progress: { ...run.progress, status: "cancelling" },
            },
            thread,
            false,
            true,
          ).progress.status,
        ).toBe("cancelled");
      }
    }),
  );

  const vmCardJob = (worktreePath: string, threadId: ThreadId, jobId: string) => ({
    ...continuityQueueRun(jobId),
    worktreePath,
    providerContinuation: {
      driver: ProviderDriverKind.make("codex"),
      continuationKey: "codex:home:/shared-codex",
    },
    runtime: {
      kind: "vm" as const,
      jobId,
      cardId: "card",
      threadId,
      organizationId: "org",
      repositoryId: "repo",
      allocationId: "allocation",
      operationId: "operation",
      environmentId: EnvironmentId.make("workflow-vm"),
      projectId: ProjectId.make("project-1"),
      generation: 1,
    },
  });

  const retireEarlierCardPrompt = Effect.fnUntraced(function* (
    harness: Awaited<ReturnType<typeof createHarness>>,
    threadId: ThreadId,
    earlierJobId: string,
    run: WorkflowRun,
  ) {
    const earlierPrompt = `workflow:${earlierJobId}:prompt`;
    yield* enqueueContinuity(harness, earlierPrompt, run.modelSelection);
    yield* harness.engine.dispatch({
      type: "thread.prompt.claim",
      commandId: CommandId.make("card-job-1-claim"),
      threadId,
      messageId: MessageId.make(earlierPrompt),
      expectedRevision: 1,
      expectedControlRevision: 0,
      createdAt: run.createdAt,
    });
    yield* harness.engine.dispatch({
      type: "thread.prompt.release",
      commandId: CommandId.make("card-job-1-release"),
      threadId,
      attemptId: CommandId.make("card-job-1-claim"),
      detail: "Finished in the earlier stage.",
      createdAt: run.createdAt,
    });
    const queued = (yield* Effect.promise(harness.readModel)).threads[0]!.promptQueue!;
    yield* harness.engine.dispatch({
      type: "thread.prompt.remove",
      commandId: CommandId.make("card-job-1-remove"),
      threadId,
      messageId: MessageId.make(earlierPrompt),
      expectedRevision: queued.entries[0]!.revision,
      createdAt: run.createdAt,
    });
    yield* harness.engine.dispatch({
      type: "thread.message.user.append",
      commandId: CommandId.make("card-job-1-message"),
      threadId,
      message: {
        messageId: MessageId.make(`${earlierPrompt}:message`),
        text: "Earlier stage",
        attachments: [],
      },
      createdAt: run.createdAt,
    });
  });

  effectIt.effect("a later board card job pins its own baseline from the current workspace", () =>
    Effect.gen(function* () {
      const threadId = ThreadId.make("thread-1");
      const capture = vi.fn((input: { readonly checkpointRef: CheckpointRef }) =>
        Effect.succeed({
          checkpointRef: input.checkpointRef,
          commitId: "card-job-2-baseline",
          treeId: "card-job-2-tree",
          workflowIgnoreRules: new Uint8Array(),
        }),
      );
      const harness = yield* Effect.promise(() =>
        createHarness({
          deferReactorStart: true,
          captureCheckpoint: capture,
          resolvePinnedTree: () => Effect.succeed("card-job-2-tree"),
        }),
      );
      const earlier = vmCardJob(harness.stateDir, threadId, "card-job-1");
      const later = vmCardJob(harness.stateDir, threadId, "card-job-2");
      const run: WorkflowRun = { ...later, previousCardJobId: earlier.jobId };
      yield* harness.sql`INSERT INTO thread_execution_fences
          (thread_id, relay_url, environment_id, project_id, generation, operation_id, phase)
          VALUES (${threadId}, 'https://relay.example', ${run.runtime.environmentId},
            ${run.runtime.projectId}, 1, 'operation', 'active')`;
      const store = yield* Effect.promise(() => harness.runEffect(WorkflowRunStore));
      yield* store.save({
        ...earlier,
        executionReserved: false,
        progress: { ...earlier.progress, status: "done" },
      });
      yield* store.save(run);
      yield* retireEarlierCardPrompt(harness, threadId, earlier.jobId, run);
      const prompt = `workflow:${run.jobId}:prompt`;
      yield* enqueueContinuity(harness, prompt, run.modelSelection);
      const milestone = yield* queueMilestone(harness, prompt, "admitted");
      yield* Effect.promise(harness.startReactor);
      yield* Fiber.join(milestone);
      yield* Effect.promise(harness.drain);
      const baselineRef = workflowBaselineRef(run);
      expect(baselineRef).not.toBe(checkpointRefForThreadTurn(threadId, 0));
      expect(capture).toHaveBeenCalledTimes(1);
      expect(capture.mock.calls[0]![0]).toMatchObject({
        cwd: harness.stateDir,
        checkpointRef: baselineRef,
      });
      expect(yield* store.getCheckpointPinForRun(later.runtime, "", baselineRef)).toEqual({
        checkpointRef: baselineRef,
        commitId: "card-job-2-baseline",
        treeId: "card-job-2-tree",
        baselineCommitId: "card-job-2-baseline",
      });
      expect(harness.startSession.mock.calls[0]?.[2]).toMatchObject({
        workflowContinuation: { jobId: run.jobId, firstSession: true },
      });
      expect(harness.sendTurn).toHaveBeenCalledTimes(1);
    }),
  );

  effectIt.effect(
    "a later board card job may start on another provider than the live session",
    () =>
      Effect.gen(function* () {
        const threadId = ThreadId.make("thread-1");
        const harness = yield* Effect.promise(() =>
          createHarness({
            deferReactorStart: true,
            captureCheckpoint: (input) =>
              Effect.succeed({
                checkpointRef: input.checkpointRef,
                commitId: "card-job-2-baseline",
                treeId: "card-job-2-tree",
                workflowIgnoreRules: new Uint8Array(),
              }),
            resolvePinnedTree: () => Effect.succeed("card-job-2-tree"),
          }),
        );
        const earlier = vmCardJob(harness.stateDir, threadId, "card-job-1");
        const claude = {
          instanceId: ProviderInstanceId.make("claudeAgent"),
          model: "claude-opus-5-5",
        };
        const run: WorkflowRun = {
          ...vmCardJob(harness.stateDir, threadId, "card-job-2"),
          previousCardJobId: earlier.jobId,
          modelSelection: claude,
          providerContinuation: {
            driver: ProviderDriverKind.make("claudeAgent"),
            continuationKey: "claudeAgent:instance:claudeAgent",
          },
        };
        yield* harness.sql`INSERT INTO thread_execution_fences
          (thread_id, relay_url, environment_id, project_id, generation, operation_id, phase)
          VALUES (${threadId}, 'https://relay.example', ${run.runtime.environmentId},
            ${run.runtime.projectId}, 1, 'operation', 'active')`;
        const store = yield* Effect.promise(() => harness.runEffect(WorkflowRunStore));
        yield* store.save({
          ...earlier,
          executionReserved: false,
          progress: { ...earlier.progress, status: "done" },
        });
        yield* store.save(run);
        yield* retireEarlierCardPrompt(harness, threadId, earlier.jobId, earlier);
        const codexInstanceId = ProviderInstanceId.make("codex");
        harness.runtimeSessions.push({
          provider: ProviderDriverKind.make("codex"),
          providerInstanceId: codexInstanceId,
          threadId,
          status: "ready",
          runtimeMode: "approval-required",
          createdAt: run.createdAt,
          updatedAt: run.createdAt,
        });
        yield* harness.engine.dispatch({
          type: "thread.session.set",
          commandId: CommandId.make("card-job-1-session"),
          threadId,
          session: {
            threadId,
            providerName: "codex",
            providerInstanceId: codexInstanceId,
            status: "ready",
            runtimeMode: "approval-required",
            activeTurnId: null,
            lastError: null,
            updatedAt: run.createdAt,
          },
          createdAt: run.createdAt,
        });
        const prompt = `workflow:${run.jobId}:prompt`;
        yield* enqueueContinuity(harness, prompt, claude);
        const milestone = yield* queueMilestone(harness, prompt, "admitted");
        yield* Effect.promise(harness.startReactor);
        yield* Fiber.join(milestone);
        yield* Effect.promise(harness.drain);
        expect(harness.startSession.mock.calls.at(-1)?.slice(1)).toMatchObject([
          { modelSelection: claude },
          { workflowContinuation: { jobId: run.jobId, driver: "claudeAgent", firstSession: true } },
        ]);
        expect(harness.sendTurn).toHaveBeenCalledTimes(1);
      }),
  );

  effectIt.effect.each(["automatic", "manual hold"] as const)(
    "a late workflow result recovers uncertainty and reaches Done after %s continuation",
    (continuation) =>
      Effect.gen(function* () {
        const template = continuityQueueRun("late-workflow-delivery");
        const threadId = ThreadId.make(`workflow:${template.jobId}`);
        const instanceId = template.modelSelection.instanceId;
        const adapter = yield* continuityQueueAdapter(instanceId);
        const workspace = NodeFS.realpathSync(
          NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-late-workflow-")),
        );
        const harness = yield* Effect.promise(() =>
          createHarness({
            baseDir: workspace,
            threadId,
            withWorkflowVmAuthority: true,
            threadModelSelection: template.modelSelection,
            withRuntimeIngestion: true,
            adapterRegistry: queueRegistry(
              new Map([[instanceId, { adapter: adapter.adapter, key: "codex:shared-queue-home" }]]),
            ),
          }),
        );
        const runtime = {
          kind: "vm" as const,
          jobId: template.jobId,
          threadId,
          organizationId: template.workflow.organizationId,
          repositoryId: template.workflow.repositoryId,
          allocationId: "allocation",
          operationId: "operation",
          environmentId: EnvironmentId.make("workflow-vm"),
          projectId: ProjectId.make("project-1"),
          generation: 1,
        };
        const first = template.workflow.definition.steps[0]!;
        if (first.kind !== "agent") throw new Error("Expected an Agent fixture.");
        const run: WorkflowRun = {
          ...template,
          runtime,
          worktreePath: workspace,
          promptDispatched: false,
          workflow: {
            ...template.workflow,
            definition: {
              ...template.workflow.definition,
              target: { kind: "vm", baseBranch: null },
              steps: [first, { ...first, id: "second", instruction: "Continue the saved work" }],
            },
          },
          sequence: {
            cursor: 0,
            generation: 0,
            started: true,
            stepStartedAt: template.createdAt,
            completed: [],
            responses: [],
            feedback: null,
          },
          progress: { ...template.progress, threadId },
        };
        yield* harness.sql`INSERT INTO thread_execution_fences
          (thread_id, relay_url, environment_id, project_id, generation, operation_id, phase)
          VALUES (${threadId}, 'https://relay.example', ${runtime.environmentId},
            ${runtime.projectId}, ${runtime.generation}, ${runtime.operationId}, 'active')`;
        const store = yield* Effect.promise(() => harness.runEffect(WorkflowRunStore));
        yield* store.save(run);
        const baselineRef = checkpointRefForThreadTurn(threadId, 0);
        expect(
          yield* store.saveCheckpointPin(
            runtime,
            "",
            0,
            {
              checkpointRef: baselineRef,
              commitId: "baseline-commit",
              treeId: "baseline-tree",
              baselineCommitId: "baseline-commit",
            },
            null,
            undefined,
            new Uint8Array(),
          ),
        ).not.toBeNull();

        const provider = yield* decodeServerProvider({
          instanceId,
          driver: "codex",
          enabled: true,
          installed: true,
          version: "1",
          status: "ready",
          auth: { status: "authenticated" },
          checkedAt: run.createdAt,
          models: [],
          slashCommands: [],
          skills: [],
        });
        const capturedTurns: TurnId[] = [];
        // This queue recovery test stubs storage boundaries. The provider/relay
        // integration test verifies actual native captures and publication receipts.
        const savedResults: typeof store = {
          ...store,
          getSaveResult: (jobId, turnId) =>
            store
              .getSaveResult(jobId, turnId)
              .pipe(
                Effect.map((saved) =>
                  saved ? { ...saved, status: "acknowledged" as const } : null,
                ),
              ),
        };
        const reactors = Layer.merge(CheckpointReactorLive, WorkflowRunnerLayer).pipe(
          Layer.provide(
            Layer.mergeAll(
              Layer.succeed(OrchestrationEngineService, harness.engine),
              Layer.succeed(ProjectionSnapshotQuery, harness.snapshotQuery),
              Layer.succeed(ProviderService, {
                ...harness.providerService,
                checkpointWorkflowConversation: ({ binding, turnId }) =>
                  Effect.sync(() => {
                    expect(binding).toEqual(runtime);
                    capturedTurns.push(turnId);
                    return { threadId, turnId, generation: runtime.generation, sourceSequence: 0 };
                  }),
              }),
              Layer.succeed(SqlClient.SqlClient, harness.sql),
              Layer.succeed(WorkflowRunStore, savedResults),
              Layer.mock(CheckpointStore, {
                isGitRepository: () => Effect.succeed(true),
                captureCheckpoint: () =>
                  Effect.succeed({ commitId: "result-commit", treeId: "result-tree" }),
                resolvePinnedTree: ({ checkpointRef }) =>
                  Effect.succeed(
                    checkpointRef === "baseline-commit" ? "baseline-tree" : "result-tree",
                  ),
                diffCheckpoints: () => Effect.succeed(""),
                deleteCheckpointRefs: () => Effect.void,
              }),
              Layer.mock(WorkspaceEntries, { refresh: () => Effect.void }),
              Layer.mock(PullRequestService, { refreshAfterTurn: () => Effect.void }),
              Layer.mock(VcsStatusBroadcaster, {}),
              Layer.mock(SetupProcessJournal, {}),
              Layer.mock(TerminalManager, {}),
              Layer.mock(TextGeneration, {}),
              Layer.mock(RepositoryIdentityResolver.RepositoryIdentityResolver, {}),
              Layer.mock(GitVcsDriver, {
                execute: ({ args }) => {
                  const symbolicRef = args[1] === "symbolic-ref";
                  const alias = symbolicRef && args.at(-1) !== "HEAD";
                  return Effect.succeed({
                    exitCode: ChildProcessSpawner.ExitCode(alias ? 1 : 0),
                    stdout: symbolicRef
                      ? `refs/heads/t3-job/${run.jobId}`
                      : args.at(-1)?.endsWith("^{tree}")
                        ? "result-tree"
                        : run.baseSha!,
                    stderr: "",
                    stdoutTruncated: false,
                    stderrTruncated: false,
                  });
                },
              }),
              makeProviderRegistryLayer([provider]),
              RuntimeReceiptBusLive,
              NodeServices.layer,
            ),
          ),
        );
        const firstPrompt = workflowPromptId(run);
        const firstAdmission = yield* queueMilestone(harness, firstPrompt, "admitted");
        const secondPrompt = `workflow:${run.jobId}:step:second:0:prompt`;
        const secondAdmission = yield* queueMilestone(harness, secondPrompt, "admitted");
        yield* Effect.gen(function* () {
          const checkpoints = yield* CheckpointReactor;
          const runner = yield* RepositoryWorkflowRunner;
          yield* checkpoints.start();
          yield* Fiber.join(firstAdmission);
          const [thread] = (yield* Effect.promise(harness.readModel)).threads;
          const admission = thread!.promptQueue!.admissions[0]!;
          expect(admission.messageId).toBe(firstPrompt);
          const request = {
            jobId: run.jobId,
            userId: run.userId!,
            repositoryCanonicalKey: run.repositoryCanonicalKey,
            instruction: run.instruction,
            workflowVm: {
              binding: runtime,
              workspaceRoot: workspace,
              baseBranch: run.baseBranch,
              baseSha: run.baseSha!,
            },
            control: {
              operation: "status" as const,
              organizationId: runtime.organizationId,
              repositoryId: runtime.repositoryId,
              projectId: runtime.projectId,
            },
          };
          const manualControl = (operation: "pause" | "resume", expectedRevision: number) =>
            runner.handle({
              ...request,
              control: { ...request.control, operation, expectedRevision, controlId: operation },
            });
          if (continuation === "manual hold") {
            const active = yield* runner.handle(request);
            const held = yield* manualControl("pause", active.progress!.revision);
            expect(held.progress?.manualPause?.state).toBe("requested");
          }
          yield* harness.engine.dispatch({
            type: "thread.prompt.unknown",
            commandId: CommandId.make("late-workflow-uncertain"),
            threadId,
            attemptId: admission.attemptId,
            detail: "Waiting for a terminal result",
            createdAt: run.createdAt,
          });
          expect((yield* runner.handle(request)).progress?.status).toBe("paused");
          const completeTurn = (turnId: TurnId) =>
            adapter.emit({
              type: "turn.completed",
              eventId: EventId.make(`late-workflow-completion:${turnId}`),
              provider: ProviderDriverKind.make("codex"),
              threadId,
              turnId,
              createdAt: run.createdAt,
              payload: { state: "completed" },
            });
          if (continuation === "manual hold") {
            const events = yield* harness.engine.subscribeDomainEvents;
            const finalized = yield* events.pipe(
              Stream.filter(
                (event) =>
                  event.type === "thread.prompt-queue-changed" &&
                  event.payload.finalization?.turnId === admission.turnId,
              ),
              Stream.take(1),
              Stream.runDrain,
              Effect.forkScoped({ startImmediately: true }),
            );
            yield* completeTurn(admission.turnId);
            yield* Fiber.join(finalized);
            const held = yield* runner.handle(request);
            expect(held.progress?.manualPause?.state).toBe("paused");
            expect(adapter.nativePrompts).toHaveLength(1);
            yield* manualControl("resume", held.progress!.revision);
          } else yield* completeTurn(admission.turnId);
          yield* Fiber.join(secondAdmission);
          yield* Effect.promise(harness.drain);
          const [continued] = (yield* Effect.promise(harness.readModel)).threads;
          expect(continued?.promptQueue?.finalization).toEqual({
            turnId: admission.turnId,
            outcome: "completed",
            checkpoint: "ready",
          });
          expect(continued?.promptQueue?.enabled).toBe(true);
          const second = continued?.promptQueue?.admissions[0];
          expect(second?.messageId).toBe(secondPrompt);
          expect((yield* store.get(run.jobId))?.sequence?.cursor).toBe(1);
          expect(adapter.nativePrompts).toHaveLength(2);
          expect(adapter.nativePrompts[1]).toContain("Continue the saved work");
          const events = yield* harness.engine.subscribeDomainEvents;
          const done = yield* events.pipe(
            Stream.filter(
              (event) =>
                event.type === "thread.activity-appended" &&
                event.payload.activity.kind === "workflow.progress" &&
                event.payload.activity.summary === "Workflow done",
            ),
            Stream.take(1),
            Stream.runDrain,
            Effect.forkScoped({ startImmediately: true }),
          );
          yield* completeTurn(second!.turnId);
          yield* Fiber.join(done);
          const [finished] = (yield* Effect.promise(harness.readModel)).threads;
          expect(finished?.promptQueue?.finalization).toEqual({
            turnId: second!.turnId,
            outcome: "completed",
            checkpoint: "ready",
          });
          expect(finished?.checkpoints.map((checkpoint) => checkpoint.turnId)).toEqual([
            admission.turnId,
            second!.turnId,
          ]);
          const saved = yield* store.get(run.jobId);
          expect(saved?.progress.status).toBe("done");
          expect(saved?.executionReserved).toBe(false);
          expect(capturedTurns).toEqual([admission.turnId, second!.turnId]);
        }).pipe(Effect.provide(reactors));
      }),
  );

  effectIt.effect(
    "real provider queue restores history for a stopped compatible Agent after Review",
    () =>
      Effect.gen(function* () {
        const firstId = ProviderInstanceId.make("codex");
        const secondId = ProviderInstanceId.make("codex_peer");
        const first = yield* continuityQueueAdapter(firstId);
        const second = yield* continuityQueueAdapter(secondId);
        const entries = new Map([
          [firstId, { adapter: first.adapter, key: "codex:shared-queue-home" }],
          [secondId, { adapter: second.adapter, key: "codex:shared-queue-home" }],
        ]);
        const harness = yield* Effect.promise(() =>
          createHarness({ adapterRegistry: queueRegistry(entries) }),
        );
        const run = continuityQueueRun("queue-switch");
        const save = (value: WorkflowRun) =>
          Effect.promise(() =>
            harness.runEffect(WorkflowRunStore.pipe(Effect.flatMap((store) => store.save(value)))),
          );
        yield* save(run);
        const firstPrompt = `workflow:${run.jobId}:prompt`;
        const accepted = yield* queueMilestone(harness, firstPrompt, "admitted");
        yield* enqueueContinuity(harness, firstPrompt, run.modelSelection);
        yield* Fiber.join(accepted);
        yield* Effect.promise(harness.drain);
        const threadId = ThreadId.make("thread-1");
        yield* harness.providerService.stopSession({ threadId });
        yield* harness.engine.dispatch({
          type: "thread.session.set",
          commandId: CommandId.make("first-stopped"),
          threadId,
          createdAt: run.createdAt,
          session: {
            threadId,
            status: "stopped",
            providerName: "codex",
            providerInstanceId: firstId,
            runtimeMode: "approval-required",
            activeTurnId: null,
            lastError: null,
            updatedAt: run.createdAt,
          },
        });
        yield* harness.engine.dispatch({
          type: "thread.queue.finalize",
          commandId: CommandId.make("first-finalized"),
          threadId,
          turnId: TurnId.make("native-codex-1"),
          outcome: "completed",
          checkpoint: "skipped",
          createdAt: run.createdAt,
        });
        const checkpoint = {
          checkpointId: "review",
          turnId: "native-codex-1",
          checkpointRef: "refs/t3/test",
          checkpointTurnCount: 1,
        };
        const next: WorkflowRun = {
          ...run,
          modelSelection: { instanceId: secondId, model: "gpt-other" },
          sequence: {
            cursor: 2,
            generation: 0,
            started: true,
            stepStartedAt: run.createdAt,
            completed: [{ stepId: "first", generation: 0, checkpoint, head: "base" }],
            responses: [],
            feedback: null,
          },
        };
        yield* save(next);
        entries.delete(firstId);
        const secondPrompt = `workflow:${run.jobId}:step:second:0:prompt`;
        const resumed = yield* queueMilestone(harness, secondPrompt, "admitted");
        yield* enqueueContinuity(harness, secondPrompt, next.modelSelection);
        yield* Fiber.join(resumed);
        yield* Effect.promise(harness.drain);
        expect(second.starts).toEqual([{ opaque: "codex:native-original" }]);
        expect(first.nativePrompts).toHaveLength(1);
        expect(second.nativePrompts).toHaveLength(1);
      }),
  );

  effectIt.effect.each([
    "done",
    "cancelled",
    "manual-paused",
    "other-prompt",
    "requested-current",
  ] as const)("a captured workflow turn respects lifecycle and manual holds: %s", (status) =>
    Effect.gen(function* () {
      const held = yield* Deferred.make<void>();
      const entered = yield* Deferred.make<void>();
      const id = ProviderInstanceId.make("codex");
      const provider = yield* continuityQueueAdapter(
        id,
        Deferred.succeed(entered, undefined).pipe(Effect.andThen(Deferred.await(held))),
      );
      const registry = queueRegistry(
        new Map([[id, { adapter: provider.adapter, key: "codex:shared-queue-home" }]]),
      );
      const harness = yield* Effect.promise(() => createHarness({ adapterRegistry: registry }));
      const run = continuityQueueRun(`captured-${status}`);
      const save = (value: WorkflowRun) =>
        Effect.promise(() =>
          harness.runEffect(WorkflowRunStore.pipe(Effect.flatMap((store) => store.save(value)))),
        );
      yield* save(run);
      const prompt = `workflow:${run.jobId}:prompt`;
      const milestone = yield* queueMilestone(
        harness,
        prompt,
        status === "requested-current" ? "admitted" : "rejected",
      );
      yield* enqueueContinuity(harness, prompt, run.modelSelection);
      yield* Deferred.await(entered);
      yield* save({
        ...run,
        executionReserved: status !== "done" && status !== "cancelled",
        progress: {
          ...run.progress,
          status: status === "done" || status === "cancelled" ? status : run.progress.status,
        },
        manualPause:
          status === "done" || status === "cancelled"
            ? null
            : {
                state: status === "manual-paused" ? "paused" : "requested",
                promptId: status === "requested-current" ? prompt : "other-prompt",
              },
      });
      yield* Deferred.succeed(held, undefined);
      yield* Fiber.join(milestone);
      yield* Effect.promise(harness.drain);
      expect(provider.nativePrompts).toHaveLength(status === "requested-current" ? 1 : 0);
    }),
  );
});

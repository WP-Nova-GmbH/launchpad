import {
  CommandId,
  CheckpointRef,
  EventId,
  MessageId,
  type ProjectId,
  ThreadId,
  TurnId,
  type OrchestrationEvent,
  type ProviderRuntimeEvent,
  type ThreadPromptQueue,
  type VcsStatusLocalResult,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Crypto from "effect/Crypto";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import { CheckoutAdmission, makeCheckoutCapture } from "../../persistence/CheckoutCapture.ts";
import { makeDrainableWorker } from "@t3tools/shared/DrainableWorker";
import { isTemporaryWorktreeBranch } from "@t3tools/shared/git";

import { parseTurnDiffFilesFromNumstat } from "../../checkpointing/Diffs.ts";
import {
  checkpointRefForThreadTurn,
  resolveThreadWorkspaceCwd,
} from "../../checkpointing/Utils.ts";
import * as CheckpointStore from "../../checkpointing/CheckpointStore.ts";
import { WorkflowRunStore } from "../../jobs/WorkflowRunStore.ts";
import { isLaterCardJob, workflowBaselineRef } from "../../jobs/workflowCard.ts";
import {
  activeWorkflowStep,
  admittedWorkflowTurnId,
  canRecoverPausedWorkflowTurn,
  workflowAllowsPrompt,
  workflowPromptId,
} from "../../jobs/workflowSequence.ts";
import { ProviderService } from "../../provider/Services/ProviderService.ts";
import { workflowReviewSecretMatcher, WorkflowVmAttempts } from "../../relay/WorkflowVmAttempts.ts";
import { CheckpointReactor, type CheckpointReactorShape } from "../Services/CheckpointReactor.ts";
import { forkParked } from "../../serverActivation.ts";
import { OrchestrationEngineService } from "../Services/OrchestrationEngine.ts";
import { ProjectionSnapshotQuery } from "../Services/ProjectionSnapshotQuery.ts";
import { RuntimeReceiptBus } from "../Services/RuntimeReceiptBus.ts";
import {
  CheckpointWorkflowPinUnavailableError,
  type CheckpointStoreError,
} from "../../checkpointing/Errors.ts";
import { VcsStatusBroadcaster } from "../../vcs/VcsStatusBroadcaster.ts";
import * as WorkspaceEntries from "../../workspace/WorkspaceEntries.ts";
import * as PullRequestService from "../../pullRequest/PullRequestService.ts";

const nowIso = Effect.map(DateTime.now, DateTime.formatIso);

type ReactorInput =
  | {
      readonly source: "runtime";
      readonly event: ProviderRuntimeEvent;
    }
  | {
      readonly source: "domain";
      readonly event: OrchestrationEvent;
    };

function toTurnId(value: string | undefined): TurnId | null {
  return value === undefined ? null : TurnId.make(String(value));
}

function sameId(left: string | null | undefined, right: string | null | undefined): boolean {
  if (left === null || left === undefined || right === null || right === undefined) {
    return false;
  }
  return left === right;
}

function checkpointStatusFromRuntime(status: string | undefined): "ready" | "missing" | "error" {
  switch (status) {
    case "failed":
      return "error";
    case "cancelled":
    case "interrupted":
      return "missing";
    case "completed":
    default:
      return "ready";
  }
}

const make = Effect.gen(function* () {
  const crypto = yield* Crypto.Crypto;
  const randomUUID = crypto.randomUUIDv4;
  const serverEventId = randomUUID.pipe(Effect.map(EventId.make));
  const serverCommandId = (tag: string) =>
    randomUUID.pipe(Effect.map((uuid) => CommandId.make(`server:${tag}:${uuid}`)));
  const orchestrationEngine = yield* OrchestrationEngineService;
  const projectionSnapshotQuery = yield* ProjectionSnapshotQuery;
  const providerService = yield* ProviderService;
  const checkpointStore = yield* CheckpointStore.CheckpointStore;
  const workflows = yield* WorkflowRunStore;
  const workflowAttempts = yield* WorkflowVmAttempts;
  const receiptBus = yield* RuntimeReceiptBus;
  const workspaceEntries = yield* WorkspaceEntries.WorkspaceEntries;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const vcsStatusBroadcaster = yield* VcsStatusBroadcaster;
  const pullRequests = yield* PullRequestService.PullRequestService;
  const queuedEntryRefreshes = new Set<string>();
  const entryRefreshWorker = yield* makeDrainableWorker((cwd: string) =>
    Effect.sync(() => queuedEntryRefreshes.delete(cwd)).pipe(
      Effect.andThen(workspaceEntries.refresh(cwd)),
      Effect.catchCauseIf(
        (cause) => !Cause.hasInterruptsOnly(cause),
        () =>
          Effect.logWarning("failed to refresh checkpoint workspace entries", {
            cwd,
          }),
      ),
    ),
  );
  const refreshWorkspaceEntries = Effect.fn("refreshWorkspaceEntries")(function* (cwd: string) {
    if (queuedEntryRefreshes.has(cwd)) return;
    queuedEntryRefreshes.add(cwd);
    yield* entryRefreshWorker.enqueue(cwd);
  });

  const startedTurns = new Map<ThreadId, TurnId>();
  const pending = new Set<ThreadId>();

  const appendRevertFailureActivity = (input: {
    readonly threadId: ThreadId;
    readonly turnCount: number;
    readonly detail: string;
    readonly createdAt: string;
  }) =>
    Effect.all({
      commandId: serverCommandId("checkpoint-revert-failure"),
      activityId: serverEventId,
    }).pipe(
      Effect.flatMap(({ commandId, activityId }) =>
        orchestrationEngine.dispatch({
          type: "thread.activity.append",
          commandId,
          threadId: input.threadId,
          activity: {
            id: activityId,
            tone: "error",
            kind: "checkpoint.revert.failed",
            summary: "Checkpoint revert failed",
            payload: {
              turnCount: input.turnCount,
              detail: input.detail,
            },
            turnId: null,
            createdAt: input.createdAt,
          },
          createdAt: input.createdAt,
        }),
      ),
    );

  const appendCaptureFailureActivity = (input: {
    readonly threadId: ThreadId;
    readonly turnId: TurnId | null;
    readonly detail: string;
    readonly createdAt: string;
  }) =>
    Effect.all({
      commandId: serverCommandId("checkpoint-capture-failure"),
      activityId: serverEventId,
    }).pipe(
      Effect.flatMap(({ commandId, activityId }) =>
        orchestrationEngine.dispatch({
          type: "thread.activity.append",
          commandId,
          threadId: input.threadId,
          activity: {
            id: activityId,
            tone: "error",
            kind: "checkpoint.capture.failed",
            summary: "Checkpoint capture failed",
            payload: {
              detail: input.detail,
            },
            turnId: input.turnId,
            createdAt: input.createdAt,
          },
          createdAt: input.createdAt,
        }),
      ),
    );

  const resolveSessionRuntimeForThread = Effect.fn("resolveSessionRuntimeForThread")(function* (
    threadId: ThreadId,
  ): Effect.fn.Return<Option.Option<{ readonly threadId: ThreadId; readonly cwd: string }>> {
    const sessions = yield* providerService.listSessions();
    const session = sessions.find((entry) => entry.threadId === threadId);
    return session?.cwd
      ? Option.some({ threadId: session.threadId, cwd: session.cwd })
      : Option.none();
  });

  const resolveThreadDetail = Effect.fn("resolveThreadDetail")(function* (threadId: ThreadId) {
    return yield* projectionSnapshotQuery
      .getThreadDetailById(threadId, { activityKinds: [] })
      .pipe(Effect.map(Option.getOrUndefined));
  });

  const resolveThreadProjects = Effect.fn("resolveThreadProjects")(function* (
    projectId: ProjectId,
  ) {
    const project = yield* projectionSnapshotQuery
      .getProjectShellById(projectId)
      .pipe(Effect.map(Option.getOrUndefined));
    return project ? [project] : [];
  });

  // Resolves the workspace CWD for checkpoint operations, preferring the
  // active provider session CWD and falling back to the thread/project config.
  // Returns undefined when no CWD can be determined or the workspace is not
  // a git repository.
  const resolveCheckpointCwd = Effect.fn("resolveCheckpointCwd")(function* (input: {
    readonly threadId: ThreadId;
    readonly thread: { readonly projectId: ProjectId; readonly worktreePath: string | null };
    readonly projects: ReadonlyArray<{ readonly id: ProjectId; readonly workspaceRoot: string }>;
    readonly preferSessionRuntime: boolean;
  }): Effect.fn.Return<string | undefined, CheckpointStoreError> {
    const fromSession = yield* resolveSessionRuntimeForThread(input.threadId);
    const fromThread = resolveThreadWorkspaceCwd({
      thread: input.thread,
      projects: input.projects,
    });

    const cwd = input.preferSessionRuntime
      ? (Option.match(fromSession, {
          onNone: () => undefined,
          onSome: (runtime) => runtime.cwd,
        }) ?? fromThread)
      : (fromThread ??
        Option.match(fromSession, {
          onNone: () => undefined,
          onSome: (runtime) => runtime.cwd,
        }));

    if (!cwd) {
      return undefined;
    }
    if (!(yield* checkpointStore.isGitRepository(cwd))) {
      return undefined;
    }
    return cwd;
  });

  // Capture the completed turn's files, then publish its summary and receipts.
  const captureAndDispatchCheckpoint = Effect.fn("captureAndDispatchCheckpoint")(function* (input: {
    readonly threadId: ThreadId;
    readonly turnId: TurnId;
    readonly thread: {
      readonly promptQueue?: ThreadPromptQueue | undefined;
      readonly checkpoints: ReadonlyArray<{
        readonly turnId: TurnId;
        readonly checkpointTurnCount: number;
        readonly checkpointRef: CheckpointRef;
      }>;
      readonly messages: ReadonlyArray<{
        readonly id: MessageId;
        readonly role: string;
        readonly turnId: TurnId | null;
      }>;
    };
    readonly cwd: string;
    readonly turnCount: number;
    readonly status: "ready" | "missing" | "error";
    readonly assistantMessageId: MessageId | undefined;
    readonly createdAt: string;
  }) {
    const fromTurnCount = Math.max(0, input.turnCount - 1);
    const fromCheckpointRef = checkpointRefForThreadTurn(input.threadId, fromTurnCount);
    const targetCheckpointRef = checkpointRefForThreadTurn(input.threadId, input.turnCount);

    const run = yield* workflows.getByThread(input.threadId);
    // A delayed terminal event can outlive workflow ownership but still targets the VM checkout.
    if (!run && (yield* workflows.isWorkflowVmThread(input.threadId))) return "skipped" as const;
    let pinnedPair: { from: CheckpointRef; to: CheckpointRef } | null = null;
    if (run?.runtime.kind === "vm") {
      const unavailable = new CheckpointWorkflowPinUnavailableError({
        threadId: input.threadId,
        turnCount: input.turnCount,
      });
      if (run.worktreePath !== input.cwd) return yield* unavailable;
      const binding = run.runtime;
      const workflowIgnoreRules = yield* workflows.getWorkflowIgnoreRules(binding);
      if (workflowIgnoreRules === null) return yield* unavailable;
      let pin = yield* workflows.getCheckpointPinForRun(binding, input.turnId, targetCheckpointRef);
      let turnBaseline = pin?.baselineCommitId;
      if (!pin || run.capacityRetry) {
        const previous = input.thread.checkpoints.find(
          (checkpoint) => checkpoint.checkpointTurnCount === fromTurnCount,
        );
        const previousPin =
          fromTurnCount === 0 || !previous
            ? null
            : yield* workflows.getCheckpointPinForRun(
                binding,
                previous.turnId,
                previous.checkpointRef,
              );
        const baseline =
          fromTurnCount === 0 ||
          (!previousPin && isLaterCardJob(run) && !(yield* workflows.hasCapturedTurn(binding)))
            ? yield* workflows.getCheckpointPinForRun(binding, "", workflowBaselineRef(run))
            : previousPin;
        if (!baseline) return yield* unavailable;
        turnBaseline = baseline.commitId;
        let baselineCommitId = baseline.commitId;
        if (run.capacityRetry) {
          const promptId = workflowPromptId(run);
          const retryTurn =
            admittedWorkflowTurnId(input.thread.promptQueue, promptId) ??
            input.thread.messages.find(
              (message) => message.role === "user" && message.id === promptId,
            )?.turnId;
          if (
            !baseline.baselineCommitId ||
            previous?.turnId !== run.capacityRetry.afterTurnId ||
            previous.checkpointRef !== fromCheckpointRef ||
            retryTurn !== input.turnId
          )
            return yield* unavailable;
          // Review spans all attempts. The conversation card describes just this turn.
          baselineCommitId = baseline.baselineCommitId;
        }
        if (!pin) {
          if (!(yield* workflows.isVmFenceActive(binding))) return yield* unavailable;
          const captured = yield* checkpointStore.captureCheckpoint({
            cwd: input.cwd,
            checkpointRef: targetCheckpointRef,
            strictWorkflowCapture: true,
            workflowIgnoreRules,
          });
          pin = yield* workflows.saveCheckpointPin(binding, input.turnId, input.turnCount, {
            ...captured,
            checkpointRef: targetCheckpointRef,
            baselineCommitId,
          });
        }
      }
      if (!pin || !turnBaseline) return yield* unavailable;
      pinnedPair = {
        from: CheckpointRef.make(turnBaseline),
        to: CheckpointRef.make(pin.commitId),
      };
    }
    const fromCheckpointExists =
      pinnedPair !== null ||
      (yield* checkpointStore
        .hasCheckpointRef({ cwd: input.cwd, checkpointRef: fromCheckpointRef })
        .pipe(
          Effect.catch((error) =>
            Effect.logWarning("checkpoint capture previous ref lookup failed", {
              threadId: input.threadId,
              checkpointRef: fromCheckpointRef,
              category: error._tag,
            }).pipe(Effect.as(false)),
          ),
        ));
    if (!fromCheckpointExists) {
      yield* Effect.logWarning("checkpoint capture missing pre-turn baseline", {
        threadId: input.threadId,
        turnId: input.turnId,
        fromTurnCount,
      });
    }

    if (!pinnedPair)
      yield* checkpointStore.captureCheckpoint({
        cwd: input.cwd,
        checkpointRef: targetCheckpointRef,
      });

    // Refresh the workspace entry index so the @-mention file picker
    // reflects files created or deleted during this turn.
    yield* refreshWorkspaceEntries(input.cwd);

    // Git may have been initialized during this turn, leaving no pre-turn
    // snapshot. Keep the completion checkpoint for future turns, but do not
    // invent a baseline or attempt a diff against a ref that does not exist.
    let files = yield* (
      fromCheckpointExists
        ? checkpointStore.diffCheckpoints({
            cwd: input.cwd,
            fromCheckpointRef: pinnedPair?.from ?? fromCheckpointRef,
            toCheckpointRef: pinnedPair?.to ?? targetCheckpointRef,
            fallbackFromToHead: false,
            ignoreWhitespace: false,
            format: "numstat",
            ...(pinnedPair ? { pinned: true, requireComplete: true } : {}),
          })
        : Effect.succeed("")
    ).pipe(
      Effect.map((diff) =>
        parseTurnDiffFilesFromNumstat(diff).map((file) => ({
          path: file.path,
          kind: "modified" as const,
          additions: file.additions,
          deletions: file.deletions,
        })),
      ),
      Effect.tapError((error) =>
        appendCaptureFailureActivity({
          threadId: input.threadId,
          turnId: input.turnId,
          detail: pinnedPair
            ? "Checkpoint captured, but the workflow diff summary is unavailable."
            : `Checkpoint captured, but turn diff summary is unavailable: ${error.message}`,
          createdAt: input.createdAt,
        }),
      ),
      Effect.catch((error) =>
        pinnedPair
          ? Effect.fail(error)
          : Effect.logWarning("failed to derive checkpoint file summary", {
              threadId: input.threadId,
              turnId: input.turnId,
              turnCount: input.turnCount,
              detail: error.message,
            }).pipe(Effect.as([])),
      ),
    );
    if (run?.runtime.kind === "vm" && files.length > 0) {
      const secrets = yield* workflowAttempts.readReviewSecrets(run.runtime).pipe(Effect.option);
      const matchesSecret = Option.isSome(secrets)
        ? workflowReviewSecretMatcher(Redacted.value(secrets.value))
        : null;
      if (!matchesSecret || files.some(({ path }) => matchesSecret(path))) {
        // Checkpoint metadata is shared separately from the guarded patch.
        files = [];
      }
    }

    const assistantMessageId =
      input.assistantMessageId ??
      input.thread.messages
        .toReversed()
        .find((entry) => entry.role === "assistant" && entry.turnId === input.turnId)?.id ??
      MessageId.make(`assistant:${input.turnId}`);

    yield* orchestrationEngine.dispatch({
      type: "thread.turn.diff.complete",
      commandId: yield* serverCommandId("checkpoint-turn-diff-complete"),
      threadId: input.threadId,
      turnId: input.turnId,
      completedAt: input.createdAt,
      checkpointRef: targetCheckpointRef,
      status: input.status,
      files,
      assistantMessageId,
      checkpointTurnCount: input.turnCount,
      createdAt: input.createdAt,
    });
    yield* receiptBus.publish({
      type: "checkpoint.diff.finalized",
      threadId: input.threadId,
      turnId: input.turnId,
      checkpointTurnCount: input.turnCount,
      checkpointRef: targetCheckpointRef,
      status: input.status,
      createdAt: input.createdAt,
    });
    yield* receiptBus.publish({
      type: "turn.processing.quiesced",
      threadId: input.threadId,
      turnId: input.turnId,
      checkpointTurnCount: input.turnCount,
      createdAt: input.createdAt,
    });

    yield* orchestrationEngine.dispatch({
      type: "thread.activity.append",
      commandId: yield* serverCommandId("checkpoint-captured-activity"),
      threadId: input.threadId,
      activity: {
        id: EventId.make(yield* randomUUID),
        tone: "info",
        kind: "checkpoint.captured",
        summary: "Checkpoint captured",
        payload: {
          turnCount: input.turnCount,
          status: input.status,
        },
        turnId: input.turnId,
        createdAt: input.createdAt,
      },
      createdAt: input.createdAt,
    });
    return "ready" as const;
  });

  // Capture the files left by a completed or interrupted turn.
  const captureCheckpointFromTurnCompletion = Effect.fn("captureCheckpointFromTurnCompletion")(
    function* (event: Extract<ProviderRuntimeEvent, { type: "turn.completed" | "turn.aborted" }>) {
      const turnId = toTurnId(event.turnId);
      if (!turnId) {
        return "skipped" as const;
      }

      const thread = yield* resolveThreadDetail(event.threadId);
      if (!thread) {
        return "skipped" as const;
      }

      // When a primary turn is active, only that turn may produce completion checkpoints.
      if (thread.session?.activeTurnId && !sameId(thread.session.activeTurnId, turnId)) {
        return "skipped" as const;
      }

      const existing = thread.checkpoints.find((checkpoint) => checkpoint.turnId === turnId);
      // A workflow result intent is created only after native, attachment and Git capture.
      // Replaying that turn while its save is pending must not acquire another writer.
      const run = yield* workflows.getByThread(event.threadId);
      if (
        run?.runtime.kind === "vm" &&
        existing &&
        existing.status !== "missing" &&
        (yield* workflows.getSaveResult(run.jobId, turnId))
      )
        return existing.status;

      const captureGit = Effect.gen(function* () {
        // A replay must finalize with the result already saved for this turn.
        // Runtime placeholders still require real Git capture.
        if (existing && existing.status !== "missing") {
          // The turn failed, but its files may already have been captured before a restart.
          if (
            existing.status === "error" &&
            event.type === "turn.completed" &&
            event.payload.state === "failed" &&
            event.payload.failureReason === "model-capacity" &&
            run?.runtime.kind === "vm" &&
            existing.checkpointRef ===
              checkpointRefForThreadTurn(event.threadId, existing.checkpointTurnCount) &&
            (yield* workflows.getCheckpointPinForRun(run.runtime, turnId, existing.checkpointRef))
          )
            return "ready" as const;
          return existing.status;
        }

        const projects = yield* resolveThreadProjects(thread.projectId);
        const checkpointCwd = yield* resolveCheckpointCwd({
          threadId: thread.id,
          thread,
          projects,
          preferSessionRuntime: true,
        });
        if (!checkpointCwd) {
          return "skipped" as const;
        }

        // If a placeholder checkpoint exists for this turn, reuse its turn count
        // instead of incrementing past it.
        const existingPlaceholder = thread.checkpoints.find(
          (checkpoint) => checkpoint.turnId === turnId && checkpoint.status === "missing",
        );
        const currentTurnCount = thread.checkpoints.reduce(
          (maxTurnCount, checkpoint) => Math.max(maxTurnCount, checkpoint.checkpointTurnCount),
          0,
        );
        const nextTurnCount = existingPlaceholder
          ? existingPlaceholder.checkpointTurnCount
          : currentTurnCount + 1;

        return yield* captureAndDispatchCheckpoint({
          threadId: thread.id,
          turnId,
          thread,
          cwd: checkpointCwd,
          turnCount: nextTurnCount,
          status:
            event.type === "turn.aborted"
              ? "ready"
              : checkpointStatusFromRuntime(event.payload.state),
          assistantMessageId: existingPlaceholder?.assistantMessageId ?? undefined,
          createdAt: event.createdAt,
        });
      });

      // A Git checkpoint alone does not prove the independently retained native state exists.
      if (run?.runtime.kind === "vm") {
        const proof = yield* providerService.checkpointWorkflowConversation({
          binding: run.runtime,
          turnId,
        });
        if (
          proof.threadId !== event.threadId ||
          proof.turnId !== turnId ||
          proof.generation !== run.runtime.generation
        )
          return yield* new CheckpointWorkflowPinUnavailableError({
            threadId: event.threadId,
            turnCount: 0,
          });
      } else if (yield* workflows.isWorkflowVmThread(event.threadId)) {
        return "skipped" as const;
      } else {
        const native = yield* Effect.exit(
          providerService.checkpointConversation?.({ threadId: event.threadId, turnId }) ??
            Effect.void,
        );
        // Revert derives the provider rollback depth from checkpoint turn counts, so a
        // failed native capture still records this turn before the capture fails.
        if (Exit.isFailure(native))
          return yield* captureGit.pipe(Effect.andThen(Effect.failCause(native.cause)));
      }
      return yield* captureGit;
    },
  );

  const ensurePreTurnBaselineFromTurnStart = Effect.fn("ensurePreTurnBaselineFromTurnStart")(
    function* (event: Extract<ProviderRuntimeEvent, { type: "turn.started" }>) {
      const turnId = toTurnId(event.turnId);
      if (!turnId) {
        return;
      }

      const thread = yield* resolveThreadDetail(event.threadId);
      if (!thread) {
        return;
      }
      if (yield* workflows.isWorkflowVmThread(thread.id)) return;

      const projects = yield* resolveThreadProjects(thread.projectId);
      const checkpointCwd = yield* resolveCheckpointCwd({
        threadId: thread.id,
        thread,
        projects,
        preferSessionRuntime: false,
      });
      if (!checkpointCwd) {
        return;
      }

      const currentTurnCount = thread.checkpoints.reduce(
        (maxTurnCount, checkpoint) => Math.max(maxTurnCount, checkpoint.checkpointTurnCount),
        0,
      );
      const baselineCheckpointRef = checkpointRefForThreadTurn(thread.id, currentTurnCount);
      const baselineExists = yield* checkpointStore.hasCheckpointRef({
        cwd: checkpointCwd,
        checkpointRef: baselineCheckpointRef,
      });
      if (baselineExists) {
        return;
      }

      yield* checkpointStore.captureCheckpoint({
        cwd: checkpointCwd,
        checkpointRef: baselineCheckpointRef,
      });
      yield* receiptBus.publish({
        type: "checkpoint.baseline.captured",
        threadId: thread.id,
        checkpointTurnCount: currentTurnCount,
        checkpointRef: baselineCheckpointRef,
        createdAt: event.createdAt,
      });
    },
  );

  const refreshLocalGitStatusFromTurnCompletion = Effect.fn(
    "refreshLocalGitStatusFromTurnCompletion",
  )(function* (event: Extract<ProviderRuntimeEvent, { type: "turn.completed" }>) {
    // Git status can run a workflow checkout's clean filters under the server identity.
    if (yield* workflows.isWorkflowVmThread(event.threadId)) return;
    const sessionRuntime = yield* resolveSessionRuntimeForThread(event.threadId);
    if (Option.isNone(sessionRuntime)) {
      return;
    }

    const local = yield* vcsStatusBroadcaster.refreshLocalStatus(sessionRuntime.value.cwd).pipe(
      Effect.catch((error) =>
        Effect.logWarning("failed to refresh local git status after turn completion", {
          threadId: event.threadId,
          turnId: event.turnId ?? null,
          cwd: sessionRuntime.value.cwd,
          detail: error.message,
        }).pipe(Effect.as(null)),
      ),
    );
    if (local !== null) {
      yield* followWorktreeBranchDrift({
        threadId: event.threadId,
        cwd: sessionRuntime.value.cwd,
        local,
      });
      yield* refreshPullRequestAfterTurn({
        threadId: event.threadId,
        turnId: toTurnId(event.turnId),
        cwd: sessionRuntime.value.cwd,
        local,
      });
    }
  });

  // Retry a missing PR after the agent finishes its push and PR creation.
  // Re-read the projected branch after drift adoption. A rejected metadata
  // update must not let this thread refresh another thread's checkout.
  const refreshPullRequestAfterTurn = Effect.fn("refreshPullRequestAfterTurn")(function* (input: {
    readonly threadId: ThreadId;
    readonly turnId: TurnId | null;
    readonly cwd: string;
    readonly local: VcsStatusLocalResult;
  }) {
    const checkedOutBranch = input.local.refName;
    if (checkedOutBranch === null || input.local.isDefaultRef) return;
    const thread = yield* projectionSnapshotQuery
      .getThreadShellById(input.threadId)
      .pipe(Effect.map(Option.getOrUndefined));
    if (!thread || thread.branch !== checkedOutBranch) return;
    if (thread.session?.activeTurnId && !sameId(thread.session.activeTurnId, input.turnId)) return;
    yield* vcsStatusBroadcaster.refreshPullRequestStatus(input.cwd).pipe(
      Effect.catch((error) =>
        Effect.logWarning("failed to refresh pull request status after turn completion", {
          threadId: input.threadId,
          cwd: input.cwd,
          detail: error.message,
        }),
      ),
    );
  });

  // A `git checkout` run inside a thread's dedicated worktree (by an agent or
  // the user) bypasses Launchpad's commands, so the thread's recorded branch goes
  // stale. Since #4460 the client only attributes PR state to a thread when
  // the checked-out branch equals the recorded one, so stale metadata silently
  // orphans the thread's PR. Follow the drift here: adopt the checked-out
  // branch as the thread's branch, but only when the worktree belongs to
  // exactly this thread — for shared cwds the strict matching is the point.
  const followWorktreeBranchDrift = Effect.fn("followWorktreeBranchDrift")(function* (input: {
    readonly threadId: ThreadId;
    readonly cwd: string;
    readonly local: VcsStatusLocalResult;
  }) {
    // Detached HEAD has no branch to adopt; a temporary placeholder checkout
    // means the first-turn auto-rename is still in flight — don't race it.
    const checkedOutBranch = input.local.refName;
    if (checkedOutBranch === null || isTemporaryWorktreeBranch(checkedOutBranch)) {
      return;
    }

    yield* Effect.gen(function* () {
      const thread = yield* projectionSnapshotQuery
        .getThreadShellById(input.threadId)
        .pipe(Effect.map(Option.getOrUndefined));
      if (
        !thread ||
        thread.branch === null ||
        thread.branch === checkedOutBranch ||
        thread.worktreePath === null ||
        thread.worktreePath !== input.cwd
      ) {
        return;
      }

      const shell = yield* projectionSnapshotQuery.getShellSnapshot();
      const worktreeIsShared = shell.threads.some(
        (other) => other.id !== thread.id && other.worktreePath === thread.worktreePath,
      );
      if (worktreeIsShared) {
        return;
      }

      // expectedBranch makes this a compare-and-swap in the decider: if the
      // recorded branch moved between our read and the dispatch (rename,
      // concurrent drift-follow), the stale update is dropped.
      yield* orchestrationEngine.dispatch({
        type: "thread.meta.update",
        commandId: yield* serverCommandId("worktree-branch-drift"),
        threadId: thread.id,
        branch: checkedOutBranch,
        expectedBranch: thread.branch,
      });
      yield* Effect.logInfo("thread branch followed worktree checkout", {
        threadId: thread.id,
        previousBranch: thread.branch,
        branch: checkedOutBranch,
      });
    }).pipe(
      Effect.catchCauseIf(
        (cause) => !Cause.hasInterruptsOnly(cause),
        (cause) =>
          Effect.logWarning("failed to follow worktree branch drift", {
            threadId: input.threadId,
            cause: Cause.pretty(cause),
          }),
      ),
    );
  });

  // Refreshing git status ends in a remote PR lookup under the vcs status
  // write lock. Run it on its own worker so file capture for this turn (and
  // checkpoints for other threads) never wait behind that network call.
  const statusRefreshWorker = yield* makeDrainableWorker(
    (event: Extract<ProviderRuntimeEvent, { type: "turn.completed" }>) =>
      refreshLocalGitStatusFromTurnCompletion(event).pipe(
        Effect.catchCauseIf(
          (cause) => !Cause.hasInterruptsOnly(cause),
          () =>
            Effect.logWarning("failed to refresh git status after turn completion", {
              threadId: event.threadId,
            }),
        ),
      ),
  );

  const ensurePreTurnBaselineFromDomainTurnStart = Effect.fn(
    "ensurePreTurnBaselineFromDomainTurnStart",
  )(function* (
    event: Extract<
      OrchestrationEvent,
      { type: "thread.turn-start-requested" | "thread.message-sent" }
    >,
  ) {
    if (event.type === "thread.message-sent") {
      // A bootstrap message lands before the worktree exists; its baseline
      // would snapshot the project checkout. The turn-start event that
      // follows captures it against the right cwd.
      if (
        event.metadata.historyImport === true ||
        event.metadata.deferredTurn === true ||
        event.payload.role !== "user" ||
        event.payload.streaming ||
        event.payload.turnId !== null
      ) {
        return;
      }
    }

    const threadId = event.payload.threadId;
    const thread = yield* resolveThreadDetail(threadId);
    if (!thread) {
      return;
    }
    if (yield* workflows.isWorkflowVmThread(thread.id)) return;

    const projects = yield* resolveThreadProjects(thread.projectId);
    const checkpointCwd = yield* resolveCheckpointCwd({
      threadId,
      thread,
      projects,
      preferSessionRuntime: false,
    });
    if (!checkpointCwd) {
      return;
    }

    const currentTurnCount = thread.checkpoints.reduce(
      (maxTurnCount, checkpoint) => Math.max(maxTurnCount, checkpoint.checkpointTurnCount),
      0,
    );
    const baselineCheckpointRef = checkpointRefForThreadTurn(threadId, currentTurnCount);
    const baselineExists = yield* checkpointStore.hasCheckpointRef({
      cwd: checkpointCwd,
      checkpointRef: baselineCheckpointRef,
    });
    if (baselineExists) {
      return;
    }

    yield* checkpointStore.captureCheckpoint({
      cwd: checkpointCwd,
      checkpointRef: baselineCheckpointRef,
    });
    yield* receiptBus.publish({
      type: "checkpoint.baseline.captured",
      threadId,
      checkpointTurnCount: currentTurnCount,
      checkpointRef: baselineCheckpointRef,
      createdAt: event.occurredAt,
    });
  });

  // Checkpoints contain the whole checkout, so restoring a shared cwd can erase a sibling's work.
  const isRestoreWorkspaceIsolated = Effect.fn("isRestoreWorkspaceIsolated")(function* (
    thread: { readonly id: ThreadId; readonly worktreePath: string | null },
    cwd: string,
  ) {
    if (thread.worktreePath === null) return false;
    const canonicalCwd = yield* fileSystem.realPath(cwd);
    if ((yield* fileSystem.realPath(thread.worktreePath)) !== canonicalCwd) return false;
    const active = yield* projectionSnapshotQuery.getShellSnapshot();
    const archived = yield* projectionSnapshotQuery.getArchivedShellSnapshot();
    const projects = [...active.projects, ...archived.projects];
    const paths = new Set<string>();
    for (const other of [...active.threads, ...archived.threads]) {
      if (other.id === thread.id) continue;
      const candidate =
        other.worktreePath ??
        projects.find((project) => project.id === other.projectId)?.workspaceRoot;
      if (candidate !== undefined) paths.add(candidate);
    }
    for (const session of yield* providerService.listSessions()) {
      if (
        session.threadId !== thread.id &&
        session.status !== "closed" &&
        session.cwd !== undefined
      )
        paths.add(session.cwd);
    }
    for (const candidate of paths) {
      const otherCwd = yield* fileSystem
        .realPath(candidate)
        .pipe(Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed(null)));
      if (otherCwd === null) continue;
      const isWithin = (parent: string, child: string) => {
        const relative = path.relative(parent, child);
        return (
          relative === "" ||
          (!path.isAbsolute(relative) && relative !== ".." && !relative.startsWith(`..${path.sep}`))
        );
      };
      // Parent and nested owners can both have files inside the restore target.
      if (isWithin(canonicalCwd, otherCwd) || isWithin(otherCwd, canonicalCwd)) return false;
    }
    return true;
  });

  const handleRevertRequested = Effect.fn("handleRevertRequested")(function* (
    event: Extract<OrchestrationEvent, { type: "thread.checkpoint-revert-requested" }>,
  ) {
    const now = DateTime.formatIso(yield* DateTime.now);

    const thread = yield* resolveThreadDetail(event.payload.threadId);
    if (!thread) {
      yield* appendRevertFailureActivity({
        threadId: event.payload.threadId,
        turnCount: event.payload.turnCount,
        detail: "Thread was not found in read model.",
        createdAt: now,
      }).pipe(Effect.catch(() => Effect.void));
      return;
    }

    const checkpointCwd = yield* resolveCheckpointCwd({
      threadId: event.payload.threadId,
      thread,
      projects: yield* resolveThreadProjects(thread.projectId),
      preferSessionRuntime: true,
    }).pipe(
      Effect.catch((error) =>
        event.payload.restoreFiles === false ? Effect.undefined : Effect.fail(error),
      ),
    );

    const currentTurnCount = thread.checkpoints.reduce(
      (maxTurnCount, checkpoint) => Math.max(maxTurnCount, checkpoint.checkpointTurnCount),
      0,
    );

    if (event.payload.turnCount > currentTurnCount) {
      yield* appendRevertFailureActivity({
        threadId: event.payload.threadId,
        turnCount: event.payload.turnCount,
        detail: `Checkpoint turn count ${event.payload.turnCount} exceeds current turn count ${currentTurnCount}.`,
        createdAt: now,
      }).pipe(Effect.catch(() => Effect.void));
      return;
    }

    yield* providerService.assertConversationRollbackSupported(event.payload.threadId);

    if (event.payload.restoreFiles !== false) {
      if (!checkpointCwd) {
        yield* appendRevertFailureActivity({
          threadId: event.payload.threadId,
          turnCount: event.payload.turnCount,
          detail: "Checkpoint workspace is unavailable or is not a git repository.",
          createdAt: now,
        }).pipe(Effect.catch(() => Effect.void));
        return;
      }

      if (!(yield* isRestoreWorkspaceIsolated(thread, checkpointCwd))) {
        yield* appendRevertFailureActivity({
          threadId: thread.id,
          turnCount: event.payload.turnCount,
          detail:
            "File restore requires an isolated worktree. This workspace may contain changes from another thread. Rewind the conversation without restoring files instead.",
          createdAt: now,
        }).pipe(Effect.catch(() => Effect.void));
        return;
      }

      const targetCheckpointRef =
        event.payload.turnCount === 0
          ? checkpointRefForThreadTurn(event.payload.threadId, 0)
          : thread.checkpoints.find(
              (checkpoint) => checkpoint.checkpointTurnCount === event.payload.turnCount,
            )?.checkpointRef;

      if (!targetCheckpointRef) {
        yield* appendRevertFailureActivity({
          threadId: event.payload.threadId,
          turnCount: event.payload.turnCount,
          detail: `Checkpoint ref for turn ${event.payload.turnCount} is unavailable in read model.`,
          createdAt: now,
        }).pipe(Effect.catch(() => Effect.void));
        return;
      }

      const restored = yield* checkpointStore.restoreCheckpoint({
        cwd: checkpointCwd,
        checkpointRef: targetCheckpointRef,
        fallbackToHead: event.payload.turnCount === 0,
      });
      if (!restored) {
        yield* appendRevertFailureActivity({
          threadId: event.payload.threadId,
          turnCount: event.payload.turnCount,
          detail: `Filesystem checkpoint is unavailable for turn ${event.payload.turnCount}.`,
          createdAt: now,
        }).pipe(Effect.catch(() => Effect.void));
        return;
      }

      // Refresh the workspace entry index so the @-mention file picker
      // reflects the reverted filesystem state.
      yield* refreshWorkspaceEntries(checkpointCwd);
    }

    const rolledBackTurns = Math.max(0, currentTurnCount - event.payload.turnCount);
    if (rolledBackTurns > 0) {
      yield* providerService.rollbackConversation({
        threadId: event.payload.threadId,
        numTurns: rolledBackTurns,
      });
    }

    const staleCheckpointRefs: Array<CheckpointRef> = [];
    for (const checkpoint of thread.checkpoints) {
      if (checkpoint.checkpointTurnCount > event.payload.turnCount) {
        staleCheckpointRefs.push(checkpoint.checkpointRef);
      }
    }

    if (checkpointCwd && staleCheckpointRefs.length > 0) {
      yield* checkpointStore.deleteCheckpointRefs({
        cwd: checkpointCwd,
        checkpointRefs: staleCheckpointRefs,
      });
    }

    yield* orchestrationEngine
      .dispatch({
        type: "thread.revert.complete",
        commandId: yield* serverCommandId("checkpoint-revert-complete"),
        threadId: event.payload.threadId,
        turnCount: event.payload.turnCount,
        createdAt: now,
      })
      .pipe(
        Effect.catch((error) =>
          appendRevertFailureActivity({
            threadId: event.payload.threadId,
            turnCount: event.payload.turnCount,
            detail: error.message,
            createdAt: now,
          }),
        ),
        Effect.asVoid,
      );
  });

  const processDomainEvent = Effect.fn("processDomainEvent")(function* (event: OrchestrationEvent) {
    if (event.type === "thread.turn-start-requested" || event.type === "thread.message-sent") {
      if (event.type === "thread.turn-start-requested") pending.add(event.payload.threadId);
      yield* ensurePreTurnBaselineFromDomainTurnStart(event);
      return;
    }

    if (event.type === "thread.checkpoint-revert-requested") {
      yield* handleRevertRequested(event).pipe(
        Effect.catch((error) =>
          Effect.flatMap(nowIso, (createdAt) =>
            appendRevertFailureActivity({
              threadId: event.payload.threadId,
              turnCount: event.payload.turnCount,
              detail: error.message,
              createdAt,
            }),
          ),
        ),
      );
      return;
    }
  });

  const processRuntimeEvent = Effect.fn("processRuntimeEvent")(function* (
    event: ProviderRuntimeEvent,
  ) {
    if (event.type === "session.exited") {
      const thread = yield* resolveThreadDetail(event.threadId);
      const queue = thread?.promptQueue;
      if (queue?.awaitingTurnId) {
        if (queue.pauseReason?.code === "stopped") {
          yield* orchestrationEngine.dispatch({
            type: "thread.queue.finalize",
            commandId: yield* serverCommandId("queue-stopped"),
            threadId: event.threadId,
            turnId: queue.awaitingTurnId,
            outcome: "interrupted",
            checkpoint: "error",
            detail: "The stopped provider exited before checkpoint capture completed.",
            createdAt: event.createdAt,
          });
        } else {
          for (const admission of queue.admissions)
            yield* orchestrationEngine.dispatch({
              type: "thread.prompt.unknown",
              commandId: yield* serverCommandId("queue-exited"),
              threadId: event.threadId,
              attemptId: admission.attemptId,
              detail:
                event.payload.reason ??
                "The provider exited without a correlated terminal result. Review delivery before continuing.",
              createdAt: event.createdAt,
            });
        }
      }
      startedTurns.delete(event.threadId);
      pending.delete(event.threadId);
      return;
    }

    if (event.type === "turn.started") {
      const turnId = toTurnId(event.turnId);
      const activeTurnId = (yield* providerService.listSessions()).find((session) =>
        sameId(session.threadId, event.threadId),
      )?.activeTurnId;
      const mayReplace = pending.has(event.threadId) && sameId(activeTurnId, turnId);
      if (turnId !== null && (!startedTurns.has(event.threadId) || mayReplace)) {
        startedTurns.set(event.threadId, turnId);
        pending.delete(event.threadId);
      }
      yield* ensurePreTurnBaselineFromTurnStart(event);
      return;
    }

    if (event.type === "turn.completed" || event.type === "turn.aborted") {
      const turnId = toTurnId(event.turnId);
      const thread = yield* resolveThreadDetail(event.threadId);
      const startedTurnId = startedTurns.get(event.threadId);
      const isTrackedTurn = sameId(startedTurnId, turnId);
      if (isTrackedTurn) startedTurns.delete(event.threadId);
      if (event.type === "turn.completed") {
        yield* statusRefreshWorker.enqueue(event);
      }
      if (
        turnId !== null &&
        thread !== undefined &&
        (isTrackedTurn ||
          sameId(thread.session?.activeTurnId, turnId) ||
          (startedTurnId === undefined && !thread.session?.activeTurnId))
      ) {
        pending.delete(event.threadId);
        yield* pullRequests.refreshAfterTurn(thread.projectId);
      }
      if (
        event.type === "turn.aborted" &&
        !isTrackedTurn &&
        !sameId(thread?.session?.activeTurnId, turnId)
      ) {
        return;
      }
      const checkpoint = yield* captureCheckpointFromTurnCompletion(event).pipe(
        Effect.catch((error) =>
          Effect.gen(function* () {
            const workflowVm = yield* workflows.isWorkflowVmThread(event.threadId);
            yield* appendCaptureFailureActivity({
              threadId: event.threadId,
              turnId,
              detail: workflowVm
                ? "The workflow result checkpoint could not be saved."
                : error.message,
              createdAt: yield* nowIso,
            }).pipe(Effect.catch(() => Effect.void));
            return "error" as const;
          }),
        ),
      );
      if (turnId !== null) yield* captureAdmissions.completeTurn(event.threadId, turnId);
      if (turnId !== null && thread?.promptQueue?.awaitingTurnId === turnId) {
        const state = event.type === "turn.aborted" ? "interrupted" : event.payload.state;
        const outcome =
          state === "failed"
            ? "failed"
            : state === "interrupted" || state === "cancelled"
              ? "interrupted"
              : "completed";
        const run =
          outcome === "completed" && checkpoint === "ready"
            ? yield* workflows.getByThread(event.threadId)
            : null;
        const resumeWorkflowAttemptId =
          run?.executionReserved &&
          activeWorkflowStep(run)?.kind === "agent" &&
          workflowAllowsPrompt(run, workflowPromptId(run)) &&
          (run.progress.status === "preparing" ||
            run.progress.status === "running" ||
            canRecoverPausedWorkflowTurn(run))
            ? thread.promptQueue.admissions.find(
                (entry) => entry.turnId === turnId && entry.messageId === workflowPromptId(run),
              )?.attemptId
            : undefined;
        yield* orchestrationEngine.dispatch({
          type: "thread.queue.finalize",
          commandId: yield* serverCommandId("queue-finalize"),
          threadId: event.threadId,
          turnId,
          outcome,
          checkpoint,
          ...(event.type === "turn.completed" && outcome === "failed" && event.payload.failureReason
            ? { failureReason: event.payload.failureReason }
            : {}),
          ...(resumeWorkflowAttemptId ? { resumeWorkflowAttemptId } : {}),
          ...(event.type === "turn.completed" && event.payload.errorMessage
            ? { detail: event.payload.errorMessage }
            : {}),
          createdAt: event.createdAt,
        });
      }
      return;
    }
  });

  const captureSql = yield* SqlClient.SqlClient;
  const captureAdmissions = makeCheckoutCapture(captureSql);
  const processInput = Effect.fnUntraced(function* (input: ReactorInput) {
    const threadId =
      input.source === "runtime"
        ? input.event.threadId
        : "threadId" in input.event.payload
          ? input.event.payload.threadId
          : undefined;
    const turnId = input.source === "runtime" ? input.event.turnId : undefined;
    let parent =
      threadId && turnId ? yield* captureAdmissions.activeAdmission(threadId, turnId) : undefined;
    if (
      input.source === "domain" &&
      (input.event.type === "thread.turn-start-requested" ||
        input.event.type === "thread.message-sent")
    ) {
      const event = input.event;
      const admission = event.commandId
        ? yield* captureAdmissions.lookupAdmission(
            event.payload.threadId,
            `request:${event.commandId}`,
            "provider",
          )
        : null;
      if (admission && !admission.completed) parent = admission.admissionId;
      else if (event.metadata.queueAdmission === true) {
        const [message] = yield* captureSql<{ turnId: string | null }>`SELECT turn_id AS "turnId"
          FROM projection_messages WHERE thread_id=${event.payload.threadId} AND message_id=${event.payload.messageId}`;
        if (message?.turnId)
          parent = yield* captureAdmissions.activeAdmission(event.payload.threadId, message.turnId);
      }
    }
    yield* (
      input.source === "domain" ? processDomainEvent(input.event) : processRuntimeEvent(input.event)
    ).pipe(Effect.provideService(CheckoutAdmission, parent));
  });

  const processInputSafely = (input: ReactorInput) =>
    processInput(input).pipe(
      Effect.catchCauseIf(
        (cause) => !Cause.hasInterruptsOnly(cause),
        (cause) =>
          Effect.logWarning("checkpoint reactor failed to process input", {
            source: input.source,
            eventType: input.event.type,
            cause: Cause.pretty(cause),
          }),
      ),
    );

  const worker = yield* makeDrainableWorker(processInputSafely);

  const start: CheckpointReactorShape["start"] = Effect.fn("start")(function* () {
    yield* forkParked(
      Stream.runForEach(orchestrationEngine.streamDomainEvents, (event) => {
        if (
          event.type !== "thread.turn-start-requested" &&
          event.type !== "thread.message-sent" &&
          event.type !== "thread.checkpoint-revert-requested"
        ) {
          return Effect.void;
        }
        return worker.enqueue({ source: "domain", event });
      }),
    );

    yield* forkParked(
      Stream.runForEach(providerService.streamEvents, (event) => {
        if (
          event.type !== "turn.started" &&
          event.type !== "turn.completed" &&
          event.type !== "turn.aborted" &&
          event.type !== "session.exited"
        ) {
          return Effect.void;
        }
        return worker.enqueue({ source: "runtime", event });
      }),
    );
  });

  return {
    start,
    drain: worker.drain.pipe(
      Effect.andThen(statusRefreshWorker.drain),
      Effect.andThen(entryRefreshWorker.drain),
    ),
  } satisfies CheckpointReactorShape;
});

export const CheckpointReactorLive = Layer.effect(CheckpointReactor, make);

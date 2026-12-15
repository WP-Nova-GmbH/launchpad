import { assertWorkflowThreadReleased } from "../persistence/WorkflowThreadOwnership.ts";
import { configureThreadVmRepository } from "./ThreadVmRepositoryBinding.ts";
import { makeThreadMoveProgress } from "./ThreadMoveProgress.ts";
import { prepareThreadVmMoveWorkspace } from "./ThreadVmMoveWorkspace.ts";
import * as NodeCrypto from "node:crypto";
import * as NodeUtil from "node:util";
import {
  CommandId,
  THREAD_VM_MOVE_CHOOSE_FILES_AGAIN,
  ModelSelection,
  ThreadId,
  type ThreadMoveDestination,
  ThreadPromptQueue,
  type ThreadVmStartFrom,
  OrchestrationSession,
} from "@t3tools/contracts";
import {
  ThreadTransferArtifactManifest,
  ThreadTransferEncodingPolicy,
  CODEX_CONVERSATION_TRANSFER_VERSION,
} from "@t3tools/contracts/relay";
import { normalizeThreadTransferManifest } from "@t3tools/shared/threadTransferManifest";
import { threadTransferFormatForPolicy } from "@t3tools/shared/threadTransferEncoding";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import { ServerConfig } from "../config.ts";
import { OrchestrationEngineService } from "../orchestration/Services/OrchestrationEngine.ts";
import { ThreadBackgroundLivenessService } from "../orchestration/ThreadBackgroundLiveness.ts";
import { OrchestrationEventStore } from "../persistence/Services/OrchestrationEventStore.ts";
import { CheckoutCaptureError, makeCheckoutCapture } from "../persistence/CheckoutCapture.ts";
import { makeThreadExecutionFence } from "../persistence/ThreadExecutionFence.ts";
import { makeThreadMoveTransferIntent } from "../persistence/ThreadMoveTransferIntent.ts";
import {
  makeThreadMoveAttemptJournal,
  type ThreadMoveAttempt,
} from "../persistence/ThreadMoveAttempt.ts";
import { ProcessRunner } from "../processRunner.ts";
import { RepositoryIdentityResolver } from "../project/RepositoryIdentityResolver.ts";
import { ProviderInstanceRegistry } from "../provider/Services/ProviderInstanceRegistry.ts";
import { PortableCodexProbeHistoryError } from "../provider/Drivers/PortableCodexHome.ts";
import { ProviderAdapterProcessError } from "../provider/Errors.ts";
import { inspectVmWorkloads } from "../vmWorkload.ts";
import { VmWorkloadTracking } from "../vmWorkloadCommand.ts";
import { ProviderService } from "../provider/Services/ProviderService.ts";
import { TerminalManager } from "../terminal/Manager.ts";
import { SetupProcessAdapter } from "../terminal/SetupProcessAdapter.ts";
import { resolveCheckoutPath } from "../workspace/CheckoutAccess.ts";
import { notifyCheckoutCaptureReleased } from "../workspace/CheckoutCaptureSignals.ts";
import { inspectThreadHistoryArchive } from "./ThreadHistoryArchive.ts";
import {
  makeThreadTransferArchive,
  ThreadTransferArchiveManifest,
} from "./ThreadTransferArchive.ts";
import {
  materializeThreadTransferChunks,
  packThreadTransferArchive,
  packThreadTransferArchiveV2,
} from "./ThreadTransferChunks.ts";
import { installThreadTransferArchive } from "./ThreadTransferInstall.ts";
import {
  canTransferInstance,
  threadTransferDriver,
  type ThreadTransferDriver,
} from "../provider/ThreadTransferDrivers.ts";
import { fetchThreadVmRepositoryCommit, threadGithubRepository } from "./ThreadVmGithubFetch.ts";
import {
  assertThreadTransferProbeCheckpoint,
  assertThreadTransferReady,
  prepareThreadTransfer,
  readThreadTransferInstallation,
} from "./ThreadTransferReadiness.ts";
import { readInstalledThreadVm } from "./ThreadVmEnrollment.ts";
import { ThreadVmProviderAuth } from "./ThreadVmProviderAuth.ts";
import { ServerEnvironmentIdentity } from "../environment/ServerEnvironment.ts";
import * as Option from "effect/Option";
import { ThreadExecution } from "./ThreadExecution.ts";
import { makeThreadCheckoutClaims } from "./ThreadCheckoutClaim.ts";
import { makeThreadCheckoutInstaller, verifyCheckoutEnvironment } from "./ThreadCheckoutInstall.ts";
import { verifyEnvironmentFileIgnores, workspaceFileHash } from "./ThreadWorkspaceFiles.ts";
import { verifyLegacyVmReturn } from "./ThreadWorkspaceTransfer.ts";
import { workspaceGitText } from "./ThreadWorkspaceGit.ts";
import {
  quoteWorkspacePath,
  ThreadWorkspaceOmittedFileError,
  ThreadWorkspaceTransferError,
} from "./ThreadWorkspaceTransferError.ts";
import { GitVcsDriver } from "../vcs/GitVcsDriver.ts";
import { makeThreadTransferAborts } from "./ThreadTransferAbort.ts";
import {
  ThreadMoveError,
  THREAD_MOVE_ARTIFACT_TIMEOUT,
  assertThreadMoveIdentity,
  type ThreadMoveOwner,
  type ThreadMoveTransport,
} from "./ThreadMoveTransport.ts";
import type { makeThreadHistorySync } from "./ThreadHistorySync.ts";
import type { makeThreadCommandSync } from "./ThreadCommandSync.ts";
import type { makeThreadCheckpointPublisher } from "./ThreadCheckpointPublisher.ts";

const decodeQueue = Schema.decodeEffect(Schema.fromJsonString(ThreadPromptQueue));
const decodeModel = Schema.decodeEffect(Schema.fromJsonString(ModelSelection));
const decodeArchive = Schema.decodeEffect(Schema.fromJsonString(ThreadTransferArchiveManifest));
const decodeSession = Schema.decodeUnknownEffect(OrchestrationSession);
const decodeChunks = Schema.decodeEffect(Schema.fromJsonString(ThreadTransferArtifactManifest));
const decodeEncodingPolicy = Schema.decodeUnknownEffect(ThreadTransferEncodingPolicy);
const hasErrorDetail = Schema.is(Schema.Struct({ detail: Schema.NonEmptyString }));
const hasErrorMessage = Schema.is(Schema.Struct({ message: Schema.NonEmptyString }));
const isProbeHistoryError = Schema.is(PortableCodexProbeHistoryError);
const isProviderProcessError = Schema.is(ProviderAdapterProcessError);
const isMoveError = Schema.is(ThreadMoveError);
const isOmittedFileError = Schema.is(ThreadWorkspaceOmittedFileError);
const isWorkspaceTransferError = Schema.is(ThreadWorkspaceTransferError);
const requiresSaveRetry = (error: unknown) =>
  isProbeHistoryError(error) ||
  isOmittedFileError(error) ||
  (isWorkspaceTransferError(error) && error.requiresRetry === true) ||
  (isMoveError(error) && error.requiresRetry === true) ||
  (isProviderProcessError(error) && isProbeHistoryError(error.cause));
const failureDetail = (error: unknown) =>
  (hasErrorDetail(error)
    ? error.detail
    : hasErrorMessage(error)
      ? error.message
      : "The thread move could not be prepared."
  )
    .trim()
    .split(/[\r\n]/u)[0]!
    .slice(0, 2000)
    .trim() || "The thread move could not be prepared.";

/** One durable operation drives each queued move. Slow transfer work runs in its
 * own server worker; the relay inbox and history loops remain responsive. */
export const makeThreadMoveWorker = Effect.fn("ThreadMoveWorker.make")(function* (
  transport: ThreadMoveTransport,
  history: ReturnType<typeof makeThreadHistorySync>,
  commands: ReturnType<typeof makeThreadCommandSync>,
  checkpoints: Pick<ReturnType<typeof makeThreadCheckpointPublisher>, "synchronize">,
) {
  const sql = yield* SqlClient.SqlClient;
  const config = yield* ServerConfig;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const engine = yield* OrchestrationEngineService;
  const background = yield* ThreadBackgroundLivenessService;
  const provider = yield* ProviderService;
  const runner = yield* ProcessRunner;
  const gitDriver = yield* GitVcsDriver;
  const registry = yield* ProviderInstanceRegistry;
  const tracked = yield* VmWorkloadTracking;
  const vmAuth = yield* Effect.serviceOption(ThreadVmProviderAuth);
  const environmentIdentity = yield* ServerEnvironmentIdentity;
  const terminals = yield* TerminalManager;
  const processes = yield* Effect.serviceOption(SetupProcessAdapter);
  const captureBoot = yield* Effect.cached(
    Option.isSome(processes)
      ? processes.value.host.pipe(Effect.orElseSucceed(() => null))
      : Effect.succeed(null),
  );
  const execution = yield* ThreadExecution;
  const repositories = yield* RepositoryIdentityResolver;
  const archive = makeThreadTransferArchive(sql, yield* OrchestrationEventStore);
  const fences = makeThreadExecutionFence(sql),
    claims = makeThreadCheckoutClaims(sql),
    captures = makeCheckoutCapture(sql),
    transferIntents = makeThreadMoveTransferIntent(sql);
  const attempts = makeThreadMoveAttemptJournal(sql);
  const context = yield* Effect.context<
    | Effect.Services<ReturnType<typeof configureThreadVmRepository>>
    | Effect.Services<ReturnType<typeof prepareThreadVmMoveWorkspace>>
    | Effect.Services<ReturnType<typeof archive.exportSource>>
    | Effect.Services<ReturnType<typeof inspectThreadHistoryArchive>>
    | Effect.Services<ReturnType<typeof installThreadTransferArchive>>
    | Effect.Services<ReturnType<ReturnType<typeof fetchThreadVmRepositoryCommit>>>
    | Effect.Services<ReturnType<typeof prepareThreadTransfer>>
    | Effect.Services<ReturnType<ReturnType<typeof makeThreadCheckoutInstaller>["rollback"]>>
  >();
  const storageRoot = path.join(config.stateDir, "move-transfers");
  yield* fs.makeDirectory(storageRoot, { recursive: true, mode: 0o700 });
  const root = yield* fs.realPath(storageRoot);
  const now = DateTime.now.pipe(Effect.map(DateTime.formatIso));
  const fail = (threadId: string, detail: string, requiresRetry?: true) =>
    new ThreadMoveError({
      threadId,
      detail,
      ...(requiresRetry === undefined ? {} : { requiresRetry }),
    });
  const readQueue = Effect.fnUntraced(function* (threadId: string) {
    const [row] = yield* sql<{ queue: string; model: string; archivedAt: string | null }>`SELECT
      q.state_json AS queue,t.model_selection_json AS model,t.archived_at AS "archivedAt"
      FROM projection_thread_prompt_queues q JOIN projection_threads t USING(thread_id)
      WHERE q.thread_id=${threadId} AND t.deleted_at IS NULL`;
    return row
      ? {
          queue: yield* decodeQueue(row.queue),
          model: yield* decodeModel(row.model),
          archivedAt: row.archivedAt,
        }
      : null;
  });
  const installedDriver = Effect.fnUntraced(function* (threadId: string) {
    const [row] = yield* sql<{ model: string }>`SELECT model_selection_json AS model
      FROM projection_threads WHERE thread_id=${threadId} AND deleted_at IS NULL`;
    if (!row) return undefined;
    const instance = yield* registry.getInstance((yield* decodeModel(row.model)).instanceId);
    return instance && threadTransferDriver(instance.driverKind);
  });
  const operationPath = (owner: ThreadMoveOwner, side: "source" | "destination") => {
    if (!/^[0-9a-f-]{36}$/u.test(owner.operationId)) throw new Error("Invalid move operation ID");
    return path.join(root, side, owner.operationId);
  };
  const syncArchiveParent = (directory: string) =>
    Effect.scoped(
      fs.open(path.dirname(directory), { flag: "r" }).pipe(Effect.flatMap((handle) => handle.sync)),
    );
  const inspectArchive = Effect.fnUntraced(function* (
    owner: ThreadMoveOwner,
    directory: string,
    sealedSource?: true,
  ) {
    if ((yield* fs.realPath(directory)) !== directory)
      return yield* fail(
        owner.threadId,
        "Move storage cannot follow a linked directory.",
        sealedSource,
      );
    const manifestPath = path.join(directory, "manifest.json");
    const damaged = () =>
      fail(
        owner.threadId,
        "The sealed source archive is damaged. Restore its saved bytes before retrying.",
        true,
      );
    if (sealedSource && !(yield* fs.exists(manifestPath))) return yield* damaged();
    const digest = (yield* workspaceFileHash(manifestPath)).sha256;
    const manifest = yield* decodeArchive(yield* fs.readFileString(manifestPath)).pipe(
      Effect.mapError((error) => (sealedSource ? damaged() : error)),
    );
    return { directory, manifest, sha256: digest };
  });
  const checkNewBranch = Effect.fnUntraced(function* (
    threadId: string,
    cwd: string,
    remote: string,
    branch: string,
  ) {
    const ref = `refs/heads/${branch}`;
    const unavailable = () =>
      fail(
        threadId,
        `Couldn't check the new branch name on ${remote}. Check the connection and permissions, then retry.`,
        true,
      );
    const result = yield* gitDriver
      .execute({
        operation: "ThreadMoveWorker.checkNewBranch",
        cwd,
        args: ["ls-remote", "--exit-code", "--refs", "--", remote, ref],
        allowNonZeroExit: true,
      })
      .pipe(Effect.mapError(unavailable));
    if (result.stdoutTruncated || result.stderrTruncated) return yield* unavailable();
    if (result.exitCode === 2 && result.stdout === "") return;
    if (result.exitCode !== 0) return yield* unavailable();
    for (const line of result.stdout.replace(/\r?\n$/u, "").split(/\r?\n/u)) {
      const actual = /^(?:[a-f0-9]{40}|[a-f0-9]{64})\t(refs\/\S+)$/u.exec(line)?.[1];
      if (actual === ref)
        return yield* fail(
          threadId,
          `${remote}/${branch} already exists. Cancel the move and choose a different name or the existing branch.`,
          true,
        );
      if (!actual?.endsWith(`/${ref}`)) return yield* unavailable();
    }
  });
  const fetchStartBranch = Effect.fnUntraced(function* (
    owner: ThreadMoveOwner,
    start: ThreadVmStartFrom,
    cwd: string | undefined,
    repositoryCanonicalKeys: ReadonlyArray<string> | undefined,
  ) {
    if (cwd === undefined)
      return yield* fail(owner.threadId, "The source checkout is no longer registered.");
    const repository = yield* repositories.resolve(cwd, { refresh: true });
    if (
      !repository ||
      repository.canonicalKey !== start.repository?.canonicalKey ||
      repository.locator.remoteName !== start.repository.remoteName ||
      repository.locator.remoteName.startsWith("-") ||
      !repositoryCanonicalKeys?.includes(repository.canonicalKey)
    )
      return yield* fail(
        owner.threadId,
        "The project's Git remote could not be verified. Cancel the move and choose a branch again.",
        true,
      );
    const remote = repository.locator.remoteName;
    const branch = quoteWorkspacePath(start.remoteBranch);
    yield* gitDriver
      .fetchRemoteTrackingBranch({ cwd, remoteName: remote, remoteBranch: start.remoteBranch })
      .pipe(
        Effect.mapError(() =>
          fail(
            owner.threadId,
            `Couldn't fetch ${branch} from ${remote}. Check that the branch is pushed and the remote is reachable, then retry.`,
            true,
          ),
        ),
      );
    if (start.newBranch !== undefined)
      yield* checkNewBranch(owner.threadId, cwd, remote, start.newBranch);
    const commit = yield* workspaceGitText(cwd, [
      "rev-parse",
      "--verify",
      `refs/remotes/${remote}/${start.remoteBranch}^{commit}`,
    ]).pipe(Effect.provideService(ProcessRunner, runner));
    return { commit, branch: start.newBranch ?? start.remoteBranch };
  });
  const sourceArchive = Effect.fnUntraced(function* (
    owner: ThreadMoveOwner,
    sealedSha256: string | undefined,
    destination: ThreadMoveDestination,
    gitBackedFiles: boolean,
    baseRepository: string | undefined,
    repositoryCanonicalKeys: ReadonlyArray<string> | undefined,
    checkoutRoot: string | undefined,
  ) {
    const start = destination.kind === "vm" ? destination.startFrom : undefined;
    const target = operationPath(owner, "source");
    if (yield* fs.exists(target)) {
      const saved = yield* inspectArchive(
        owner,
        target,
        sealedSha256 === undefined ? undefined : true,
      );
      if (sealedSha256 !== undefined && saved.sha256 !== sealedSha256)
        return yield* fail(
          owner.threadId,
          "The sealed source archive changed. Restore its saved bytes before retrying.",
          true,
        );
      const workspace = saved.manifest.workspace;
      if (
        (!gitBackedFiles && workspace.gitBackedPaths !== undefined) ||
        (baseRepository === undefined && workspace.baseCommit !== undefined)
      )
        return yield* fail(owner.threadId, "The move archive uses a different format.", true);
      yield* syncArchiveParent(target);
      return saved;
    }
    if (sealedSha256 !== undefined)
      return yield* fail(
        owner.threadId,
        "The sealed source archive is missing. Restore its saved bytes before retrying.",
        true,
      );
    let environmentFiles: ReadonlyArray<string> | undefined;
    const source = destination.kind === "vm" ? destination.environmentFileSource : undefined;
    const vmSource =
      tracked ||
      (yield* readInstalledThreadVm().pipe(
        Effect.mapError(() =>
          fail(owner.threadId, "Could not verify the source machine for this VM move.", true),
        ),
        Effect.provideContext(context),
      )) !== null;
    if (destination.kind === "vm") {
      if (!vmSource) environmentFiles = destination.environmentFiles ?? [];
      if (
        source &&
        (environmentFiles === undefined ||
          source.environmentId !== owner.environmentId ||
          (source.generation ?? 1) !== owner.generation)
      )
        return yield* fail(
          owner.threadId,
          `This thread changed location after you chose .env files. ${THREAD_VM_MOVE_CHOOSE_FILES_AGAIN}`,
          true,
        );
    }
    if (start && !gitBackedFiles)
      return yield* fail(
        owner.threadId,
        "This private VM can't start from a branch yet. Update the VM runner, or start from your local checkout.",
        true,
      );
    if (gitBackedFiles && destination.kind === "vm" && environmentFiles === undefined)
      return yield* fail(owner.threadId, "This move cannot use a Git-backed archive.", true);
    const startFrom = start
      ? yield* fetchStartBranch(owner, start, checkoutRoot, repositoryCanonicalKeys)
      : undefined;
    const exported = yield* archive
      .exportSource(
        {
          ...owner,
          artifactRoot: path.join(root, "staging"),
          attachmentsDir: config.attachmentsDir,
          serverDataRoot: config.stateDir,
          ...(gitBackedFiles ? { gitBackedFiles: true } : {}),
          ...(baseRepository ? { baseRepository } : {}),
          ...(environmentFiles ? { skipLocalDirectories: true, environmentFiles } : {}),
          ...(vmSource && destination.kind === "environment" ? { returningFromVm: true } : {}),
          ...(source ? { environmentFileCheckoutKey: source.checkoutKey } : {}),
          ...(startFrom ? { startFrom } : {}),
        },
        provider,
      )
      .pipe(Effect.provideContext(context));
    yield* fs.makeDirectory(path.dirname(target), { recursive: true, mode: 0o700 });
    yield* fs.rename(exported.directory, target);
    yield* syncArchiveParent(target);
    return { ...exported, directory: target };
  });
  const verifySourceOwner = Effect.fnUntraced(function* (
    owner: ThreadMoveOwner,
    saved: Effect.Success<ReturnType<typeof sourceArchive>>,
  ) {
    const current = yield* fences.get(owner.threadId);
    if (
      current?.phase !== "frozen" ||
      current.operationId !== owner.operationId ||
      current.environmentId !== owner.environmentId ||
      current.generation !== owner.generation ||
      current.relayUrl !== owner.relayUrl ||
      saved.manifest.history.threadId !== owner.threadId ||
      saved.manifest.history.operationId !== owner.operationId ||
      saved.manifest.history.generation !== owner.generation ||
      saved.manifest.history.environmentId !== owner.environmentId ||
      saved.manifest.history.sourceSequence !== current.frozenSequence
    )
      return yield* fail(owner.threadId, "The source archive does not match its frozen ownership.");
  });
  const frozenCheckpointPublished = Effect.fnUntraced(function* (
    owner: ThreadMoveOwner,
    saved: Effect.Success<ReturnType<typeof sourceArchive>>,
  ) {
    if (!saved.manifest.native) return true;
    const native = yield* workspaceFileHash(path.join(saved.directory, "native", "manifest.json"));
    const attachments = yield* workspaceFileHash(
      path.join(saved.directory, "attachments", "manifest.json"),
    );
    const exactCheckpoint = sql<{
      nativeReceipt: string | null;
      attachmentReceipt: string | null;
    }>`SELECT n.published_artifact_id AS "nativeReceipt",a.published_artifact_id AS "attachmentReceipt"
      FROM thread_native_checkpoints n
      JOIN thread_attachment_checkpoints a USING (thread_id,generation,checkpoint_id)
      WHERE n.thread_id=${owner.threadId} AND n.generation=${owner.generation}
        AND n.environment_id=${owner.environmentId} AND n.capture_operation_id=${owner.operationId}
        AND n.source_sequence=${saved.manifest.history.sourceSequence}
        AND a.environment_id=n.environment_id AND a.source_sequence=n.source_sequence
        AND n.manifest_sha256=${native.sha256} AND a.manifest_sha256=${attachments.sha256}`;
    const mismatch = () =>
      fail(
        owner.threadId,
        "The saved Codex or attachment checkpoint is missing or changed. Restore it before retrying, or cancel the move and start again.",
        true,
      );
    let [point] = yield* exactCheckpoint;
    if (!point) return yield* mismatch();
    if (point.nativeReceipt === null || point.attachmentReceipt === null) {
      yield* checkpoints.synchronize(owner.threadId, owner.operationId);
      [point] = yield* exactCheckpoint;
      if (!point) return yield* mismatch();
    }
    yield* verifySourceOwner(owner, saved);
    return point.nativeReceipt !== null && point.attachmentReceipt !== null;
  });
  const within = (root: string, candidate: string) =>
    candidate === root ||
    candidate.startsWith(root.endsWith(path.sep) ? root : `${root}${path.sep}`);
  const readCheckoutBindings = () => sql<{ threadId: string; projectId: string; root: string }>`
    SELECT t.thread_id AS "threadId",t.project_id AS "projectId",COALESCE(t.worktree_path,p.workspace_root) AS root
    FROM projection_threads t JOIN projection_projects p USING(project_id)
    WHERE t.deleted_at IS NULL AND p.deleted_at IS NULL ORDER BY t.thread_id`;
  const prepareCapture = Effect.fnUntraced(function* (owner: ThreadMoveOwner) {
    const bindings = yield* readCheckoutBindings();
    const binding = bindings.find((row) => row.threadId === owner.threadId);
    if (!binding)
      return yield* fail(owner.threadId, "The source checkout is no longer registered.");
    const checkoutRoot = yield* fs.realPath(binding.root);
    const top = yield* fs.realPath(
      yield* workspaceGitText(checkoutRoot, ["rev-parse", "--show-toplevel"]).pipe(
        Effect.provideService(ProcessRunner, runner),
      ),
    );
    if (top !== checkoutRoot)
      return yield* fail(owner.threadId, "Transfer must start at the repository checkout root.");
    const gitCommonRoot = yield* fs.realPath(
      yield* workspaceGitText(checkoutRoot, [
        "rev-parse",
        "--path-format=absolute",
        "--git-common-dir",
      ]).pipe(Effect.provideService(ProcessRunner, runner)),
    );
    const sharedThreadIds: string[] = [];
    for (const row of bindings) {
      const candidate = yield* resolveCheckoutPath(row.root, fs, path);
      if (within(checkoutRoot, candidate) || within(candidate, checkoutRoot))
        sharedThreadIds.push(row.threadId);
    }
    return { bindings, sharedThreadIds, checkoutRoot, gitCommonRoot };
  });
  const checkoutNotice = Effect.fnUntraced(function* (
    owner: ThreadMoveOwner,
    waitingForCheckout: boolean,
    detail: string,
  ) {
    const fence = yield* fences.get(owner.threadId);
    // A frozen thread's event head is part of its immutable source archive.
    if (fence?.phase !== "draining") return;
    const head = (yield* readQueue(owner.threadId))?.queue.entries[0];
    if (
      !head ||
      head.kind !== "move" ||
      head.operationId !== owner.operationId ||
      head.state === "cancelling"
    )
      return;
    if (
      waitingForCheckout
        ? head.waitingForCheckout && head.detail === detail
        : !head.waitingForCheckout && head.state !== "blocked"
    )
      return;
    yield* engine.dispatch({
      type: "thread.move.progress",
      threadId: ThreadId.make(owner.threadId),
      commandId: CommandId.make(NodeCrypto.randomUUID()),
      messageId: head.messageId,
      operationId: CommandId.make(owner.operationId),
      expectedRevision: head.revision,
      blocked: false,
      waitingForCheckout,
      detail,
      createdAt: yield* now,
    });
  });
  const releaseCapture = Effect.fnUntraced(function* (
    owner: ThreadMoveOwner,
    outcome: "failed" | "cancelled",
  ) {
    const hold = yield* captures.get(owner.operationId);
    if (!hold || hold.phase === "released") return true;
    // A persisted capture can outlive its process reply. Cancellation must not
    // reopen the checkout while that copy's completion is still uncertain.
    if (hold.phase === "capturing") {
      const rebooted =
        outcome === "cancelled" && (yield* captures.cancelAfterReboot(owner, yield* captureBoot));
      if (!rebooted) {
        const target = operationPath(owner, "source");
        if (!(yield* fs.exists(target))) return false;
        // The final rename follows export verification and the artifact-tree
        // durability receipt. Recover a crash before the SQL seal receipt.
        const saved = yield* inspectArchive(owner, target);
        yield* verifySourceOwner(owner, saved);
        yield* syncArchiveParent(target);
        yield* captures.release(owner, { outcome: "sealed", manifestSha256: saved.sha256 });
      }
    } else yield* captures.release(owner, { outcome });
    yield* notifyCheckoutCaptureReleased(sql, hold.checkoutRoot);
    return true;
  });
  const enterCapture = Effect.fnUntraced(function* (
    owner: ThreadMoveOwner,
    prepared: Effect.Success<ReturnType<typeof prepareCapture>>,
  ) {
    const live = yield* provider.listSessions();
    const boot = yield* captureBoot;
    const ids = prepared.sharedThreadIds;
    return yield* sql.withTransaction(
      Effect.gen(function* () {
        if (!NodeUtil.isDeepStrictEqual(yield* readCheckoutBindings(), prepared.bindings))
          return yield* new CheckoutCaptureError({
            message: "Checkout registrations changed while preparing the snapshot.",
            waitingForCheckout: true,
          });
        const busy = yield* sql<{
          threadId: string;
          reason: string;
        }>`SELECT thread_id AS "threadId",
          CASE WHEN completed_at IS NULL OR state IN ('pending','running') THEN 'finish its current turn' ELSE 'finish its checkpoint' END AS reason
          FROM projection_turns WHERE thread_id IN ${sql.in(ids)}
        AND (completed_at IS NULL OR state IN ('pending','running') OR checkpoint_status='pending')
        UNION ALL SELECT thread_id AS "threadId",CASE kind WHEN 'terminal' THEN 'confirm its terminal has stopped'
          WHEN 'setup' THEN 'confirm its setup has stopped' ELSE 'finish its workspace operation' END AS reason
          FROM thread_execution_work WHERE thread_id IN ${sql.in(ids)} AND kind!='provider' AND completed=0
        ORDER BY "threadId",reason LIMIT 1`;
        let blocker = busy[0];
        const sessions = yield* sql<{
          threadId: string;
          status: string | null;
          activeTurnId: string | null;
          runtimeTurnId: string | null;
        }>`
          SELECT t.thread_id AS "threadId",s.status,s.active_turn_id AS "activeTurnId",json_extract(r.runtime_payload_json,'$.activeTurnId') AS "runtimeTurnId"
          FROM projection_threads t LEFT JOIN projection_thread_sessions s USING(thread_id)
          LEFT JOIN provider_session_runtime r USING(thread_id) WHERE t.thread_id IN ${sql.in(ids)}`;
        const markers = new Set<string>();
        for (const session of sessions) {
          if (session.activeTurnId) markers.add(session.activeTurnId);
          if (session.runtimeTurnId) markers.add(session.runtimeTurnId);
        }
        for (const session of live)
          if (ids.includes(session.threadId) && session.activeTurnId)
            markers.add(session.activeTurnId);
        const settled = markers.size
          ? yield* sql<{ threadId: string; turnId: string }>`
          SELECT thread_id AS "threadId",turn_id AS "turnId" FROM projection_turns
          WHERE thread_id IN ${sql.in(ids)} AND turn_id IN ${sql.in([...markers])} AND completed_at IS NOT NULL
            AND state NOT IN ('pending','running') AND checkpoint_status IN ('ready','skipped','error')
          UNION SELECT thread_id AS "threadId",turn_id AS "turnId" FROM checkout_work_admissions
          WHERE thread_id IN ${sql.in(ids)} AND turn_id IN ${sql.in([...markers])} AND turn_finalized=1`
          : [];
        const finalized = new Set(settled.map((row) => JSON.stringify([row.threadId, row.turnId])));
        const isFinalized = (threadId: string, turnId: string) =>
          finalized.has(JSON.stringify([threadId, turnId]));
        for (const session of sessions) {
          if (blocker) break;
          if (session.status === "starting")
            blocker = { threadId: session.threadId, reason: "finish starting its provider" };
          else if (
            [session.activeTurnId, session.runtimeTurnId].some(
              (turnId) => turnId !== null && !isFinalized(session.threadId, turnId),
            )
          )
            blocker = { threadId: session.threadId, reason: "confirm its native turn has settled" };
        }
        for (const session of live) {
          if (blocker) break;
          if (
            ids.includes(session.threadId) &&
            (session.status === "running" ||
              session.status === "connecting" ||
              (session.activeTurnId !== undefined &&
                !isFinalized(session.threadId, session.activeTurnId)))
          )
            blocker = {
              threadId: session.threadId,
              reason:
                session.status === "connecting"
                  ? "finish connecting its provider"
                  : "finish its provider turn",
            };
        }
        const queues = yield* sql<{
          threadId: string;
          state: string;
        }>`SELECT thread_id AS "threadId",state_json AS state FROM projection_thread_prompt_queues WHERE thread_id IN ${sql.in(ids)} ORDER BY thread_id`;
        for (const row of queues) {
          if (blocker) break;
          const queue = yield* decodeQueue(row.state);
          if (queue.handoff)
            blocker = { threadId: row.threadId, reason: "finish delivering its queued prompt" };
          else if (queue.awaitingTurnId)
            blocker = { threadId: row.threadId, reason: "finish its turn and checkpoint" };
          else if (
            queue.preparation?.state === "running" ||
            (queue.preparation?.state === "failed" && !queue.preparation.settled)
          )
            blocker = { threadId: row.threadId, reason: "confirm its setup has stopped" };
        }
        for (const threadId of ids) {
          if (blocker) break;
          const liveness = background.getThreadBackgroundLiveness(threadId);
          if (liveness)
            blocker = {
              threadId,
              reason:
                liveness === "monitoring"
                  ? "stop its background monitor"
                  : "finish its background work",
            };
        }
        if (!blocker) {
          const [admitted] = yield* captures.blockers(prepared);
          if (admitted)
            blocker = {
              threadId: admitted.threadId,
              reason:
                admitted.kind === "terminal"
                  ? "confirm its terminal has stopped"
                  : admitted.kind === "setup"
                    ? "confirm its setup has stopped"
                    : admitted.kind === "provider"
                      ? "acknowledge its provider request and finish checkpointing"
                      : "finish its workspace operation",
            };
        }
        if (blocker) {
          const [thread] = yield* sql<{
            title: string;
          }>`SELECT title FROM projection_threads WHERE thread_id=${blocker.threadId}`;
          return yield* new CheckoutCaptureError({
            message: `Waiting for "${thread?.title ?? blocker.threadId}" to ${blocker.reason}.`,
            waitingForCheckout: true,
          });
        }
        return yield* captures.enterCapturing(owner, { boot });
      }),
    );
  });
  const finish = Effect.fnUntraced(function* (
    owner: ThreadMoveOwner,
    outcome: "completed" | "cancelled",
  ) {
    const state = yield* readQueue(owner.threadId),
      head = state?.queue.entries[0];
    if (!head || head.kind !== "move" || head.operationId !== owner.operationId) return;
    if (outcome === "cancelled" && head.state !== "cancelling") return;
    yield* engine.dispatch({
      type: "thread.move.finish",
      threadId: ThreadId.make(owner.threadId),
      commandId: CommandId.make(`${owner.operationId}:finish:${outcome}:${head.revision}`),
      messageId: head.messageId,
      operationId: CommandId.make(owner.operationId),
      expectedRevision: head.revision,
      outcome,
      createdAt: yield* now,
    });
  });
  const sourceReopenMessageId = Effect.fnUntraced(function* (owner: ThreadMoveOwner) {
    const [receipt] = yield* sql<{ messageId: string }>`SELECT message_id AS "messageId"
      FROM thread_move_source_reopens WHERE operation_id=${owner.operationId}
      AND thread_id=${owner.threadId} AND relay_url=${owner.relayUrl}
      AND environment_id=${owner.environmentId} AND generation=${owner.generation}`;
    return receipt?.messageId;
  });
  const reportSourceReopenFailure = (owner: ThreadMoveOwner, error: unknown) =>
    Effect.logWarning("Could not prove cancelled move source reopening", {
      threadId: owner.threadId,
      operationId: owner.operationId,
      error,
    }).pipe(
      Effect.andThen(transport.reopenBlocked(owner, "source_reopen_failed").pipe(Effect.ignore)),
    );
  const confirmLocalSourceReopen = Effect.fnUntraced(function* (
    owner: ThreadMoveOwner,
    messageId: string,
  ) {
    const current = yield* fences.get(owner.threadId);
    const hold = yield* captures.get(owner.operationId);
    if (
      current?.phase !== "active" ||
      current.operationId !== owner.operationId ||
      current.relayUrl !== owner.relayUrl ||
      current.environmentId !== owner.environmentId ||
      current.generation !== owner.generation ||
      (hold && hold.phase !== "released")
    )
      return yield* fail(owner.threadId, "The cancelled move's source is not ready to reopen.");
    const state = yield* readQueue(owner.threadId);
    if (!state) return yield* fail(owner.threadId, "The cancelled move's queue is unavailable.");
    const entry = state.queue.entries.find((candidate) => candidate.messageId === messageId);
    if (entry) {
      if (
        entry.kind !== "move" ||
        entry.operationId !== owner.operationId ||
        state.queue.entries[0] !== entry
      )
        return yield* fail(owner.threadId, "The cancelled move's queue entry changed.");
      if (entry.state !== "cancelling")
        yield* engine.dispatch(
          {
            type: "thread.move.cancel",
            threadId: ThreadId.make(owner.threadId),
            commandId: CommandId.make(`${owner.operationId}:source-reopen:${entry.revision}`),
            messageId: entry.messageId,
            expectedRevision: entry.revision,
            createdAt: yield* now,
          },
          { expectedThreadOwnership: owner },
        );
      yield* finish(owner, "cancelled");
      const finished = yield* readQueue(owner.threadId);
      if (
        !finished ||
        finished.queue.entries.some((candidate) => candidate.messageId === messageId)
      )
        return yield* fail(owner.threadId, "The cancelled move's queue entry was not cleared.");
    }
    return hold;
  });
  const acknowledgeSourceReopen = Effect.fn("ThreadMoveWorker.acknowledgeSourceReopen")(function* (
    owner: ThreadMoveOwner,
    messageId: string,
  ) {
    const hold = yield* confirmLocalSourceReopen(owner, messageId).pipe(
      Effect.tapError((error) => reportSourceReopenFailure(owner, error)),
    );
    // The receipt is persisted before removing the queue entry, so the
    // coordinator can retry even after a restart or a lost relay reply.
    const move = yield* transport.sourceReopened(owner);
    yield* assertThreadMoveIdentity(owner, move);
    if (move.phase !== "aborted" || move.sourceReopened !== true)
      return yield* fail(owner.threadId, "Reopening the source wasn’t confirmed.");
    const [binding] = hold
      ? []
      : yield* sql<{
          checkoutRoot: string;
        }>`SELECT COALESCE(t.worktree_path,p.workspace_root) AS "checkoutRoot"
          FROM projection_threads t JOIN projection_projects p USING(project_id)
          WHERE t.thread_id=${owner.threadId} AND t.deleted_at IS NULL AND p.deleted_at IS NULL`;
    const checkoutRoot =
      hold?.checkoutRoot ??
      (binding
        ? yield* resolveCheckoutPath(binding.checkoutRoot, fs, path).pipe(
            Effect.orElseSucceed(() => path.resolve(binding.checkoutRoot)),
          )
        : undefined);
    yield* sql`DELETE FROM thread_move_source_reopens WHERE operation_id=${owner.operationId}
        AND thread_id=${owner.threadId} AND relay_url=${owner.relayUrl}
        AND environment_id=${owner.environmentId} AND generation=${owner.generation}`.pipe(
      Effect.andThen(checkoutRoot ? notifyCheckoutCaptureReleased(sql, checkoutRoot) : Effect.void),
      Effect.uninterruptible,
    );
  });
  const reportFailure = Effect.fnUntraced(function* (
    owner: ThreadMoveOwner,
    error: unknown,
    side: "source" | "destination",
    attempt?: ThreadMoveAttempt,
  ) {
    if (!attempt) return;
    const destinationHistoryBlocked = side === "destination" && isProbeHistoryError(error);
    const detail = destinationHistoryBlocked
      ? `${failureDetail(error)} Cancel the move and start again.`
      : failureDetail(error);
    const requiresRetry = side === "source" && requiresSaveRetry(error);
    yield* requiresRetry || destinationHistoryBlocked ? attempt.block(detail) : attempt.end;
    const move = yield* transport.get(owner);
    yield* assertThreadMoveIdentity(owner, move);
    if (
      !["preparing", "frozen", "ready"].includes(move.phase) ||
      owner.environmentId !==
        (side === "source" ? move.sourceEnvironmentId : move.destinationEnvironmentId)
    )
      return;
    const reported = yield* transport.failed(
      owner,
      detail,
      attempt.attempt,
      requiresRetry || undefined,
    );
    yield* assertThreadMoveIdentity(owner, reported);
  });
  const source = Effect.fn("ThreadMoveWorker.source")(function* (threadId: string) {
    const fence = yield* fences.get(threadId);
    if (!fence || fence.phase === "retired") return;
    const reopening = yield* sourceReopenMessageId(fence);
    if (reopening) return yield* acknowledgeSourceReopen(fence, reopening);
    const state = yield* readQueue(threadId);
    if (!state) return;
    let head = state.queue.entries[0];
    if (!head || head.kind !== "move") return;
    const workflowReleased = assertWorkflowThreadReleased(sql, threadId).pipe(
      Effect.mapError((error) => fail(threadId, error.message)),
    );
    if (head.state === "pending") {
      yield* workflowReleased;
      if (
        !state.queue.enabled ||
        state.archivedAt !== null ||
        state.queue.handoff ||
        state.queue.awaitingTurnId ||
        (state.queue.preparation &&
          (!state.queue.preparation.settled || state.queue.preparation.state !== "ready"))
      )
        return;
      const unsettled = yield* sql`SELECT 1 FROM projection_turns WHERE thread_id=${threadId}
        AND (completed_at IS NULL OR state IN ('pending','running') OR checkpoint_status='pending')
        UNION ALL SELECT 1 FROM thread_execution_work WHERE thread_id=${threadId}
          AND (kind='workspace' OR (${!tracked} AND kind!='provider') OR completed=1)
          AND (completed=0 OR relay_completed=0) LIMIT 1`;
      if (unsettled.length) {
        const localProcesses = !tracked
          ? yield* sql`SELECT 1 FROM thread_execution_work WHERE thread_id=${threadId}
              AND kind IN ('terminal','setup') AND completed=0 LIMIT 1`
          : [];
        const detail =
          "This thread has local terminal or setup work that Launchpad cannot confirm has stopped. The move will stay queued. Cancel it to continue here.";
        if (localProcesses.length && head.detail !== detail)
          yield* engine.dispatch({
            type: "thread.move.progress",
            threadId: ThreadId.make(threadId),
            commandId: CommandId.make(NodeCrypto.randomUUID()),
            messageId: head.messageId,
            expectedRevision: head.revision,
            blocked: true,
            detail,
            createdAt: yield* now,
          });
        return;
      }
      if (
        !canTransferInstance(
          yield* registry.getInstance(state.model.instanceId),
          head.destination.kind === "vm" ? "vm" : "machine",
        )
      )
        return yield* fail(threadId, "VM moves currently require Codex or Claude.");
      yield* engine.dispatch({
        type: "thread.move.claim",
        threadId: ThreadId.make(threadId),
        commandId: CommandId.make(NodeCrypto.randomUUID()),
        messageId: head.messageId,
        expectedRevision: head.revision,
        expectedControlRevision: state.queue.revision,
        createdAt: yield* now,
      });
      head = (yield* readQueue(threadId))?.queue.entries[0];
    }
    if (!head || head.kind !== "move" || !head.operationId) return;
    const owner = { ...fence, operationId: head.operationId };
    let attempt: ThreadMoveAttempt | undefined;
    const claimed = head;
    const sourceFence = fence;
    return yield* Effect.gen(function* () {
      const head = claimed;
      let fence = sourceFence;
      const showBlocked = Effect.fnUntraced(function* (detail: string) {
        if (head.state === "blocked" && head.detail === detail) return;
        yield* engine.dispatch({
          type: "thread.move.progress",
          threadId: ThreadId.make(threadId),
          commandId: CommandId.make(`${owner.operationId}:admission-blocked:${head.revision}`),
          messageId: head.messageId,
          operationId: CommandId.make(owner.operationId),
          expectedRevision: head.revision,
          blocked: true,
          detail,
          createdAt: yield* now,
        });
      });
      const showAdmissionRejection = (error: ThreadMoveError) =>
        error.requiresRetry && head.state !== "cancelling"
          ? showBlocked(error.detail)
          : Effect.fail(error);
      const getIntent = Effect.gen(function* () {
        return (
          (yield* transferIntents.get(owner)) ??
          (yield* transferIntents.create(
            owner,
            head.state === "cancelling"
              ? ["launchpad-thread-chunks-v1"]
              : yield* transport.sourceFormats(
                  owner,
                  tracked !== (head.destination.kind === "vm") ? true : undefined,
                ),
          ))
        );
      });
      const needsDrain = fence.phase === "active" && fence.operationId !== owner.operationId;
      const cancellingVm = head.state === "cancelling" && head.destination.kind === "vm";
      let beginIntent = needsDrain ? yield* transferIntents.get(owner) : undefined;
      // A lost begin reply leaves the old fence and the new transfer intent.
      // Cancellation reconciles atomically at the relay without reading protected transfer data.
      const lookup = yield* Effect.result(
        cancellingVm
          ? Effect.succeed(null)
          : needsDrain
            ? beginIntent
              ? transport.getIfStarted(owner)
              : Effect.succeed(null)
            : transport.get(owner),
      );
      if (lookup._tag === "Failure") return yield* showAdmissionRejection(lookup.failure);
      let move = lookup.success;
      if (!move) {
        if (!cancellingVm) yield* workflowReleased;
        beginIntent ??= yield* getIntent;
        const offers = beginIntent.sourceThreadTransferFormats.includes(
          "launchpad-thread-chunks-v2",
        )
          ? { sourceThreadTransferFormats: beginIntent.sourceThreadTransferFormats }
          : {};
        const actorUserId = (head.editedBy ?? head.author)?.userId;
        if (!actorUserId)
          return yield* fail(threadId, "Sign in before moving this private thread.");
        if (head.destination.kind === "vm") {
          const admission = yield* Effect.result(
            transport.beginVm(owner, {
              actorUserId,
              cancelBeforeStart: head.state === "cancelling",
              sourceMessageId: head.messageId,
              ...offers,
            }),
          );
          if (admission._tag === "Failure") return yield* showAdmissionRejection(admission.failure);
          const result = admission.success;
          if (result.status === "quota_reached") {
            const detail =
              result.replacement?.phase === "cancelled"
                ? "VM replacement was cancelled. Cancel this move to continue here."
                : result.replacement?.phase === "waiting"
                  ? "Saving the selected VM. This move will continue after its slot is safely released."
                  : `VM limit reached (${result.reservedVms}/${result.maxVms}). Select an idle VM to replace before this move can continue.`;
            return yield* showBlocked(detail);
          }
          move = result.move;
        } else
          move = yield* transport.begin(owner, {
            actorUserId,
            destinationEnvironmentId: head.destination.environmentId,
            destinationProjectId: head.destination.projectId,
            sourceMessageId: head.messageId,
            ...offers,
          });
      }
      yield* assertThreadMoveIdentity(owner, move);
      if (move.sourceEnvironmentId !== owner.environmentId) return;
      if (
        head.destination.kind === "environment" &&
        (move.destinationEnvironmentId !== head.destination.environmentId ||
          move.destinationProjectId !== head.destination.projectId)
      ) {
        attempt = yield* attempts.begin(owner, move);
        return yield* fail(threadId, "A different destination was returned for the queued move.");
      }
      if (needsDrain) {
        const cancelling =
          move.sourceReopenRequired === true &&
          (move.phase === "aborting" || move.phase === "aborted");
        yield* fences
          .beginDrain({ ...owner, previousOperationId: fence.operationId })
          .pipe(
            Effect.tapError((error) =>
              cancelling ? reportSourceReopenFailure(owner, error) : Effect.void,
            ),
          );
        fence = (yield* fences.get(threadId))!;
      }
      if (["committed", "completed"].includes(move.phase)) {
        if (fence.phase !== "retired") yield* fences.retire(owner);
        return;
      }
      if (head.state === "cancelling" && !["aborting", "aborted"].includes(move.phase)) {
        yield* releaseCapture(owner, "cancelled");
        move = yield* transport.abort(owner);
        yield* assertThreadMoveIdentity(owner, move);
      }
      if (move.phase === "aborting" || move.phase === "aborted") {
        const sourceReopenRequired = move.sourceReopenRequired === true;
        const destinationRemoved = move.phase === "aborted";
        const canFinish = yield* Effect.gen(function* () {
          if (!(yield* releaseCapture(owner, "cancelled"))) {
            if (sourceReopenRequired)
              yield* transport.reopenBlocked(owner, "capture_stop_unconfirmed").pipe(Effect.ignore);
            return false;
          }
          if (!destinationRemoved) return false;
          if (tracked) {
            const inventory = yield* inspectVmWorkloads({ type: "inspect" });
            if (inventory.sealedBy !== null)
              yield* inspectVmWorkloads({
                type: "reopen",
                bootId: inventory.bootId,
                operationId: owner.operationId,
              });
          }
          if (sourceReopenRequired) {
            yield* sql.withTransaction(
              Effect.gen(function* () {
                yield* fences.activate(owner);
                yield* sql`INSERT INTO thread_move_source_reopens
                  (operation_id,thread_id,relay_url,environment_id,generation,message_id)
                  VALUES (${owner.operationId},${owner.threadId},${owner.relayUrl},${owner.environmentId},${owner.generation},${head.messageId})
                  ON CONFLICT(operation_id) DO NOTHING`;
                if ((yield* sourceReopenMessageId(owner)) !== head.messageId)
                  return yield* fail(
                    threadId,
                    "The retained source reopen receipt belongs to another move.",
                  );
              }),
            );
          } else yield* fences.activate(owner);
          return true;
        }).pipe(
          Effect.tapError((error) =>
            sourceReopenRequired ? reportSourceReopenFailure(owner, error) : Effect.void,
          ),
        );
        if (!canFinish) return;
        if (sourceReopenRequired) return yield* acknowledgeSourceReopen(owner, head.messageId);
        yield* commands.synchronize(threadId);
        yield* finish(owner, "cancelled");
        return;
      }
      yield* workflowReleased;
      if (head.state === "blocked" && move.phase === "preparing")
        yield* checkoutNotice(owner, false, "Preparing the destination.");
      const sourceState = move.participantStates?.find(
        (participant) =>
          participant.environmentId === owner.environmentId &&
          participant.generation === owner.generation,
      );
      const sourceProgress = move.progress?.find(
        (report) =>
          report.environmentId === owner.environmentId && report.generation === owner.generation,
      );
      const sourceFailure = sourceState?.failure;
      const retryFloor = sourceState?.resolvedBeforeAttempt ?? 0;
      const blocked = yield* attempts.blocked(owner);
      if (blocked && retryFloor <= blocked.attempt) {
        if (sourceFailure?.attempt !== blocked.attempt || !sourceFailure.requiresRetry) {
          const reported = yield* transport.failed(owner, blocked.detail, blocked.attempt, true);
          yield* assertThreadMoveIdentity(owner, reported);
        }
        return;
      }
      if (sourceFailure?.requiresRetry && retryFloor <= sourceFailure.attempt) return;
      const sourceFailed =
        sourceFailure != null &&
        (sourceFailure.requiresRetry || sourceFailure.attempt >= retryFloor) &&
        sourceFailure.attempt >= (sourceProgress?.attempt ?? 0);
      if (
        move.phase === "frozen" &&
        move.manifestArtifactId !== null &&
        move.recoveryVerified === true &&
        !sourceFailed
      )
        return;
      if (move.phase === "ready" && !sourceFailed && move.recoveryVerified === true) return;
      attempt = yield* attempts.begin(owner, move);
      const progress = makeThreadMoveProgress(
        move.progress ?? [],
        owner.environmentId,
        (report) => transport.progress(owner, report),
        attempt,
      );
      // Repair the exact saved archive even when a failed commit left a retained error.
      if (move.manifestArtifactId !== null && (move.recoveryVerified !== true || sourceFailed)) {
        const sourcePath = operationPath(owner, "source");
        if (!(yield* fs.exists(sourcePath)))
          return yield* fail(
            threadId,
            "The sealed source archive is missing. Restore its saved bytes before retrying.",
            true,
          );
        const saved = yield* inspectArchive(owner, sourcePath, true);
        if (
          saved.sha256 !== move.manifestSha256 ||
          saved.manifest.history.environmentId !== owner.environmentId ||
          saved.manifest.history.sourceSequence !== move.sourceCursor
        )
          return yield* fail(
            threadId,
            "The published move no longer matches its sealed source.",
            true,
          );
        yield* verifySourceOwner(owner, saved);
        if (move.recoveryVerified !== true) {
          if (!(yield* frozenCheckpointPublished(owner, saved))) return;
          const receipt = yield* transport.publish(owner, move.manifestArtifactId);
          if (receipt.manifestArtifactId !== move.manifestArtifactId)
            return yield* fail(threadId, "The recovery receipt belongs to another move archive.");
        }
        if (!sourceFailed) return;
        const retained = yield* transport.get(owner);
        yield* assertThreadMoveIdentity(owner, retained);
        if (
          retained.manifestArtifactId !== move.manifestArtifactId ||
          retained.manifestSha256 !== saved.sha256 ||
          retained.recoveryVerified !== true
        )
          return yield* fail(threadId, "The frozen recovery save has not been verified.");
        yield* progress.stage("uploading");
        // This receipt supersedes only the source's prior failed attempt.
        return;
      }
      // The destination verifies its local checkpoint before committing ownership.
      if (move.phase === "ready") return;
      // Failure details live in relay placement state. Appending local queue
      // events here would invalidate the immutable source sequence being moved.
      if (move.failureDetail && move.phase !== "preparing" && !sourceFailed) return;
      const intent = beginIntent ?? (yield* getIntent);
      if (move.transferEncodingPolicy === null) {
        move = yield* transport.selectEncoding(owner);
        yield* assertThreadMoveIdentity(owner, move);
        if (move.transferEncodingPolicy === null) return;
        if (move.transferEncodingPolicy === undefined) {
          const error = fail(threadId, "This move’s transfer encoding wasn’t confirmed.");
          return yield* error;
        }
      }
      const encodingPolicy = yield* decodeEncodingPolicy(
        move.transferEncodingPolicy === undefined ? "v1-64MiB" : move.transferEncodingPolicy,
      ).pipe(
        Effect.mapError(() => fail(threadId, "An unsupported transfer encoding was selected.")),
      );
      if (
        intent.transferEncodingPolicy !== null &&
        intent.transferEncodingPolicy !== encodingPolicy
      ) {
        const error = fail(
          threadId,
          "This move's transfer encoding changed. Cancel it and start a new move.",
        );
        return yield* error;
      }
      const repositoryCanonicalKeys = move.repositoryCanonicalKeys;
      const baseRepository =
        encodingPolicy === "workspace-git-thin-v4-8MiB"
          ? threadGithubRepository(repositoryCanonicalKeys)
          : undefined;
      const priorCapture = yield* captures.get(owner.operationId);
      const sealedSha256 =
        priorCapture?.releaseOutcome === "sealed" ? priorCapture.manifestSha256! : undefined;
      const prepared = sealedSha256 === undefined ? yield* prepareCapture(owner) : null;
      const startsFromBranch =
        head.destination.kind === "vm" && head.destination.startFrom !== undefined;
      const drain = startsFromBranch ? null : prepared;
      if (drain) {
        const admitted = yield* captures.acquireDrain({ ...owner, ...drain }).pipe(
          Effect.as(true),
          Effect.catchTag(
            "CheckoutCaptureError",
            Effect.fnUntraced(function* (error) {
              if (!error.waitingForCheckout) return yield* error;
              yield* checkoutNotice(owner, true, error.message);
              return false;
            }),
          ),
        );
        if (!admitted) return;
      }
      const [runtime] = yield* sql<{
        status: string;
      }>`SELECT status FROM provider_session_runtime WHERE thread_id=${threadId}`;
      const providerWork =
        yield* sql`SELECT 1 FROM thread_execution_work WHERE thread_id=${threadId}
      AND generation=${owner.generation} AND kind='provider' AND completed=0 LIMIT 1`;
      if (
        providerWork.length ||
        (runtime && runtime.status !== "stopped") ||
        (yield* provider.listSessions()).some((session) => session.threadId === threadId)
      )
        yield* provider.stopSession({ threadId: ThreadId.make(threadId) });
      if (runtime || providerWork.length) {
        if (!provider.flushRuntimeEvents)
          return yield* fail(threadId, "Stopped provider output has not been confirmed.");
        yield* provider.flushRuntimeEvents(ThreadId.make(threadId));
        const [session] =
          yield* sql`SELECT thread_id AS "threadId",status,provider_name AS "providerName",provider_instance_id AS "providerInstanceId",
        runtime_mode AS "runtimeMode",active_turn_id AS "activeTurnId",last_error AS "lastError",updated_at AS "updatedAt"
        FROM projection_thread_sessions WHERE thread_id=${threadId}`;
        if (session && session.status !== "stopped")
          yield* engine.dispatch({
            type: "thread.session.set",
            commandId: CommandId.make(`${owner.operationId}:source-stopped`),
            threadId: ThreadId.make(threadId),
            createdAt: yield* now,
            session: yield* decodeSession({
              ...session,
              status: "stopped",
              activeTurnId: null,
              lastError: null,
              updatedAt: yield* now,
            }),
          });
      }
      yield* terminals.close({ threadId: ThreadId.make(threadId), waitForProcessExit: true });
      if (tracked) {
        const inventory = yield* inspectVmWorkloads({ type: "inspect" });
        const stopped = yield* inspectVmWorkloads({
          type: "stop",
          bootId: inventory.bootId,
          operationId: owner.operationId,
        });
        if (!stopped.stopped) return;
      }
      yield* execution.confirmProcessesStopped(threadId, tracked ? "vm" : "provider");
      if (move.manifestArtifactId === null) yield* progress.stage("capturing");
      if (drain) {
        const ready = yield* enterCapture(owner, drain).pipe(
          Effect.as(true),
          Effect.catchTag(
            "CheckoutCaptureError",
            Effect.fnUntraced(function* (error) {
              if (!error.waitingForCheckout) return yield* error;
              yield* checkoutNotice(owner, true, error.message);
              return false;
            }),
          ),
        );
        if (!ready) return;
      }
      yield* checkoutNotice(owner, false, "Preparing the source snapshot.");
      const saved = yield* Effect.gen(function* () {
        const saved = yield* sourceArchive(
          owner,
          sealedSha256,
          head.destination,
          encodingPolicy !== "v1-64MiB" && encodingPolicy !== "workspace-raw-v2-8MiB",
          baseRepository,
          repositoryCanonicalKeys,
          prepared?.checkoutRoot,
        );
        // Reused archives must still match the exact frozen placement and event head.
        yield* verifySourceOwner(owner, saved);
        if (!startsFromBranch) {
          const hold = yield* captures.release(owner, {
            outcome: "sealed",
            manifestSha256: saved.sha256,
          });
          yield* notifyCheckoutCaptureReleased(sql, hold.checkoutRoot);
        }
        return saved;
      }).pipe(
        Effect.tapError(() =>
          Effect.gen(function* () {
            const hold = yield* captures.get(owner.operationId);
            // A typed local failure arrives only after the copy's child work settled.
            // Interruption deliberately retains the hold for recovery.
            if (hold?.phase === "capturing") {
              yield* captures.release(owner, { outcome: "failed", expectedPhase: "capturing" });
              yield* notifyCheckoutCaptureReleased(sql, hold.checkoutRoot);
            }
          }),
        ),
      );
      yield* transferIntents.bind(owner, encodingPolicy, saved.sha256);
      yield* history.synchronize(threadId);
      if (move.phase === "preparing") {
        move = yield* transport.freeze(owner, {
          sourceCursor: saved.manifest.history.sourceSequence,
          manifestSha256: saved.sha256,
          attempt: attempt.attempt,
        });
        yield* assertThreadMoveIdentity(owner, move);
      }
      if (
        move.manifestSha256 !== saved.sha256 ||
        move.sourceCursor !== saved.manifest.history.sourceSequence
      )
        return yield* fail(threadId, "The frozen source changed after the move began.");
      // Publication verifies every artifact. Keep the source frozen while the destination imports it.
      if (move.manifestArtifactId !== null) return;
      if (!(yield* frozenCheckpointPublished(owner, saved))) return;
      yield* progress.stage("packing");
      const pack =
        encodingPolicy === "v1-64MiB" ? packThreadTransferArchive : packThreadTransferArchiveV2;
      const packed = yield* pack({
        archiveDirectory: saved.directory,
        scratchRoot: path.join(root, "chunks"),
        expectedManifestSha256: saved.sha256,
      });
      yield* Effect.gen(function* () {
        yield* progress.stage("uploading", {
          bytes: packed.uploads.reduce((sum, file) => sum + file.sizeBytes, 0),
          artifacts: packed.uploads.length,
        });
        yield* Effect.forEach(
          packed.uploads,
          Effect.fnUntraced(function* (file) {
            const expected = {
              artifactId: file.artifactId,
              operationId: owner.operationId,
              kind: file.kind,
              sha256: file.sha256,
              sizeBytes: file.sizeBytes,
            };
            const receipt = yield* transport.upload(owner, expected, fs.stream(file.path));
            if (
              receipt.threadId !== threadId ||
              receipt.artifactId !== expected.artifactId ||
              receipt.operationId !== owner.operationId ||
              receipt.sha256 !== expected.sha256 ||
              receipt.kind !== expected.kind ||
              receipt.sizeBytes !== expected.sizeBytes ||
              receipt.state !== "complete"
            )
              return yield* fail(
                threadId,
                "The move upload receipt does not match its saved bytes.",
              );
            yield* progress.verified(file.artifactId, file.sizeBytes);
          }),
          { concurrency: 4, discard: true },
        );
        const receipt = yield* transport.publish(owner, packed.artifactId);
        if (
          receipt.manifestArtifactId !== packed.artifactId ||
          receipt.artifactCount !== packed.uploads.length
        )
          return yield* fail(threadId, "The complete move archive wasn’t verified.");
      }).pipe(
        Effect.ensuring(fs.remove(packed.directory, { recursive: true }).pipe(Effect.ignore)),
      );
    }).pipe(
      Effect.tapError(() =>
        Effect.gen(function* () {
          const hold = yield* captures.get(owner.operationId);
          if (hold?.phase === "draining") yield* releaseCapture(owner, "failed");
        }).pipe(Effect.ignore),
      ),
      Effect.tapError((error) =>
        reportFailure(owner, error, "source", attempt).pipe(Effect.ignore),
      ),
    );
  });
  const destinationArchive = Effect.fnUntraced(function* (
    owner: ThreadMoveOwner,
    manifestArtifactId: string,
    expectedSha256: string,
    progress: ReturnType<typeof makeThreadMoveProgress>,
    encodingPolicy: ThreadTransferEncodingPolicy,
  ) {
    const target = operationPath(owner, "destination");
    const inspectReceived = Effect.fnUntraced(function* (directory: string) {
      const saved = yield* inspectArchive(owner, directory);
      if (saved.sha256 !== expectedSha256)
        return yield* fail(owner.threadId, "The received move archive changed.");
      const workspace = saved.manifest.workspace;
      if (
        (workspace.gitBackedPaths !== undefined &&
          (encodingPolicy === "v1-64MiB" || encodingPolicy === "workspace-raw-v2-8MiB")) ||
        (workspace.baseCommit !== undefined && encodingPolicy !== "workspace-git-thin-v4-8MiB")
      )
        return yield* fail(owner.threadId, "The received move archive uses a different format.");
      return saved;
    });
    if (yield* fs.exists(target)) return yield* inspectReceived(target);
    yield* fs.makeDirectory(path.join(root, "downloads"), { recursive: true, mode: 0o700 });
    return yield* Effect.scoped(
      Effect.gen(function* () {
        const staging = yield* fs.makeTempDirectoryScoped({
          directory: path.join(root, "downloads"),
          prefix: "receive-",
        });
        const manifestBody = yield* transport.artifact(owner, manifestArtifactId);
        let manifestBytes = 0;
        const parts = yield* manifestBody.pipe(
          Stream.mapEffect((part) => {
            manifestBytes += part.length;
            return manifestBytes > 32 * 1024 * 1024
              ? Effect.fail(fail(owner.threadId, "The move index is too large."))
              : Effect.succeed(part);
          }),
          Stream.runCollect,
        );
        const bytes = new Uint8Array(manifestBytes);
        let offset = 0;
        for (const part of parts) {
          bytes.set(part, offset);
          offset += part.length;
        }
        const manifest = yield* decodeChunks(new TextDecoder().decode(bytes));
        const normalized = yield* Effect.try({
          try: () => normalizeThreadTransferManifest(manifest),
          catch: () => fail(owner.threadId, "The move index has invalid files, objects or ranges."),
        });
        if (
          manifest.threadId !== owner.threadId ||
          manifest.operationId !== owner.operationId ||
          manifest.generation + 1 !== owner.generation ||
          manifest.transferManifestSha256 !== expectedSha256 ||
          manifest.format !== threadTransferFormatForPolicy(encodingPolicy) ||
          normalized.objects.some((object) => object.artifactId === manifestArtifactId)
        )
          return yield* fail(
            owner.threadId,
            "The move index belongs to another placement or exceeds its limit.",
          );
        const chunks = normalized.objects;
        yield* progress.stage("downloading", {
          bytes: manifestBytes + chunks.reduce((sum, chunk) => sum + chunk.sizeBytes, 0),
          artifacts: chunks.length + 1,
        });
        yield* progress.verified(manifestArtifactId, manifestBytes);
        yield* Effect.forEach(
          chunks,
          Effect.fnUntraced(function* (chunk) {
            const digest = NodeCrypto.createHash("sha256");
            let written = 0;
            const body = yield* transport.artifact(owner, chunk.artifactId);
            yield* Effect.scoped(
              Effect.gen(function* () {
                const output = yield* fs.open(path.join(staging, chunk.artifactId), {
                  flag: "wx",
                  mode: 0o600,
                });
                yield* body.pipe(
                  Stream.runForEach((part) =>
                    Effect.gen(function* () {
                      written += part.length;
                      if (written > chunk.sizeBytes)
                        return yield* fail(
                          owner.threadId,
                          "A move chunk exceeds its immutable size.",
                        );
                      digest.update(part);
                      yield* output.writeAll(part);
                    }),
                  ),
                  Effect.timeout(THREAD_MOVE_ARTIFACT_TIMEOUT),
                );
                yield* output.sync;
              }),
            );
            if (written !== chunk.sizeBytes || digest.digest("hex") !== chunk.sha256)
              return yield* fail(owner.threadId, "A move chunk failed verification.");
            yield* progress.verified(chunk.artifactId, written);
          }),
          { concurrency: 4, discard: true },
        );
        const directory = yield* materializeThreadTransferChunks({
          manifest,
          chunkDirectory: staging,
          destinationRoot: path.join(root, "staging"),
          threadId: owner.threadId,
          operationId: owner.operationId,
          transferManifestSha256: expectedSha256,
        });
        const saved = yield* inspectReceived(directory).pipe(
          Effect.onError(() => fs.remove(directory, { recursive: true }).pipe(Effect.ignore)),
        );
        yield* fs.makeDirectory(path.dirname(target), { recursive: true, mode: 0o700 });
        yield* fs.rename(directory, target);
        yield* Effect.scoped(
          fs
            .open(path.dirname(target), { flag: "r" })
            .pipe(Effect.flatMap((handle) => handle.sync)),
        );
        return { ...saved, directory: target };
      }),
    );
  });
  const rollbackDestination = Effect.fn("ThreadMoveWorker.rollbackDestination")(function* (
    owner: ThreadMoveOwner,
    move: import("@t3tools/contracts/relay").RelayThreadMove,
  ) {
    // A guest cannot attest deletion of its own compute. The host coordinator
    // owns VM cancellation; ordinary environments can attest local rollback.
    if (tracked)
      return yield* fail(owner.threadId, "Waiting for the VM host to confirm destination removal.");
    const fence = yield* fences.get(owner.threadId);
    const claim = yield* claims.get(owner.operationId);
    if (
      fence?.operationId === owner.operationId &&
      fence.phase !== "frozen" &&
      fence.phase !== "retired"
    )
      return yield* fail(owner.threadId, "Destination work is not fenced for cancellation.");
    if (claim && (claim.phase !== "released" || claim.releaseReason !== "cancelled")) {
      if (!move.manifestSha256)
        return yield* fail(owner.threadId, "Destination rollback is missing its recovery archive.");
      const saved = yield* inspectArchive(owner, operationPath(owner, "destination"));
      if (saved.sha256 !== move.manifestSha256)
        return yield* fail(owner.threadId, "Destination rollback archive changed.");
      yield* makeThreadCheckoutInstaller(sql)
        .rollback({
          ...owner,
          projectId: move.destinationProjectId,
          manifestSha256: saved.sha256,
          workspace: saved.manifest.workspace,
          stagedWorkspaceRoot: saved.directory,
          worktreesRoot: config.worktreesDir,
          recoveryRoot: path.join(root, "recovery"),
        })
        .pipe(Effect.provideContext(context));
    }
    const aborted = move.phase === "aborted" ? move : yield* transport.removed(owner);
    yield* assertThreadMoveIdentity(owner, aborted);
    yield* makeThreadTransferAborts(sql).record(owner, aborted);
  });
  const inspectDestinationHistory = Effect.fnUntraced(function* (
    saved: Effect.Success<ReturnType<typeof inspectArchive>>,
    repository: string | undefined,
  ) {
    const history = yield* inspectThreadHistoryArchive({
      owner: saved.manifest.history,
      manifest: saved.manifest.history,
      directory: path.join(saved.directory, "history"),
    }).pipe(Effect.provideContext(context));
    let model: ModelSelection | undefined;
    let projectId: string | undefined;
    yield* history.events.pipe(
      Stream.runForEach((event) =>
        Effect.sync(() => {
          if (event.type === "thread.created" || event.type === "thread.placement-imported")
            projectId = event.payload.projectId;
          if (
            (event.type === "thread.created" || event.type === "thread.meta-updated") &&
            event.payload.modelSelection
          )
            model = event.payload.modelSelection;
        }),
      ),
    );
    if (repository && projectId === `vm:${history.manifest.threadId}`)
      yield* verifyLegacyVmReturn(
        repository,
        path.join(saved.directory, "workspace"),
        saved.manifest.workspace,
      ).pipe(Effect.provideContext(context));
    return model;
  });
  const verifyInstalledEnvironment = Effect.fnUntraced(function* (
    owner: ThreadMoveOwner,
    manifestSha256: string | null,
  ) {
    if (tracked) return;
    const claim = yield* claims.get(owner.operationId);
    if (claim?.phase !== "installed" || claim.manifestSha256 !== manifestSha256)
      return yield* fail(owner.threadId, "The move is missing its installed checkout.");
    if (yield* verifyCheckoutEnvironment(claim).pipe(Effect.provideContext(context))) return;
    const saved = yield* inspectArchive(owner, operationPath(owner, "destination"));
    if (saved.sha256 !== manifestSha256)
      return yield* fail(
        owner.threadId,
        "The destination archive changed. Restore it before retrying.",
      );
    yield* inspectDestinationHistory(saved, claim.repositoryRoot);
    yield* verifyEnvironmentFileIgnores(
      claim.checkoutPath,
      saved.manifest.workspace.environmentFiles,
    ).pipe(Effect.provideContext(context));
  });
  const destination = Effect.fn("ThreadMoveWorker.destination")(function* (owner: ThreadMoveOwner) {
    let attempt: ThreadMoveAttempt | undefined;
    return yield* Effect.gen(function* () {
      const move = yield* transport.get(owner);
      yield* assertThreadMoveIdentity(owner, move);
      if (owner.environmentId !== move.destinationEnvironmentId) return;
      const previous = yield* fences.get(owner.threadId);
      if (move.phase === "completed") {
        if (previous?.operationId === owner.operationId && previous.phase === "frozen") {
          yield* verifyInstalledEnvironment(owner, move.manifestSha256);
          yield* assertThreadTransferProbeCheckpoint({
            operationId: owner.operationId,
            stateDir: config.stateDir,
          }).pipe(Effect.provideContext(context));
          if (tracked) {
            const claim = yield* claims.get(owner.operationId);
            if (!claim || claim.phase !== "installed")
              return yield* fail(
                owner.threadId,
                "The completed move is missing its checkout claim.",
              );
            yield* configureThreadVmRepository(owner, claim.checkoutPath).pipe(
              Effect.provideContext(context),
            );
          }
          yield* fences.activate(owner);
        }
        if (previous?.operationId === owner.operationId) yield* finish(owner, "completed");
        return;
      }
      if (move.phase === "preparing") return;
      if (move.phase === "aborting" || move.phase === "aborted")
        return yield* rollbackDestination(owner, move);
      if (!move.manifestArtifactId || !move.manifestSha256 || move.sourceCursor === null) return;
      const identity = {
        ...owner,
        threadId: ThreadId.make(owner.threadId),
        projectId: move.destinationProjectId,
        manifestSha256: move.manifestSha256,
        stateDir: config.stateDir,
      };
      const activate = Effect.gen(function* () {
        const committed = move.phase === "committed" ? move : yield* transport.commit(owner);
        yield* assertThreadMoveIdentity(owner, committed);
        if (!["committed", "completed"].includes(committed.phase))
          return yield* fail(owner.threadId, "The destination doesn’t own the thread yet.");
        yield* verifyInstalledEnvironment(owner, move.manifestSha256);
        const activated = yield* transport.activate(owner);
        yield* assertThreadMoveIdentity(owner, activated);
        if (activated.phase !== "completed")
          return yield* fail(
            owner.threadId,
            "Opening the thread at the destination isn’t confirmed yet.",
          );
        yield* verifyInstalledEnvironment(owner, move.manifestSha256);
        yield* fences.activate(owner);
        yield* finish(owner, "completed");
      });
      // Once the relay accepted readiness, only recover the fenced handoff.
      // Re-entering pending auth here cannot succeed and can replay setup/probes.
      if (move.phase === "ready" || move.phase === "committed") {
        attempt = yield* attempts.begin(owner, move);
        yield* verifyInstalledEnvironment(owner, move.manifestSha256);
        yield* assertThreadTransferReady(identity).pipe(Effect.provideContext(context));
        const progress = makeThreadMoveProgress(
          move.progress ?? [],
          owner.environmentId,
          (report) => transport.progress(owner, report),
          attempt,
        );
        if (move.phase === "ready") {
          yield* progress.stage("activating");
          const ready = yield* transport.ready(owner, {
            sourceCursor: move.sourceCursor,
            manifestSha256: move.manifestSha256,
            attempt: attempt.attempt,
            destinationVerifiedCommit: true,
          });
          yield* assertThreadMoveIdentity(owner, ready);
          if (ready.recoveryVerified !== true) return;
        }
        yield* activate;
        return;
      }
      // The persisted child/setup owner, rather than presentation errors, prevents replay.
      const blocked = yield* attempts.blocked(owner);
      if (blocked) {
        if (
          !move.participantStates?.some(
            (participant) =>
              participant.environmentId === owner.environmentId &&
              participant.generation === owner.generation &&
              participant.failure?.attempt === blocked.attempt,
          )
        ) {
          const reported = yield* transport.failed(owner, blocked.detail, blocked.attempt);
          yield* assertThreadMoveIdentity(owner, reported);
        }
        return;
      }
      const held = yield* sql`SELECT 1 FROM thread_transfer_readiness
        WHERE operation_id=${owner.operationId} AND
          ((provider_probe_attempt_id IS NOT NULL AND stopped_probe_preflight_fingerprint IS NULL)
            OR (phase='started' AND setup_succeeded=0)) LIMIT 1`;
      if (held.length) {
        if (move.failureDetail) return;
        attempt = yield* attempts.begin(owner, move);
        return yield* fail(
          owner.threadId,
          "Destination setup or native validation has no confirmed exit; cleanup remains held.",
        );
      }
      attempt = yield* attempts.begin(owner, move, { resumeWaiting: true });
      let progress = makeThreadMoveProgress(
        move.progress ?? [],
        owner.environmentId,
        (report) => transport.progress(owner, report),
        attempt,
      );
      const checkAuth = Effect.fnUntraced(function* (driver?: ThreadTransferDriver) {
        if (!tracked || driver === "claudeAgent") return true;
        const vm = yield* readInstalledThreadVm().pipe(Effect.provideContext(context));
        if (
          !vm ||
          vm.scope.generation <= 1 ||
          vm.scope.threadId !== owner.threadId ||
          vm.scope.generation !== owner.generation ||
          vm.operationId !== owner.operationId ||
          vm.environmentId !== owner.environmentId ||
          vm.environmentId !== (yield* environmentIdentity.getEnvironmentId) ||
          vm.relayUrl !== owner.relayUrl ||
          move.destinationProjectId !== `vm:${owner.threadId}`
        )
          return yield* fail(
            owner.threadId,
            "The VM move does not match its installed enrollment.",
          );
        if (Option.isNone(vmAuth))
          return yield* fail(owner.threadId, "This VM cannot verify its Codex account.");
        const auth = yield* vmAuth.value
          .readiness(vm, {
            operationId: owner.operationId,
            allocationId: vm.scope.allocationId,
            environmentId: vm.environmentId,
            generation: owner.generation,
            instanceId: "codex",
          })
          .pipe(
            Effect.mapError(() =>
              fail(owner.threadId, "Could not verify Codex sign-in in this VM."),
            ),
          );
        if (auth._tag === "Unavailable") return yield* fail(owner.threadId, auth.message);
        if (auth._tag === "Waiting") {
          yield* progress.waitForAuth(auth.reason);
          return false;
        }
        return true;
      });
      if (!(yield* checkAuth(move.providerInstanceId))) return;
      if (attempt.report?.waitingForAuth != null) {
        attempt = yield* attempts.begin(owner, move);
        progress = makeThreadMoveProgress(
          move.progress ?? [],
          owner.environmentId,
          (report) => transport.progress(owner, report),
          attempt,
        );
      }
      const validateProject = Effect.gen(function* () {
        if (tracked) return;
        const installed = yield* claims.get(owner.operationId);
        if (installed?.phase === "installed") return installed.repositoryRoot;
        const [project] = yield* sql<{ root: string }>`SELECT workspace_root AS root
          FROM projection_projects WHERE project_id=${move.destinationProjectId} AND deleted_at IS NULL`;
        if (!project)
          return yield* fail(owner.threadId, "The destination project no longer exists.");
        const projectRoot = yield* fs.realPath(project.root);
        if (
          (yield* fs.realPath(
            yield* workspaceGitText(projectRoot, ["rev-parse", "--show-toplevel"]).pipe(
              Effect.provideContext(context),
            ),
          )) !== projectRoot
        )
          return yield* fail(
            owner.threadId,
            "The destination project must point to a Git checkout root.",
          );
        const repository = yield* repositories.resolve(projectRoot, { refresh: true });
        if (!move.repositoryCanonicalKeys?.length)
          return yield* fail(owner.threadId, "The transferred repository wasn’t confirmed.");
        if (!repository || !move.repositoryCanonicalKeys.includes(repository.canonicalKey))
          return yield* fail(
            owner.threadId,
            "The destination project no longer matches the transferred repository. Its local files were left untouched.",
          );
        return projectRoot;
      });
      const repositoryRoot = yield* validateProject;
      const claim = yield* claims.get(owner.operationId);
      const installedBaseline =
        claim?.phase === "installed"
          ? yield* sql`SELECT 1 FROM thread_transfer_baselines WHERE operation_id=${owner.operationId}
            AND thread_id=${owner.threadId} AND generation=${owner.generation}
            AND manifest_sha256=${move.manifestSha256} AND source_environment_id=${move.sourceEnvironmentId}
            AND source_sequence=${move.sourceCursor} AND native_runtime_json IS NOT NULL`
          : [];
      if (claim?.phase === "installed" && installedBaseline.length) {
        yield* verifyInstalledEnvironment(owner, move.manifestSha256);
        // A later auth wait keeps the existing imported baseline and checkout receipts.
        yield* readThreadTransferInstallation(identity).pipe(Effect.provideContext(context));
      } else {
        yield* progress.stage("downloading");
        if (move.transferEncodingPolicy === null) return;
        const encodingPolicy = yield* decodeEncodingPolicy(
          move.transferEncodingPolicy === undefined ? "v1-64MiB" : move.transferEncodingPolicy,
        );
        const saved = yield* destinationArchive(
          owner,
          move.manifestArtifactId,
          move.manifestSha256,
          progress,
          encodingPolicy,
        );
        if (
          saved.manifest.history.environmentId !== move.sourceEnvironmentId ||
          saved.manifest.history.sourceSequence !== move.sourceCursor
        )
          return yield* fail(
            owner.threadId,
            "The destination archive has a different frozen source.",
          );
        if (!tracked) yield* fences.prepare({ ...owner, projectId: move.destinationProjectId });
        yield* progress.stage("installing");
        const model = yield* inspectDestinationHistory(saved, repositoryRoot);
        const githubRepository = threadGithubRepository(move.repositoryCanonicalKeys);
        const instance = model && (yield* registry.getInstance(model.instanceId));
        const driver = instance && threadTransferDriver(instance.driverKind);
        if (!model || !instance || !driver)
          return yield* fail(
            owner.threadId,
            "The moved thread does not have a supported Codex or Claude instance.",
          );
        const freshCheckoutRoot = tracked
          ? yield* prepareThreadVmMoveWorkspace(owner, move.destinationProjectId).pipe(
              Effect.provideContext(context),
            )
          : undefined;
        if (tracked) yield* fences.prepare({ ...owner, projectId: move.destinationProjectId });
        yield* validateProject;
        if (claim?.phase === "installing")
          yield* makeThreadCheckoutInstaller(sql)
            .reconcile({
              ...owner,
              projectId: move.destinationProjectId,
              manifestSha256: saved.sha256,
              workspace: saved.manifest.workspace,
              stagedWorkspaceRoot: saved.directory,
              worktreesRoot: config.worktreesDir,
            })
            .pipe(Effect.provideContext(context));
        yield* installThreadTransferArchive({
          source: saved.manifest.history,
          destination: { ...owner, projectId: move.destinationProjectId },
          manifestSha256: saved.sha256,
          artifactDirectory: saved.directory,
          recoveryRoot: path.join(root, "recovery"),
          worktreesRoot: config.worktreesDir,
          stateDir: config.stateDir,
          attachmentsDir: config.attachmentsDir,
          providerInstanceId: model.instanceId,
          codexVersion: CODEX_CONVERSATION_TRANSFER_VERSION,
          importedAt: yield* now,
          ...(freshCheckoutRoot ? { freshCheckoutRoot } : {}),
          ...(tracked || driver !== "codex" ? {} : { useLocalCodexAccount: true }),
          ...(instance.conversationEnvironment
            ? { conversationEnvironment: instance.conversationEnvironment }
            : {}),
          ...(tracked && githubRepository
            ? {
                fetchBase: (checkout: string, commit: string) =>
                  fetchThreadVmRepositoryCommit(githubRepository)(checkout, commit).pipe(
                    Effect.provideContext(context),
                  ),
              }
            : {}),
        }).pipe(Effect.provideContext(context));
        if (freshCheckoutRoot)
          yield* configureThreadVmRepository(owner, freshCheckoutRoot).pipe(
            Effect.provideContext(context),
          );
      }
      if (!(yield* checkAuth(yield* installedDriver(owner.threadId)))) return;
      yield* progress.stage("setup");
      yield* prepareThreadTransfer(identity).pipe(Effect.provideContext(context));
      yield* verifyInstalledEnvironment(owner, move.manifestSha256);
      yield* progress.stage("activating");
      const ready = yield* transport.ready(owner, {
        sourceCursor: move.sourceCursor,
        manifestSha256: move.manifestSha256,
        attempt: attempt.attempt,
        destinationVerifiedCommit: true,
      });
      yield* assertThreadMoveIdentity(owner, ready);
      if (ready.recoveryVerified !== true) return;
      yield* activate;
    }).pipe(
      Effect.tapError((error) =>
        reportFailure(owner, error, "destination", attempt).pipe(Effect.ignore),
      ),
    );
  });
  return { source, destination };
});

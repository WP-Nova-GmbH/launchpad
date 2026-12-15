import * as NodeCrypto from "node:crypto";
import {
  CommandId,
  EnvironmentId,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
} from "@t3tools/contracts";
import {
  ThreadVmRestoreBoot,
  RelayThreadVmRestoreRecovery,
  RelayThreadVmRestoreImportReceipt,
  type ThreadVmWarmRestoreBootstrapReceipt,
  THREAD_ATTACHMENT_CHECKPOINT_MAX_FILES,
  THREAD_ATTACHMENT_CHECKPOINT_MAX_BYTES,
} from "@t3tools/contracts/relay";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import { ServerConfig } from "../config.ts";
import { ServerSecretStore } from "../auth/ServerSecretStore.ts";
import { ServerEnvironmentIdentity } from "../environment/ServerEnvironment.ts";
import { OrchestrationEngineService } from "../orchestration/Services/OrchestrationEngine.ts";
import { makeThreadExecutionFence } from "../persistence/ThreadExecutionFence.ts";
import { installPortableCodexHome } from "../provider/Drivers/PortableCodexHome.ts";
import { CODEX_CONVERSATION_TRANSFER_VERSION } from "../provider/Drivers/CodexConversationTransfer.ts";
import { CLAUDE_VM_HOME } from "../provider/Drivers/ClaudeHome.ts";
import { installTransferredClaude } from "./ThreadTransferInstall.ts";
import { makeExecutorRelayApiClient } from "./executorRelayClient.ts";
import { readInstalledThreadVm } from "./ThreadVmEnrollment.ts";
import { downloadThreadArtifactChunks } from "./ThreadArtifactDownload.ts";
import { materializeNativeCheckpoint } from "./ThreadNativeCheckpointTransfer.ts";
import { makeThreadNativeCheckpoint } from "./ThreadNativeCheckpoint.ts";
import { materializeAttachmentCheckpoint } from "./ThreadAttachmentCheckpointTransfer.ts";
import { collectThreadAttachmentReferences } from "./ThreadAttachmentReferences.ts";
import { installThreadAttachments } from "./ThreadAttachmentTransfer.ts";
import {
  exportThreadVmRestoreHistory,
  readThreadVmRestoreWorkspace,
} from "./ThreadVmRestoreHistory.ts";
import { materializeThreadVmIndependentHistory } from "./ThreadVmIndependentHistory.ts";
import { inspectThreadHistoryArchive } from "./ThreadHistoryArchive.ts";
import { prepareThreadVmWorkspace } from "./ThreadVmWorkspace.ts";
import { isWorkflowBeforeAgent } from "../jobs/workflowSequence.ts";
import { isWorkflowVmProvider } from "../jobs/workflowVmProviders.ts";
import { downloadThreadVmRepositoryUpload } from "./ThreadVmRepositoryUpload.ts";
import { mintThreadVmRepositoryCredential } from "./ThreadVmRepositoryCredentials.ts";
import { adoptThreadVmRestoreCheckout } from "./ThreadVmRestoreCheckout.ts";
import { ThreadHistoryBaselineImporter } from "./ThreadHistoryBaseline.ts";
import { make as makeWorkflowRunStore } from "../jobs/WorkflowRunStore.ts";
import { requireThreadVmWarmRestoreBootstrap } from "./ThreadVmRestoreIdentity.ts";
import {
  readWorkflowVmRecoveryCapsule,
  recoverWorkflowReviewGit,
  verifyRestoredWorkflowNativeHome,
} from "./ThreadVmWorkflowRestore.ts";

export const THREAD_VM_RESTORE_STATE_SECRET = "thread-vm-restore-state";
export const ThreadVmRestoreState = Schema.Struct({
  recovery: RelayThreadVmRestoreRecovery,
  receipt: RelayThreadVmRestoreImportReceipt,
  phase: Schema.Literals(["installed", "ready", "activated"]),
  workflowBase: Schema.optionalKey(
    Schema.Struct({ branch: Schema.NonEmptyString, sha: Schema.NonEmptyString }),
  ),
});
export type ThreadVmRestoreState = typeof ThreadVmRestoreState.Type;
const decodeRecovery = Schema.decodeEffect(RelayThreadVmRestoreRecovery);
const decodeState = Schema.decodeEffect(Schema.fromJsonString(ThreadVmRestoreState));
export const encodeThreadVmRestoreState = Schema.encodeEffect(
  Schema.fromJsonString(ThreadVmRestoreState),
);
const encodeRecovery = Schema.encodeEffect(Schema.fromJsonString(RelayThreadVmRestoreRecovery));
const encodeIdentity = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
export class ThreadVmRestoreInstallError extends Schema.TaggedError<ThreadVmRestoreInstallError>()(
  "ThreadVmRestoreInstallError",
  {},
) {
  override get message() {
    return "Saved conversation installation is unconfirmed. VM execution remains blocked.";
  }
}
const fail = () => new ThreadVmRestoreInstallError();
export const readThreadVmRestoreState = Effect.fn("ThreadVmRestoreInstall.read_state")(
  function* () {
    const raw = yield* (yield* ServerSecretStore).get(THREAD_VM_RESTORE_STATE_SECRET);
    return Option.isSome(raw) ? yield* decodeState(new TextDecoder().decode(raw.value)) : null;
  },
  Effect.mapError(fail),
);

/** Offline fresh guest only. Restore pinned native/chat artifacts and one saved
 * history baseline without adopting old identity, credentials or global SQL state.
 * Does not run project setup, activate ownership, or release the relay queue. */
export const installThreadVmRestoreRecovery = Effect.fn("ThreadVmRestoreInstall.install")(
  function* <E, R>(input: {
    recovery: RelayThreadVmRestoreRecovery;
    readArtifact: (id: string) => Effect.Effect<Stream.Stream<Uint8Array, E, R>, E, R>;
    workspaceRoot?: string;
    claudeHome?: string;
    warmBootstrap?: ThreadVmWarmRestoreBootstrapReceipt;
  }) {
    const recovery = yield* decodeRecovery(input.recovery),
      vm = yield* readInstalledThreadVm();
    const sql = yield* SqlClient.SqlClient,
      config = yield* ServerConfig,
      fs = yield* FileSystem.FileSystem,
      path = yield* Path.Path;
    const environmentId = yield* (yield* ServerEnvironmentIdentity).getEnvironmentId;
    const point = recovery.native,
      chat = recovery.attachments;
    const independent = recovery.independentHistory;
    const workflow = recovery.workflow;
    if (
      !vm ||
      vm.environmentId !== environmentId ||
      recovery.environmentId !== environmentId ||
      vm.operationId !== recovery.operationId ||
      vm.scope.allocationId !== recovery.scope.allocationId ||
      vm.scope.threadId !== recovery.scope.threadId ||
      vm.scope.repositoryId !== recovery.scope.repositoryId ||
      vm.scope.generation !== recovery.scope.generation
    )
      return yield* fail();
    if (
      point &&
      chat &&
      (point.threadId !== vm.scope.threadId ||
        chat.threadId !== point.threadId ||
        point.generation >= vm.scope.generation ||
        chat.generation !== point.generation ||
        chat.sourceEnvironmentId !== point.sourceEnvironmentId ||
        point.sourceEnvironmentId === environmentId ||
        chat.sourceSequence !== point.sourceSequence ||
        chat.nativeArchiveSha256 !== point.archiveSha256 ||
        (!independent && !point.captureOperationId) ||
        chat.captureOperationId !== point.captureOperationId ||
        chat.turnId !== point.turnId)
    )
      return yield* fail();
    if (
      independent &&
      (!point ||
        independent.nativeBoundary.checkpointOperationId !== point.operationId ||
        independent.nativeBoundary.sourceEnvironmentId !== point.sourceEnvironmentId ||
        independent.nativeBoundary.generation !== point.generation ||
        independent.nativeBoundary.sourceSequence !== point.sourceSequence)
    )
      return yield* fail();
    const workspaceRoot = input.workspaceRoot ?? "/workspace/project",
      projectId = ProjectId.make(`vm:${vm.scope.threadId}`);
    const boot = {
      version: 1 as const,
      operationId: vm.operationId,
      allocationId: vm.scope.allocationId,
      threadId: vm.scope.threadId,
      generation: vm.scope.generation,
    };
    const savedSource = input.warmBootstrap?.source;
    if (workflow) {
      const { binding, manifest } = workflow;
      const savedBoot = input.warmBootstrap?.boot;
      if (
        !savedBoot ||
        !savedSource ||
        recovery.reset ||
        independent ||
        savedBoot.threadId !== boot.threadId ||
        savedBoot.operationId !== boot.operationId ||
        savedBoot.generation !== boot.generation ||
        savedBoot.allocationId !== boot.allocationId ||
        savedSource.threadId !== boot.threadId ||
        savedSource.generation !== manifest.binding.generation ||
        savedSource.allocationId !== manifest.binding.allocationId ||
        savedSource.operationId !== manifest.binding.operationId ||
        binding.environmentId !== environmentId ||
        binding.operationId !== vm.operationId ||
        binding.generation !== vm.scope.generation ||
        binding.allocationId !== vm.scope.allocationId ||
        binding.repositoryId !== vm.scope.repositoryId ||
        binding.threadId !== vm.scope.threadId ||
        binding.projectId !== projectId ||
        (point &&
          (point.sourceSequence !== workflow.sourceSequence ||
            point.generation !== savedSource.generation ||
            point.sourceEnvironmentId !== manifest.binding.environmentId ||
            point.captureOperationId !== savedSource.captureOperationId))
      )
        return yield* fail();
    } else if (!point || !chat) return yield* fail();
    const owner = {
      threadId: vm.scope.threadId,
      operationId: vm.operationId,
      generation: vm.scope.generation,
      projectId,
      environmentId,
      relayUrl: vm.relayUrl,
    };
    const fences = makeThreadExecutionFence(sql);
    const assertFrozen = Effect.gen(function* () {
      const current = yield* fences.get(owner.threadId);
      if (
        !current ||
        current.phase !== "frozen" ||
        current.operationId !== owner.operationId ||
        current.environmentId !== environmentId ||
        current.projectId !== projectId ||
        current.generation !== owner.generation ||
        current.relayUrl !== owner.relayUrl
      )
        return yield* fail();
    });
    const prior = yield* readThreadVmRestoreState();
    if (prior) {
      if (
        (yield* encodeRecovery(prior.recovery)) !== (yield* encodeRecovery(recovery)) ||
        prior.receipt.workspaceRoot !== workspaceRoot
      )
        return yield* fail();
      yield* assertFrozen;
      return prior.receipt;
    }
    const capsule = workflow
      ? yield* readWorkflowVmRecoveryCapsule(
          workflow,
          yield* input.readArtifact(workflow.manifest.state.artifactId),
        )
      : null;
    const finished = workflow?.checkpoint.finishedWorkspaceRevision !== undefined;
    if (
      capsule &&
      (capsule.run.worktreePath !== workspaceRoot ||
        (!finished &&
          (!capsule.run.providerContinuation ||
            !isWorkflowVmProvider(
              capsule.run.providerContinuation.driver,
              capsule.run.modelSelection.instanceId,
            ) ||
            (!point && !isWorkflowBeforeAgent(capsule.run)))))
    )
      return yield* fail();
    const unrelated = yield* sql`SELECT 1 FROM projection_projects WHERE project_id!=${projectId}
      UNION ALL SELECT 1 FROM projection_threads WHERE thread_id!=${owner.threadId}
      UNION ALL SELECT 1 FROM thread_execution_work WHERE completed=0 OR relay_completed=0 LIMIT 1`;
    if (unrelated.length) return yield* fail();
    if (recovery.reset) {
      const reset = recovery.reset;
      if (
        !point?.recoveryHistory ||
        !reset.repositoryUpload ||
        reset.repositoryUpload.threadId !== vm.scope.threadId ||
        reset.repositoryUpload.revision !== reset.revision ||
        (reset.repositoryUpload.branch ?? "main") !== reset.branch
      )
        return yield* fail();
      yield* Effect.scoped(
        Effect.gen(function* () {
          const repository = yield* downloadThreadVmRepositoryUpload({
            repository: reset.repositoryUpload!,
            threadId: vm.scope.threadId,
            scratchRoot: path.join(config.stateDir, "repository-upload-staging"),
            readArtifact: input.readArtifact,
          });
          const baseCommit = reset.repositoryUpload!.baseCommit;
          const base =
            baseCommit === undefined
              ? {}
              : {
                  base: {
                    commit: baseCommit,
                    token: (yield* mintThreadVmRepositoryCredential(reset.canonicalKey)).token,
                  },
                };
          yield* prepareThreadVmWorkspace(
            {
              operationId: vm.operationId,
              scope: vm.scope,
              canonicalKey: reset.canonicalKey,
              branch: reset.branch,
              revision: reset.revision,
            },
            workspaceRoot,
            "reset",
            { ...repository, ...base },
          );
        }),
      );
    }
    if ((yield* fs.realPath(workspaceRoot)) !== workspaceRoot) return yield* fail();
    const scratchRoot = path.join(config.stateDir, "restore-staging");
    yield* fs.makeDirectory(scratchRoot, { recursive: true, mode: 0o700 });
    return yield* Effect.scoped(
      Effect.gen(function* () {
        const scratch = yield* fs.makeTempDirectoryScoped({
          directory: scratchRoot,
          prefix: "restore-",
        });
        const savedDisk =
          recovery.reset || independent
            ? null
            : yield* exportThreadVmRestoreHistory({
                boot,
                ...(point
                  ? { native: point }
                  : {
                      source: {
                        threadId: savedSource!.threadId,
                        sourceEnvironmentId: workflow!.manifest.binding.environmentId,
                        generation: savedSource!.generation,
                        captureOperationId: savedSource!.captureOperationId,
                        sourceSequence: workflow!.sourceSequence,
                      },
                    }),
                ...(point && capsule
                  ? {
                      workflow: {
                        jobId: capsule.run.jobId,
                        nativeThreadId: point.nativeThreadId,
                        continuationKey: finished
                          ? null
                          : capsule.run.providerContinuation!.continuationKey,
                      },
                    }
                  : {}),
                baseDir: config.baseDir,
                workspaceRoot,
                artifactRoot: scratch,
              });
        const index = (
          receipt: NonNullable<typeof point | typeof chat>,
          maxFiles: number,
          maxBytes: number,
        ) =>
          downloadThreadArtifactChunks({
            ...receipt,
            indexArtifactId: receipt.manifestArtifactId,
            indexSha256: receipt.manifestSha256,
            scratchRoot: scratch,
            maxFiles,
            maxBytes,
            readArtifact: input.readArtifact,
          });
        const nativeChunks = point ? yield* index(point, 1029, 770 * 1024 * 1024) : null;
        const native =
          point && nativeChunks
            ? yield* materializeNativeCheckpoint({
                ...nativeChunks,
                destinationRoot: scratch,
                threadId: point.threadId,
                operationId: point.operationId,
                transferManifestSha256: nativeChunks.manifest.transferManifestSha256,
                expected: point,
              })
            : null;
        const nativeManifest = native?.header.native;
        const claudeManifest =
          nativeManifest?.format === "claude-session-v1" ? nativeManifest : undefined;
        const codexManifest =
          nativeManifest?.format === "claude-session-v1" ? undefined : nativeManifest;
        const nativeProvider = claudeManifest ? "claudeAgent" : "codex";
        if (
          native &&
          point &&
          (native.header.archiveSha256 !== point.archiveSha256 ||
            native.header.nativeManifestSha256 !== point.nativeManifestSha256 ||
            (claudeManifest?.sessionId ?? codexManifest?.threadId) !== point.nativeThreadId)
        )
          return yield* fail();
        if (workflow && nativeManifest)
          yield* verifyRestoredWorkflowNativeHome(nativeManifest, scratch);
        const chatChunks = chat
          ? yield* index(
              chat,
              THREAD_ATTACHMENT_CHECKPOINT_MAX_FILES + 2,
              THREAD_ATTACHMENT_CHECKPOINT_MAX_BYTES + 64 * 1024 * 1024,
            )
          : null;
        const attachments =
          chat && chatChunks
            ? yield* materializeAttachmentCheckpoint({
                ...chatChunks,
                destinationRoot: scratch,
                threadId: chat.threadId,
                operationId: chat.operationId,
                transferManifestSha256: chatChunks.manifest.transferManifestSha256,
                expected: chat,
              })
            : null;
        const retained = native?.recoveryHistory;
        if (
          recovery.reset &&
          (!retained ||
            !point?.recoveryHistory ||
            retained.manifest.operationId !== point.captureOperationId)
        )
          return yield* fail();
        const history = independent
          ? yield* materializeThreadVmIndependentHistory({
              threadId: owner.threadId,
              operationId: owner.operationId,
              history: independent,
              scratchRoot: scratch,
              readArtifact: input.readArtifact,
            })
          : recovery.reset
            ? retained!
            : yield* inspectThreadHistoryArchive({
                owner: savedDisk!.manifest,
                manifest: savedDisk!.manifest,
                directory: savedDisk!.directory,
              });
        const saved = independent
          ? {
              manifest: history.manifest,
              workspace: yield* readThreadVmRestoreWorkspace({
                boot: {
                  version: 1,
                  operationId: owner.operationId,
                  allocationId: vm.scope.allocationId,
                  threadId: owner.threadId,
                  generation: owner.generation,
                },
                baseDir: config.baseDir,
                workspaceRoot,
              }),
            }
          : recovery.reset
            ? {
                manifest: { ...history.manifest, operationId: vm.operationId },
                workspace: {
                  repositoryRoot: workspaceRoot,
                  checkoutPath: workspaceRoot,
                  branch: recovery.reset.branch,
                },
              }
            : savedDisk!;
        const events = yield* Stream.runCollect(history.events);
        let provider: ProviderInstanceId | undefined;
        for (const event of events)
          if (
            (event.type === "thread.created" || event.type === "thread.meta-updated") &&
            event.payload.modelSelection
          )
            provider = event.payload.modelSelection.instanceId;
        if (
          !provider ||
          (claudeManifest
            ? provider !== "claudeAgent"
            : provider !== "codex" && (provider !== "claudeAgent" || codexManifest !== undefined))
        )
          return yield* fail();
        const manifestSha256 = NodeCrypto.createHash("sha256")
          .update(
            yield* encodeIdentity({
              recovery,
              history: saved.manifest,
              workspace: saved.workspace,
            }),
          )
          .digest("hex");
        const [project] = yield* sql<{
          root: string;
        }>`SELECT workspace_root AS root FROM projection_projects WHERE project_id=${projectId} AND deleted_at IS NULL`;
        if (project && project.root !== workspaceRoot) return yield* fail();
        if (!project)
          yield* (yield* OrchestrationEngineService).dispatch({
            type: "project.create",
            commandId: CommandId.make(`${vm.operationId}:restore-project`),
            projectId,
            title: "VM workspace",
            workspaceRoot,
            createdAt: DateTime.formatIso(yield* DateTime.now),
          });
        if (!workflow || !(yield* fences.get(owner.threadId))) yield* fences.prepare(owner);
        yield* assertFrozen;
        const checkout = yield* adoptThreadVmRestoreCheckout({
          ...owner,
          ...saved.workspace,
          manifestSha256,
          worktreesRoot: config.worktreesDir,
          ...(workflow ? { retainedWorkflow: finished ? "finished" : "unfinished" } : {}),
        });
        if (
          recovery.reset &&
          (checkout.branch !== recovery.reset.branch || checkout.head !== recovery.reset.revision)
        )
          return yield* fail();
        const portable =
          !workflow && native && codexManifest
            ? yield* installPortableCodexHome({
                stateDir: config.stateDir,
                threadId: owner.threadId,
                operationId: owner.operationId,
                providerInstanceId: provider,
                transferSha256: manifestSha256,
                manifest: codexManifest,
                rolloutPath: path.join(native.nativeDirectory, "rollout.jsonl"),
                codexVersion: CODEX_CONVERSATION_TRANSFER_VERSION,
              })
            : null;
        const claude =
          !workflow && native && claudeManifest
            ? yield* installTransferredClaude({
                manifest: claudeManifest,
                archiveDirectory: native.nativeDirectory,
                environment: { CLAUDE_CONFIG_DIR: input.claudeHome ?? CLAUDE_VM_HOME },
                destinationCwd: checkout.checkoutPath,
                stateDir: config.stateDir,
                threadId: owner.threadId,
                operationId: owner.operationId,
                providerInstanceId: provider,
              })
            : null;
        const references = yield* collectThreadAttachmentReferences(
          owner.threadId,
          Stream.fromIterable(events),
        );
        if (attachments)
          yield* installThreadAttachments({
            threadId: owner.threadId,
            attachments: references,
            manifest: attachments.header.attachments,
            artifactDirectory: attachments.attachmentsDirectory,
            attachmentsDir: config.attachmentsDir,
          });
        else if (references.length > 0) return yield* fail();
        const baseline = yield* (yield* ThreadHistoryBaselineImporter).install({
          version: 1,
          manifestSha256,
          source: saved.manifest,
          destination: {
            ...owner,
            branch: checkout.branch,
            worktreePath: checkout.mode === "main" ? null : checkout.checkoutPath,
          },
          events,
          receipts: history.receipts,
          importedAt: DateTime.formatIso(yield* DateTime.now),
          ...(recovery.reset ? { resetVm: true } : {}),
          ...(independent ? { backupRecovery: true } : {}),
          nativeRuntime:
            claude ??
            (portable ? { ...portable.resumeCursor, providerInstanceId: provider } : null),
        });
        yield* assertFrozen;
        if (workflow && capsule) {
          yield* recoverWorkflowReviewGit({
            baseDir: config.baseDir,
            stateDir: config.stateDir,
            allocationId: boot.allocationId,
            capsule,
          });
          const writer = savedDisk?.workflowWriter;
          if (point && !writer) return yield* fail();
          if (point && native) {
            const restored = yield* makeThreadNativeCheckpoint(sql).capture(
              {
                threadId: owner.threadId,
                turnId: point.turnId,
                artifactRoot: path.join(config.stateDir, "native-checkpoints"),
                restoreWorkflowOperationId: owner.operationId,
              },
              Effect.fnUntraced(function* (artifactRoot) {
                const directory = path.join(artifactRoot, "conversation");
                yield* fs.copy(native.nativeDirectory, directory);
                return { directory, nativeThreadId: point.nativeThreadId };
              }),
            );
            if (
              !restored ||
              restored.nativeThreadId !== point.nativeThreadId ||
              restored.archiveSha256 !== point.archiveSha256 ||
              restored.manifestSha256 !== point.nativeManifestSha256
            )
              return yield* fail();
          }
          yield* sql.withTransaction(
            Effect.gen(function* () {
              if (point && writer)
                yield* sql`INSERT INTO provider_session_runtime
                (thread_id,provider_name,provider_instance_id,adapter_key,runtime_mode,status,last_seen_at,resume_cursor_json,runtime_payload_json)
                SELECT ${owner.threadId},${nativeProvider},${nativeProvider},${nativeProvider},
                  runtime_mode,'stopped',${DateTime.formatIso(yield* DateTime.now)},
                  ${yield* encodeIdentity(
                    claudeManifest
                      ? {
                          threadId: owner.threadId,
                          resume: claudeManifest.sessionId,
                          ...claudeManifest.resume,
                        }
                      : { threadId: point.nativeThreadId, resumePolicy: "require-existing" },
                  )},
                  ${yield* encodeIdentity(writer)}
                FROM projection_threads WHERE thread_id=${owner.threadId}
                ON CONFLICT(thread_id) DO NOTHING`;
              if (
                !(yield* (yield* makeWorkflowRunStore).restoreRecovery({
                  capsule,
                  binding: workflow.binding,
                  manifest: workflow.manifest,
                  manifestArtifactId: workflow.manifestArtifactId,
                  sourceSequence: baseline.sequence,
                }))
              )
                return yield* fail();
            }),
          );
        }
        const receipt: RelayThreadVmRestoreImportReceipt = {
          version: 1,
          operationId: owner.operationId,
          environmentId,
          scope: vm.scope,
          projectId,
          workspaceRoot,
          checkoutPath: checkout.checkoutPath,
          branch: checkout.branch,
          revision: checkout.head,
          manifestSha256,
          sourceEnvironmentId: EnvironmentId.make(
            point?.sourceEnvironmentId ?? saved.manifest.environmentId,
          ),
          sourceSequence: point?.sourceSequence ?? saved.manifest.sourceSequence,
          nativeManifestArtifactId: point?.manifestArtifactId ?? null,
          attachmentManifestArtifactId: chat?.manifestArtifactId ?? null,
          ...(workflow
            ? {
                workflowPublicationId: workflow.checkpoint.publicationId,
                workflowStateSha256: workflow.manifest.state.sha256,
              }
            : {}),
          ...(recovery.reset
            ? { repositoryBundleSha256: recovery.reset.repositoryUpload!.bundle.sha256 }
            : {}),
          sequence: baseline.sequence,
          execution: "frozen",
        };
        yield* (yield* ServerSecretStore).create(
          THREAD_VM_RESTORE_STATE_SECRET,
          new TextEncoder().encode(
            yield* encodeThreadVmRestoreState({
              recovery,
              receipt,
              phase: "installed",
              ...(capsule
                ? { workflowBase: { branch: capsule.run.baseBranch, sha: capsule.run.baseSha } }
                : {}),
            }),
          ),
        );
        return receipt;
      }),
    );
  },
  Effect.mapError(fail),
);

/** Relay-selected recovery only; the guest cannot choose a different disk or checkpoint. */
export const importInstalledThreadVmRestore = Effect.fn("ThreadVmRestoreInstall.from_relay")(
  function* (boot: ThreadVmRestoreBoot, workflow = false) {
    const vm = yield* readInstalledThreadVm();
    if (
      !vm ||
      vm.scope.threadId !== boot.threadId ||
      vm.scope.allocationId !== boot.allocationId ||
      vm.scope.generation !== boot.generation ||
      vm.operationId !== boot.operationId
    )
      return yield* fail();
    const client = yield* makeExecutorRelayApiClient({
      url: vm.relayUrl,
      issuer: vm.relayIssuer,
      environmentCredential: vm.environmentCredential,
    });
    const params = { environmentId: vm.environmentId, threadId: ThreadId.make(vm.scope.threadId) };
    const recovery = yield* client.threadEnvironment
      .getRestoreRecovery({ params, payload: { generation: vm.scope.generation } })
      .pipe(Effect.timeout("30 seconds"));
    if (
      !recovery ||
      recovery.operationId !== boot.operationId ||
      workflow !== Boolean(recovery.workflow)
    )
      return yield* fail();
    return yield* installThreadVmRestoreRecovery({
      recovery,
      ...(workflow
        ? {
            warmBootstrap: yield* Effect.tryPromise({
              try: () => requireThreadVmWarmRestoreBootstrap(boot),
              catch: fail,
            }),
          }
        : {}),
      readArtifact: (id) =>
        client.threadEnvironment
          .restoreArtifact({
            params: { ...params, operationId: boot.operationId, artifactId: id },
            query: { generation: vm.scope.generation },
          })
          .pipe(Effect.timeout("30 seconds")),
    });
  },
  Effect.mapError(fail),
);

import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  CommandId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
  type ServerProvider,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import { ServerConfig } from "../config.ts";
import { OrchestrationLayerLive } from "../orchestration/runtimeLayer.ts";
import { OrchestrationEngineService } from "../orchestration/Services/OrchestrationEngine.ts";
import { SqlitePersistenceMemory } from "../persistence/Layers/Sqlite.ts";
import { OrchestrationEventStore } from "../persistence/Services/OrchestrationEventStore.ts";
import {
  ProviderSessionRuntimeRepository,
  layer as SessionLayer,
} from "../persistence/ProviderSessionRuntime.ts";
import { makeThreadExecutionFence } from "../persistence/ThreadExecutionFence.ts";
import { ProcessRunner, layer as RunnerLayer } from "../processRunner.ts";
import * as RepositoryIdentityResolver from "../project/RepositoryIdentityResolver.ts";
import { exportClaudeConversation } from "../provider/Drivers/ClaudeConversationTransfer.ts";
import { canonicalClaudeCwd, claudeProjectDirName } from "../provider/Drivers/ClaudeProjectDir.ts";
import { makeThreadAttachmentCheckpoint } from "./ThreadAttachmentCheckpoint.ts";
import { makeThreadNativeCheckpoint } from "./ThreadNativeCheckpoint.ts";
import { makeThreadTransferArchive } from "./ThreadTransferArchive.ts";
import { installThreadTransferArchive } from "./ThreadTransferInstall.ts";
import { prepareThreadTransfer } from "./ThreadTransferReadiness.ts";
import type { ProviderInstance } from "../provider/ProviderDriver.ts";
import { ProviderInstanceRegistry } from "../provider/Services/ProviderInstanceRegistry.ts";

const at = "2026-12-08T10:00:00.000Z";
const threadId = ThreadId.make("claude-move-thread");
const instanceId = ProviderInstanceId.make("claudeAgent");
const sessionId = "2222aaaa-3333-4444-8555-666677778888";
const resumeCursor = { threadId, resume: sessionId, turnCount: 1 };
const encodeJson = Schema.encodeUnknownSync(Schema.fromJsonString(Schema.Unknown));
const history = () => Effect.succeed([{ uuid: "u1" }, { uuid: "a1" }]);
const source = {
  threadId,
  environmentId: "source",
  generation: 1,
  operationId: "8d0f1e2a-3b4c-4d5e-8f60-718293a4b5c6",
};
const gitEnv = {
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_COUNT: "0",
  GIT_AUTHOR_NAME: "Test",
  GIT_AUTHOR_EMAIL: "test@localhost",
  GIT_COMMITTER_NAME: "Test",
  GIT_COMMITTER_EMAIL: "test@localhost",
};
const environment = (root: string) =>
  Layer.mergeAll(OrchestrationLayerLive, SessionLayer).pipe(
    Layer.provide(RepositoryIdentityResolver.layer),
    Layer.provideMerge(SqlitePersistenceMemory),
    Layer.provideMerge(ServerConfig.layerTest(process.cwd(), root)),
    Layer.provideMerge(RunnerLayer),
    Layer.provideMerge(NodeServices.layer),
  );

const makeRoots = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem,
    path = yield* Path.Path,
    runner = yield* ProcessRunner;
  const root = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix: "claude-move-" }));
  const git = (cwd: string, args: ReadonlyArray<string>) =>
    runner.run({
      command: "git",
      args: ["-c", "core.hooksPath=/dev/null", ...args],
      cwd,
      env: gitEnv,
    });
  const sourceRoot = path.join(root, "source"),
    destinationRoot = path.join(root, "destination");
  yield* fs.makeDirectory(sourceRoot);
  yield* git(sourceRoot, ["init", "-b", "main"]);
  yield* fs.writeFileString(path.join(sourceRoot, "README"), "base\n");
  yield* git(sourceRoot, ["add", "."]);
  yield* git(sourceRoot, ["commit", "-m", "base"]);
  yield* git(root, ["clone", "--no-local", sourceRoot, destinationRoot]);
  const sourceEnv = { CLAUDE_CONFIG_DIR: path.join(root, "config-source"), HOME: root };
  const destinationEnv = {
    ...process.env,
    CLAUDE_CONFIG_DIR: path.join(root, "config-destination"),
    HOME: root,
  };
  const project = path.join(
    sourceEnv.CLAUDE_CONFIG_DIR,
    "projects",
    claudeProjectDirName(yield* canonicalClaudeCwd(sourceRoot), {}),
  );
  yield* fs.makeDirectory(project, { recursive: true });
  const record = (uuid: string, parentUuid: string | null, message: object) =>
    encodeJson({
      parentUuid,
      isSidechain: false,
      userType: "external",
      cwd: sourceRoot,
      sessionId,
      version: "2.1.337",
      type: parentUuid ? "assistant" : "user",
      message,
      uuid,
      timestamp: at,
    }) + "\n";
  yield* fs.writeFileString(
    path.join(project, `${sessionId}.jsonl`),
    record("u1", null, { role: "user", content: "remember the word kiwi" }) +
      record("a1", "u1", {
        id: "msg_1",
        type: "message",
        role: "assistant",
        model: "claude-test",
        content: [{ type: "text", text: "kiwi" }],
        stop_reason: "end_turn",
        usage: { input_tokens: 1, output_tokens: 1 },
      }),
  );
  return { fs, path, root, sourceRoot, destinationRoot, sourceEnv, destinationEnv };
});

const turnId = "turn-1";
const captureTurn = Effect.fnUntraced(function* (
  roots: Effect.Success<typeof makeRoots>,
  attachmentsDir: string,
) {
  const { path, root, sourceRoot, sourceEnv } = roots;
  const sql = yield* SqlClient.SqlClient;
  yield* makeThreadNativeCheckpoint(sql).captureFrozen(
    {
      threadId,
      turnId,
      operationId: source.operationId,
      artifactRoot: path.join(root, "native-checkpoint"),
    },
    (artifactRoot) =>
      exportClaudeConversation({
        environment: sourceEnv,
        sessionId,
        sourceCwd: sourceRoot,
        resumeCursor,
        artifactRoot,
        readHistory: history,
      }).pipe(
        Effect.map((archive) => ({ directory: archive.directory, nativeThreadId: sessionId })),
      ),
  );
  yield* makeThreadAttachmentCheckpoint(sql, yield* OrchestrationEventStore).capture({
    threadId,
    generation: 1,
    turnId,
    captureOperationId: source.operationId,
    artifactRoot: path.join(root, "chat-checkpoint"),
    attachmentsDir,
  });
});

const exportSource = Effect.fnUntraced(function* (
  roots: Effect.Success<typeof makeRoots>,
  withTurn: boolean,
) {
  const { path, root, sourceRoot } = roots;
  const engine = yield* OrchestrationEngineService,
    sql = yield* SqlClient.SqlClient,
    events = yield* OrchestrationEventStore;
  const projectId = ProjectId.make("source-project");
  const attachmentsDir = path.join(root, "source-state", "attachments");
  yield* roots.fs.makeDirectory(attachmentsDir, { recursive: true });
  yield* engine.dispatch({
    type: "project.create",
    commandId: CommandId.make("source-project"),
    projectId,
    title: "Source",
    workspaceRoot: sourceRoot,
    createdAt: at,
  });
  yield* engine.dispatch({
    type: "thread.create",
    commandId: CommandId.make("source-thread"),
    threadId,
    projectId,
    title: "Move this",
    modelSelection: { instanceId, model: "claude-sonnet-5-5" },
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: "main",
    worktreePath: null,
    createdAt: at,
  });
  if (withTurn)
    yield* (yield* ProviderSessionRuntimeRepository).upsert({
      threadId,
      providerName: "claudeAgent",
      providerInstanceId: instanceId,
      adapterKey: "claudeAgent",
      runtimeMode: "full-access",
      status: "stopped",
      lastSeenAt: at,
      resumeCursor,
      runtimePayload: { cwd: sourceRoot },
    });
  const fences = makeThreadExecutionFence(sql);
  const enrollment = {
    ...source,
    projectId,
    relayUrl: "https://relay.example",
    operationId: "enroll",
  };
  yield* fences.prepare(enrollment);
  yield* fences.activate(enrollment);
  yield* fences.beginDrain({ ...source, previousOperationId: "enroll" });
  yield* fences.freeze(source);
  if (withTurn) yield* captureTurn(roots, attachmentsDir);
  return yield* makeThreadTransferArchive(sql, events).exportFrozen({
    ...source,
    artifactRoot: path.join(root, "artifacts"),
    attachmentsDir,
    serverDataRoot: path.join(root, "source-state"),
    native: null,
    ...(withTurn ? { nativeCheckpointTurnId: turnId } : {}),
  });
});

const installDestination = Effect.fnUntraced(function* (
  roots: Effect.Success<typeof makeRoots>,
  saved: Effect.Success<ReturnType<typeof exportSource>>,
) {
  const { path, root } = roots;
  const engine = yield* OrchestrationEngineService,
    sql = yield* SqlClient.SqlClient;
  const destination = {
    projectId: ProjectId.make("destination-project"),
    environmentId: "destination",
    relayUrl: "https://relay.example",
    generation: 2,
  };
  yield* engine.dispatch({
    type: "project.create",
    commandId: CommandId.make("destination-project"),
    projectId: destination.projectId,
    title: "Destination",
    workspaceRoot: roots.destinationRoot,
    createdAt: at,
  });
  yield* makeThreadExecutionFence(sql).prepare({
    ...destination,
    threadId,
    operationId: source.operationId,
  });
  const installed = yield* installThreadTransferArchive({
    source,
    destination,
    manifestSha256: saved.sha256,
    artifactDirectory: saved.directory,
    recoveryRoot: path.join(root, "recovery"),
    worktreesRoot: path.join(root, "worktrees"),
    stateDir: path.join(root, "destination-state"),
    attachmentsDir: path.join(root, "destination-attachments"),
    providerInstanceId: instanceId,
    codexVersion: "unused",
    importedAt: at,
    conversationEnvironment: roots.destinationEnv,
  });
  const runtime = yield* (yield* ProviderSessionRuntimeRepository).getByThreadId({ threadId });
  return { installed, runtime };
});

const unused = () => Effect.die("Unexpected provider operation during readiness");
const claudeInstance = (conversationEnvironment: NodeJS.ProcessEnv): ProviderInstance => {
  const driverKind = ProviderDriverKind.make("claudeAgent");
  const status: ServerProvider = {
    instanceId,
    driver: driverKind,
    enabled: true,
    installed: true,
    version: "2.1.340",
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: at,
    models: [],
    slashCommands: [],
    skills: [],
  };
  return {
    instanceId,
    driverKind,
    continuationIdentity: { driverKind, continuationKey: "claude:test" },
    displayName: undefined,
    enabled: true,
    conversationEnvironment,
    snapshot: {
      getSnapshot: Effect.succeed(status),
      refresh: Effect.succeed(status),
      resolveMaintenance: unused,
      streamChanges: Stream.empty,
      applyUsageLimits: unused,
    },
    textGeneration: {
      generateCommitMessage: unused,
      generatePrContent: unused,
      generateBranchName: unused,
      generateThreadTitle: unused,
      generateApprovalVerdict: unused,
    },
    adapter: {
      provider: driverKind,
      capabilities: { sessionModelSwitch: "in-session" },
      hasSession: () => Effect.succeed(false),
      startSession: unused,
      stopSession: unused,
      sendTurn: unused,
      interruptTurn: unused,
      respondToRequest: unused,
      respondToUserInput: unused,
      listSessions: unused,
      readThread: unused,
      rollbackThread: unused,
      stopAll: unused,
      streamEvents: Stream.empty,
    },
  };
};

it.layer(Layer.merge(NodeServices.layer, RunnerLayer.pipe(Layer.provide(NodeServices.layer))))(
  "Claude thread move",
  (it) => {
    it.effect("installs a Claude conversation under the destination's config and checkout", () =>
      Effect.scoped(
        Effect.gen(function* () {
          const roots = yield* makeRoots;
          const { fs, path, root } = roots;
          const saved = yield* exportSource(roots, true).pipe(
            Effect.provide(environment(path.join(root, "source-server"))),
          );
          expect(saved.manifest.native?.format).toBe("claude-session-v1");
          yield* Effect.gen(function* () {
            const { installed, runtime } = yield* installDestination(roots, saved);
            const cwd = installed.checkoutPath;
            expect(Option.getOrThrow(runtime)).toMatchObject({
              providerName: "claudeAgent",
              status: "stopped",
              resumeCursor,
              runtimePayload: { cwd },
            });
            const installedSession = path.join(
              roots.destinationEnv.CLAUDE_CONFIG_DIR,
              "projects",
              claudeProjectDirName(yield* canonicalClaudeCwd(cwd), {}),
              `${sessionId}.jsonl`,
            );
            const installedText = yield* fs.readFileString(installedSession);
            expect(installedText).toContain(encodeJson(cwd));
            const instance = claudeInstance(roots.destinationEnv);
            const prepare = prepareThreadTransfer({
              threadId,
              operationId: source.operationId,
              generation: 2,
              manifestSha256: saved.sha256,
              stateDir: path.join(root, "destination-state"),
            }).pipe(
              Effect.provide(
                Layer.mock(ProviderInstanceRegistry)({
                  getInstance: () => Effect.succeed(instance),
                }),
              ),
            );
            yield* prepare;
            const sql = yield* SqlClient.SqlClient;
            expect(
              yield* sql`SELECT phase FROM thread_transfer_readiness WHERE operation_id=${source.operationId}`,
            ).toEqual([{ phase: "ready" }]);
            yield* fs.writeFileString(installedSession, installedText.split("\n")[0] + "\n");
            const corrupt = yield* Effect.flip(prepare);
            expect(corrupt.message).toContain("read 1 of 2 messages");
            expect(corrupt.message).toContain(
              "Source Claude: 2.1.337. Destination Claude: 2.1.340.",
            );
          }).pipe(Effect.provide(environment(path.join(root, "destination-server"))));
        }),
      ),
    );

    it.effect("moves a Claude thread with no turns without a native conversation", () =>
      Effect.scoped(
        Effect.gen(function* () {
          const roots = yield* makeRoots;
          const { fs, path, root } = roots;
          const saved = yield* exportSource(roots, false).pipe(
            Effect.provide(environment(path.join(root, "source-server"))),
          );
          expect(saved.manifest.native).toBeNull();
          const { runtime } = yield* installDestination(roots, saved).pipe(
            Effect.provide(environment(path.join(root, "destination-server"))),
          );
          expect(Option.isNone(runtime)).toBe(true);
          expect(yield* fs.exists(roots.destinationEnv.CLAUDE_CONFIG_DIR)).toBe(false);
        }),
      ),
    );
  },
);

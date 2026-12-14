import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { installClaudeConversation } from "./ClaudeConversationInstall.ts";
import {
  digestFile,
  exportClaudeConversation,
  probeClaudeConversation,
} from "./ClaudeConversationTransfer.ts";
import { canonicalClaudeCwd, claudeProjectDirName } from "./ClaudeProjectDir.ts";
import { readClaudeSessionMessages } from "./ClaudeSessionHistory.ts";

const sessionId = "2222aaaa-3333-4444-8555-666677778888";
const cursor = {
  threadId: "thread-1",
  resume: sessionId,
  resumeSessionAt: "a1",
  turnCount: 1,
  turnStartMessageIds: ["u1"],
};
const messages = [{ uuid: "u1" }, { uuid: "a1" }];
const fakeHistory =
  (result = messages) =>
  () =>
    Effect.succeed(result);
const decodeRecordCwd = Schema.decodeSync(
  Schema.fromJsonString(Schema.Struct({ cwd: Schema.String })),
);
const recordCwd = (line: string) => decodeRecordCwd(line).cwd;

const sessionText = (cwd: string) =>
  [
    { type: "file-history-snapshot", messageId: "u1", snapshot: { trackedFileBackups: {} } },
    {
      parentUuid: null,
      isSidechain: false,
      userType: "external",
      cwd,
      sessionId,
      version: "2.1.336",
      type: "user",
      message: { role: "user", content: "remember the word kiwi" },
      uuid: "u1",
      timestamp: "2026-12-07T10:00:00.000Z",
    },
    {
      parentUuid: "u1",
      isSidechain: false,
      userType: "external",
      cwd: `${cwd}/sub`,
      sessionId,
      version: "2.1.337",
      type: "assistant",
      uuid: "a1",
      timestamp: "2026-12-07T10:00:01.000Z",
      message: {
        id: "msg_1",
        type: "message",
        role: "assistant",
        model: "claude-test",
        content: [{ type: "text", text: "kiwi" }],
        stop_reason: "end_turn",
        usage: { input_tokens: 1, output_tokens: 1 },
      },
    },
  ]
    .map((record) => JSON.stringify(record))
    .join("\n") + "\n";

const fixture = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* fs.realPath(
    yield* fs.makeTempDirectoryScoped({ prefix: "claude-transfer-" }),
  );
  const workspaceA = path.join(root, "workspace-a");
  const workspaceB = path.join(root, "workspace-b");
  yield* fs.makeDirectory(path.join(workspaceA, "sub"), { recursive: true });
  yield* fs.makeDirectory(workspaceB, { recursive: true });
  const sourceEnv = { CLAUDE_CONFIG_DIR: path.join(root, "config-x"), HOME: root };
  const destinationEnv = { CLAUDE_CONFIG_DIR: path.join(root, "config-y"), HOME: root };
  const canonicalA = yield* canonicalClaudeCwd(workspaceA);
  const projectDir = path.join(
    sourceEnv.CLAUDE_CONFIG_DIR,
    "projects",
    claudeProjectDirName(canonicalA, {}),
  );
  const main = path.join(projectDir, `${sessionId}.jsonl`);
  yield* fs.makeDirectory(path.join(projectDir, sessionId, "subagents"), { recursive: true });
  yield* fs.makeDirectory(path.join(projectDir, sessionId, "tool-results"), { recursive: true });
  yield* fs.writeFileString(main, sessionText(canonicalA));
  yield* fs.writeFileString(path.join(projectDir, sessionId, "subagents", "agent-1.jsonl"), "{}\n");
  yield* fs.writeFileString(
    path.join(projectDir, sessionId, "tool-results", "t1.txt"),
    "large output",
  );
  const exportFrom = (overrides: Partial<Parameters<typeof exportClaudeConversation>[0]> = {}) =>
    exportClaudeConversation({
      environment: sourceEnv,
      sessionId,
      sourceCwd: workspaceA,
      resumeCursor: cursor,
      artifactRoot: path.join(root, "artifacts"),
      readHistory: fakeHistory(),
      ...overrides,
    });
  const install = (
    archive: Effect.Success<ReturnType<typeof exportClaudeConversation>>,
    operationId = "op-1",
  ) =>
    installClaudeConversation({
      manifest: archive.manifest,
      archiveDirectory: archive.directory,
      environment: destinationEnv,
      destinationCwd: workspaceB,
      stateDir: path.join(root, "state"),
      threadId: "thread-1",
      operationId,
    });
  const destinationProject = path.join(
    destinationEnv.CLAUDE_CONFIG_DIR,
    "projects",
    claudeProjectDirName(yield* canonicalClaudeCwd(workspaceB), {}),
  );
  return {
    fs,
    path,
    root,
    workspaceA,
    workspaceB,
    canonicalA,
    sourceEnv,
    destinationEnv,
    projectDir,
    main,
    exportFrom,
    install,
    destinationProject,
  };
});

const reason = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.flip(effect).pipe(Effect.map((error) => (error instanceof Error ? error.message : "")));

describe("exportClaudeConversation", () => {
  it.effect("copies the session and its sidecar with a manifest of digests and history", () =>
    Effect.gen(function* () {
      const f = yield* fixture;
      const archive = yield* f.exportFrom();
      assert.deepEqual(archive.manifest, {
        format: "claude-session-v1",
        sessionId,
        sourceCwd: f.canonicalA,
        claudeVersion: "2.1.337",
        sha256: yield* digestFile(f.main),
        sizeBytes: sessionText(f.canonicalA).length,
        files: [
          {
            name: "subagents/agent-1.jsonl",
            sha256: yield* digestFile(
              f.path.join(f.projectDir, sessionId, "subagents", "agent-1.jsonl"),
            ),
            sizeBytes: 3,
          },
          {
            name: "tool-results/t1.txt",
            sha256: yield* digestFile(
              f.path.join(f.projectDir, sessionId, "tool-results", "t1.txt"),
            ),
            sizeBytes: 12,
          },
        ],
        resume: { resumeSessionAt: "a1", turnCount: 1, turnStartMessageIds: ["u1"] },
        history: { messageCount: 2, lastMessageUuid: "a1" },
      });
      assert.deepEqual(
        (yield* f.fs.readDirectory(f.path.join(archive.directory, "sidecar"))).toSorted(),
        ["subagents+agent-1.jsonl", "tool-results+t1.txt"],
      );
      const mode = (yield* f.fs.stat(f.path.join(archive.directory, "session.jsonl"))).mode & 0o777;
      assert.equal(mode, 0o600);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("refuses each unsafe source with its reason", () =>
    Effect.gen(function* () {
      const f = yield* fixture;
      assert.match(
        yield* reason(
          f.exportFrom({
            readHistory: () =>
              f.fs
                .writeFileString(f.main, "{}\n", { flag: "a" })
                .pipe(Effect.as(messages), Effect.orDie),
          }),
        ),
        /changed during export/,
      );
      yield* f.fs.writeFileString(f.main, sessionText(f.canonicalA));
      assert.match(
        yield* reason(
          f.exportFrom({
            sessionId: "3333aaaa-3333-4444-8555-666677778888",
            resumeCursor: { resume: "3333aaaa-3333-4444-8555-666677778888" },
          }),
        ),
        /was not found/,
      );
      assert.match(
        yield* reason(f.exportFrom({ resumeCursor: { resume: "other" } })),
        /names another session/,
      );
      assert.match(yield* reason(f.exportFrom({ readHistory: fakeHistory([]) })), /could not read/);

      const sidecarFile = f.path.join(f.projectDir, sessionId, "tool-results", "t1.txt");
      yield* f.fs.truncate(sidecarFile, 64 * 1024 * 1024 + 1);
      assert.match(yield* reason(f.exportFrom()), /larger than 64 MiB/);
      yield* f.fs.writeFileString(sidecarFile, "large output");

      yield* f.fs.writeFile(f.main, new Uint8Array([0x7b, 0xff, 0x7d, 0x0a]));
      assert.match(yield* reason(f.exportFrom()), /invalid UTF-8/);
      yield* f.fs.writeFileString(
        f.main,
        sessionText(f.canonicalA)
          .replaceAll(sessionId, "4444aaaa-3333-4444-8555-666677778888")
          .replace("4444aaaa-3333-4444-8555-666677778888", sessionId),
      );
      assert.match(yield* reason(f.exportFrom()), /another session/);
      yield* f.fs.writeFileString(f.main, sessionText(f.canonicalA).trimEnd());
      assert.match(yield* reason(f.exportFrom()), /incomplete record/);

      yield* f.fs.writeFileString(
        f.path.join(f.root, "elsewhere.jsonl"),
        sessionText(f.canonicalA),
      );
      yield* f.fs.remove(f.main);
      yield* f.fs.symlink(f.path.join(f.root, "elsewhere.jsonl"), f.main);
      assert.match(yield* reason(f.exportFrom()), /is a link/);
      assert.deepEqual(yield* f.fs.readDirectory(f.path.join(f.root, "artifacts")), []);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});

describe("installClaudeConversation", () => {
  it.effect("installs under the destination project and rewrites only the cwd fields", () =>
    Effect.gen(function* () {
      const f = yield* fixture;
      const archive = yield* f.exportFrom();
      const result = yield* f.install(archive);
      const canonicalB = yield* canonicalClaudeCwd(f.workspaceB);
      assert.deepEqual(result, {
        resumeCursor: {
          threadId: "thread-1",
          resume: sessionId,
          resumeSessionAt: "a1",
          turnCount: 1,
          turnStartMessageIds: ["u1"],
        },
        runtimePayload: { cwd: f.workspaceB },
      });
      const installed = yield* f.fs.readFileString(
        f.path.join(f.destinationProject, `${sessionId}.jsonl`),
      );
      const sourceLines = sessionText(f.canonicalA).split("\n");
      const lines = installed.split("\n");
      assert.equal(lines[0], sourceLines[0]);
      assert.equal(recordCwd(lines[1]!), canonicalB);
      assert.equal(recordCwd(lines[2]!), `${canonicalB}/sub`);
      assert.equal(
        lines[1],
        sourceLines[1]!.replace(`"cwd":"${f.canonicalA}"`, `"cwd":"${canonicalB}"`),
      );
      assert.equal(
        yield* f.fs.readFileString(
          f.path.join(f.destinationProject, sessionId, "tool-results", "t1.txt"),
        ),
        "large output",
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("reuses identical or extended copies and sets any other copy aside", () =>
    Effect.gen(function* () {
      const f = yield* fixture;
      const archive = yield* f.exportFrom();
      const target = f.path.join(f.destinationProject, `${sessionId}.jsonl`);
      yield* f.install(archive);
      const installed = yield* f.fs.readFileString(target);
      yield* f.fs.writeFileString(target, "{}\n", { flag: "a" });
      yield* f.install(archive);
      assert.equal(yield* f.fs.readFileString(target), `${installed}{}\n`);

      yield* f.fs.writeFileString(target, installed);
      yield* f.install(archive, "op-identical");
      assert.equal(yield* f.fs.readFileString(target), installed);

      yield* f.fs.writeFileString(target, installed.split("\n").slice(0, 2).join("\n") + "\n");
      yield* f.install(archive, "op-extends");
      assert.equal(yield* f.fs.readFileString(target), installed);

      yield* f.fs.writeFileString(target, `${installed}{}\n`);
      yield* f.fs.writeFileString(
        f.path.join(f.destinationProject, sessionId, "left-behind.txt"),
        "local only",
      );
      yield* f.install(archive, "op-diverged");
      assert.equal(yield* f.fs.readFileString(target), installed);
      assert.isFalse(
        yield* f.fs.exists(f.path.join(f.destinationProject, sessionId, "left-behind.txt")),
      );

      const other = f.path.join(f.destinationEnv.CLAUDE_CONFIG_DIR, "projects", "-elsewhere");
      yield* f.fs.makeDirectory(other, { recursive: true });
      yield* f.fs.writeFileString(f.path.join(other, `${sessionId}.jsonl`), installed);
      yield* f.install(archive, "op-elsewhere");
      assert.isFalse(yield* f.fs.exists(f.path.join(other, `${sessionId}.jsonl`)));
      assert.equal(yield* f.fs.readFileString(target), installed);

      const transfers = f.path.join(f.root, "state", "claude-transfers");
      const [thread] = yield* f.fs.readDirectory(transfers);
      const recovered = f.path.join(transfers, thread!, "recovered");
      const copies: string[] = [];
      for (const operation of yield* f.fs.readDirectory(recovered))
        for (const project of yield* f.fs.readDirectory(f.path.join(recovered, operation))) {
          const copy = f.path.join(recovered, operation, project);
          const sidecar = f.path.join(copy, sessionId, "left-behind.txt");
          copies.push(
            `${project === "-elsewhere" ? "elsewhere" : "destination"}:${
              (yield* f.fs.readFileString(f.path.join(copy, `${sessionId}.jsonl`))) === installed
                ? "installed"
                : "diverged"
            }:${(yield* f.fs.exists(sidecar)) ? yield* f.fs.readFileString(sidecar) : "none"}`,
          );
        }
      assert.sameMembers(copies, ["destination:diverged:local only", "elsewhere:installed:none"]);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});

describe("probeClaudeConversation", () => {
  it.effect("accepts only the source's exact history and leaves the source untouched", () =>
    Effect.gen(function* () {
      const f = yield* fixture;
      const archive = yield* f.exportFrom();
      yield* f.install(archive);
      const before = yield* digestFile(f.main);
      const probe = (readHistory?: typeof readClaudeSessionMessages) =>
        probeClaudeConversation({
          manifest: archive.manifest,
          environment: f.destinationEnv,
          destinationCwd: f.workspaceB,
          ...(readHistory ? { readHistory } : {}),
        });
      yield* probe(fakeHistory());
      assert.match(yield* reason(probe(fakeHistory([{ uuid: "a1" }]))), /read 1 of 2 messages/);
      assert.match(
        yield* reason(probe(fakeHistory([{ uuid: "u1" }, { uuid: "x" }]))),
        /read 2 of 2/,
      );
      assert.match(yield* reason(probe(fakeHistory([]))), /could not find/);
      assert.equal(yield* digestFile(f.main), before);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("reads the installed session through the real SDK with the destination config", () =>
    Effect.gen(function* () {
      const f = yield* fixture;
      const archive = yield* f.exportFrom();
      yield* f.install(archive);
      const read = yield* readClaudeSessionMessages({
        sessionId,
        dir: f.workspaceB,
        environment: { ...process.env, ...f.destinationEnv },
      });
      assert.deepEqual(
        read.map((message) => message.uuid),
        ["u1", "a1"],
      );
      yield* probeClaudeConversation({
        manifest: archive.manifest,
        environment: { ...process.env, ...f.destinationEnv },
        destinationCwd: f.workspaceB,
      });
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});

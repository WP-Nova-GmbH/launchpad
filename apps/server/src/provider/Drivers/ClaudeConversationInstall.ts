import * as NodeCrypto from "node:crypto";
import { type ClaudeSessionManifest, claudeSidecarArchiveName } from "@t3tools/contracts/relay";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { syncThreadArtifactPath } from "../../relay/ThreadArtifactDurability.ts";
import {
  ClaudeConversationTransferError,
  verifyClaudeArchive,
} from "./ClaudeConversationTransfer.ts";
import { canonicalClaudeCwd, claudeProjectDirName } from "./ClaudeProjectDir.ts";
import { claudeConfigDir } from "./ClaudeSessionHistory.ts";

const ClaudeInstallReceipt = Schema.Struct({
  sessionId: Schema.String,
  projectDir: Schema.String,
  destinationCwd: Schema.String,
  sha256: Schema.String,
});
const receiptCodec = Schema.fromJsonString(ClaudeInstallReceipt);
const decodeReceipt = Schema.decodeEffect(receiptCodec);
const encodeReceipt = Schema.encodeEffect(receiptCodec);
const fail = (message: string) => new ClaudeConversationTransferError({ message });
const conflict = (message: string) =>
  new ClaudeConversationTransferError({ message, conflict: true });
const sha256 = (bytes: Uint8Array | string) =>
  NodeCrypto.createHash("sha256").update(bytes).digest("hex");

const isWithin = (root: string, value: string) => value === root || value.startsWith(`${root}/`);

export const rewriteClaudeSessionCwd = (
  content: string,
  sourceCwd: string,
  destinationCwd: string,
) => {
  const lines = content.split("\n");
  for (const [index, line] of lines.entries()) {
    if (!line) continue;
    const record = JSON.parse(line) as Record<string, unknown>;
    if (typeof record.cwd !== "string" || !isWithin(sourceCwd, record.cwd)) continue;
    if (JSON.stringify(record) !== line) return undefined;
    lines[index] = JSON.stringify({
      ...record,
      cwd: destinationCwd + record.cwd.slice(sourceCwd.length),
    });
  }
  return lines.join("\n");
};

const isPrefix = (existing: Uint8Array, incoming: Uint8Array) =>
  existing.length <= incoming.length &&
  Buffer.from(incoming.subarray(0, existing.length)).equals(Buffer.from(existing));

const writeAtomic = Effect.fnUntraced(function* (target: string, bytes: Uint8Array) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const directory = path.dirname(target);
  yield* fs.makeDirectory(directory, { recursive: true, mode: 0o700 });
  const temporary = path.join(
    directory,
    `.${path.basename(target)}.${NodeCrypto.randomUUID()}.tmp`,
  );
  yield* fs.writeFile(temporary, bytes, { mode: 0o600, flag: "wx" });
  yield* syncThreadArtifactPath(temporary);
  yield* fs.rename(temporary, target);
  yield* syncThreadArtifactPath(directory);
});

const readIncoming = Effect.fnUntraced(function* (
  manifest: ClaudeSessionManifest,
  archiveDirectory: string,
  destinationCwd: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const main = yield* fs.readFileString(path.join(archiveDirectory, "session.jsonl"));
  const rewritten = rewriteClaudeSessionCwd(main, manifest.sourceCwd, destinationCwd);
  if (rewritten === undefined)
    return yield* fail("A Claude record could not be moved without changing its content.");
  const files = new Map<string, Uint8Array>([
    [`${manifest.sessionId}.jsonl`, new TextEncoder().encode(rewritten)],
  ]);
  for (const file of manifest.files)
    files.set(
      `${manifest.sessionId}/${file.name}`,
      yield* fs.readFile(
        path.join(archiveDirectory, "sidecar", claudeSidecarArchiveName(file.name)),
      ),
    );
  return files;
});

const listInstalled = Effect.fnUntraced(function* (projectDir: string, sessionId: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const found: string[] = [];
  const visit = Effect.fnUntraced(function* (
    relative: string,
  ): Effect.fn.Return<
    void,
    import("effect/PlatformError").PlatformError,
    FileSystem.FileSystem | Path.Path
  > {
    const absolute = path.join(projectDir, relative);
    if ((yield* fs.stat(absolute)).type !== "Directory") return void found.push(relative);
    for (const name of yield* fs.readDirectory(absolute)) yield* visit(`${relative}/${name}`);
  });
  if (yield* fs.exists(path.join(projectDir, `${sessionId}.jsonl`)))
    found.push(`${sessionId}.jsonl`);
  if (yield* fs.exists(path.join(projectDir, sessionId))) yield* visit(sessionId);
  return found;
});

const planInstall = Effect.fnUntraced(function* (input: {
  readonly projects: string;
  readonly target: string;
  readonly sessionId: string;
  readonly incoming: ReadonlyMap<string, Uint8Array>;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  let existingInTarget = false;
  if (yield* fs.exists(input.projects))
    for (const project of yield* fs.readDirectory(input.projects)) {
      const projectDir = path.join(input.projects, project);
      const installed = yield* listInstalled(projectDir, input.sessionId);
      if (installed.length === 0) continue;
      if (projectDir !== input.target)
        return yield* conflict("This Claude session already exists for another project here.");
      existingInTarget = true;
      for (const name of installed) {
        const incoming = input.incoming.get(name);
        if (!incoming || !isPrefix(yield* fs.readFile(path.join(projectDir, name)), incoming))
          return yield* conflict("A different copy of this Claude session already exists here.");
      }
    }
  if (!existingInTarget) return "write" as const;
  for (const [name, bytes] of input.incoming) {
    const file = path.join(input.target, name);
    if (
      !(yield* fs.exists(file)) ||
      !Buffer.from(yield* fs.readFile(file)).equals(Buffer.from(bytes))
    )
      return "write" as const;
  }
  return "reuse" as const;
});

export const installClaudeConversation = Effect.fn("installClaudeConversation")(function* (input: {
  readonly manifest: ClaudeSessionManifest;
  readonly archiveDirectory: string;
  readonly environment: NodeJS.ProcessEnv;
  readonly destinationCwd: string;
  readonly stateDir: string;
  readonly threadId: string;
  readonly operationId: string;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const result = {
    resumeCursor: {
      threadId: input.threadId,
      resume: input.manifest.sessionId,
      ...input.manifest.resume,
    },
    runtimePayload: { cwd: input.destinationCwd },
  };
  const receiptPath = path.join(
    input.stateDir,
    "claude-transfers",
    sha256(input.threadId),
    `${sha256(input.operationId)}.json`,
  );
  if (yield* fs.exists(receiptPath)) {
    const receipt = yield* decodeReceipt(yield* fs.readFileString(receiptPath));
    if (
      receipt.sessionId !== input.manifest.sessionId ||
      receipt.destinationCwd !== input.destinationCwd
    )
      return yield* fail("This move already installed a different Claude session.");
    return result;
  }
  yield* verifyClaudeArchive(input.manifest, input.archiveDirectory);
  const destination = yield* canonicalClaudeCwd(input.destinationCwd);
  const incoming = yield* readIncoming(input.manifest, input.archiveDirectory, destination);
  const configDir = claudeConfigDir(input.environment, path);
  const projects = path.join(configDir, "projects");
  const target = path.join(projects, claudeProjectDirName(destination, input.environment));
  const plan = yield* planInstall({
    projects,
    target,
    sessionId: input.manifest.sessionId,
    incoming,
  });
  if (plan === "write") {
    const main = `${input.manifest.sessionId}.jsonl`;
    for (const [name, bytes] of incoming)
      if (name !== main) yield* writeAtomic(path.join(target, name), bytes);
    yield* writeAtomic(path.join(target, main), incoming.get(main)!);
  }
  const receipt = yield* encodeReceipt({
    sessionId: input.manifest.sessionId,
    projectDir: target,
    destinationCwd: input.destinationCwd,
    sha256: sha256(incoming.get(`${input.manifest.sessionId}.jsonl`)!),
  });
  yield* writeAtomic(receiptPath, new TextEncoder().encode(receipt));
  return result;
});

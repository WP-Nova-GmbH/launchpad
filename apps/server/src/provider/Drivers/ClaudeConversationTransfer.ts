import * as NodeCrypto from "node:crypto";
import {
  CLAUDE_SESSION_FILE_COUNT_LIMIT,
  CLAUDE_SESSION_FILE_LIMIT_BYTES,
  CLAUDE_SESSION_TOTAL_LIMIT_BYTES,
  ClaudeSessionManifest,
  ClaudeSidecarFileName,
  NativeThreadId,
  claudeSidecarArchiveName,
} from "@t3tools/contracts/relay";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { canonicalClaudeCwd } from "./ClaudeProjectDir.ts";
import { claudeConfigDir, readClaudeSessionMessages } from "./ClaudeSessionHistory.ts";

export class ClaudeConversationTransferError extends Schema.TaggedError<ClaudeConversationTransferError>()(
  "ClaudeConversationTransferError",
  { message: Schema.String, conflict: Schema.optionalKey(Schema.Literal(true)) },
) {}
const fail = (message: string) => new ClaudeConversationTransferError({ message });
const changed = () => fail("A Claude session file changed during export. Retry once it is idle.");

const encodeManifest = Schema.encodeEffect(Schema.fromJsonString(ClaudeSessionManifest));
const isSidecarName = Schema.is(ClaudeSidecarFileName);
const isSessionId = Schema.is(NativeThreadId);
const ResumeFields = ClaudeSessionManifest.fields.resume;
const decodeResume = Schema.decodeUnknownEffect(ResumeFields);
const decodeRecord = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown));

export interface ClaudeSessionFile {
  readonly name: string;
  readonly path: string;
}

export const digestFile = Effect.fnUntraced(function* (file: string) {
  const fs = yield* FileSystem.FileSystem;
  const hash = NodeCrypto.createHash("sha256");
  yield* fs.stream(file).pipe(Stream.runForEach((chunk) => Effect.sync(() => hash.update(chunk))));
  return hash.digest("hex");
});

export const validateClaudeSessionFile = Effect.fnUntraced(function* (
  file: string,
  sessionId: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let lastByte: number | undefined;
  let claudeVersion: string | null = null;
  const decode = (chunk?: Uint8Array) =>
    Effect.try({
      try: () => decoder.decode(chunk, { stream: chunk !== undefined }),
      catch: () => fail("The Claude session contains invalid UTF-8 data."),
    });
  yield* fs.stream(file).pipe(
    Stream.tap((chunk) =>
      Effect.sync(() => {
        if (chunk.length) lastByte = chunk[chunk.length - 1];
      }),
    ),
    Stream.mapEffect((chunk) => decode(chunk)),
    Stream.concat(Stream.fromEffect(decode())),
    Stream.splitLines,
    Stream.filter((line) => line.length > 0),
    Stream.runForEach((line) =>
      Effect.gen(function* () {
        const record = yield* decodeRecord(line).pipe(
          Effect.mapError(() => fail("The Claude session contains a corrupt record.")),
        );
        if (!record || typeof record !== "object" || Array.isArray(record))
          return yield* fail("The Claude session contains a record that is not an object.");
        if ("sessionId" in record && record.sessionId !== sessionId)
          return yield* fail("The Claude session contains records from another session.");
        if ("version" in record && typeof record.version === "string" && record.version.length)
          claudeVersion = record.version.slice(0, 128);
      }),
    ),
  );
  if (lastByte !== 10) return yield* fail("The Claude session ends with an incomplete record.");
  return { claudeVersion };
});

const listSidecar = Effect.fnUntraced(function* (root: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const files: ClaudeSessionFile[] = [];
  const visit = Effect.fnUntraced(function* (
    relative: ReadonlyArray<string>,
  ): Effect.fn.Return<
    void,
    import("effect/PlatformError").PlatformError | ClaudeConversationTransferError,
    FileSystem.FileSystem | Path.Path
  > {
    const current = path.join(root, ...relative);
    if ((yield* fs.realPath(current)) !== current)
      return yield* fail("A Claude session file is a link. Only regular files can be moved.");
    const info = yield* fs.stat(current);
    if (info.type === "Directory") {
      if (relative.length >= 4)
        return yield* fail("The Claude session sidecar is nested too deeply.");
      for (const name of (yield* fs.readDirectory(current)).toSorted())
        yield* visit([...relative, name]);
      return;
    }
    const name = relative.join("/");
    if (info.type !== "File" || !isSidecarName(name))
      return yield* fail("The Claude session sidecar contains an unsupported file.");
    files.push({ name, path: current });
  });
  yield* visit([]);
  return files;
});

export const locateClaudeSession = Effect.fnUntraced(function* (
  configDir: string,
  sessionId: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const projects = path.join(configDir, "projects");
  const matches: string[] = [];
  if (yield* fs.exists(projects))
    for (const project of yield* fs.readDirectory(projects)) {
      const candidate = path.join(projects, project, `${sessionId}.jsonl`);
      if (yield* fs.exists(candidate)) matches.push(path.join(projects, project));
    }
  if (matches.length === 0) return null;
  if (matches.length > 1)
    return yield* fail("More than one copy of this Claude session exists, so it cannot be moved.");
  const projectDir = matches[0]!;
  const main = path.join(projectDir, `${sessionId}.jsonl`);
  if ((yield* fs.realPath(main)) !== main || (yield* fs.stat(main)).type !== "File")
    return yield* fail("A Claude session file is a link. Only regular files can be moved.");
  const sidecarRoot = path.join(projectDir, sessionId);
  const sidecar = (yield* fs.exists(sidecarRoot)) ? yield* listSidecar(sidecarRoot) : [];
  return { projectDir, main, sidecar };
});

const checkLimits = Effect.fnUntraced(function* (files: ReadonlyArray<string>) {
  const fs = yield* FileSystem.FileSystem;
  if (files.length > CLAUDE_SESSION_FILE_COUNT_LIMIT)
    return yield* fail("The Claude session has too many files to move.");
  let total = 0;
  for (const file of files) {
    const size = Number((yield* fs.stat(file)).size);
    if (size > CLAUDE_SESSION_FILE_LIMIT_BYTES)
      return yield* fail("A Claude session file is larger than 64 MiB.");
    total += size;
  }
  if (total > CLAUDE_SESSION_TOTAL_LIMIT_BYTES)
    return yield* fail("The Claude session is larger than 256 MiB.");
});

const digestAll = (files: ReadonlyArray<string>) => Effect.forEach(files, digestFile);

const copyPrivate = Effect.fnUntraced(function* (source: string, target: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  yield* fs.makeDirectory(path.dirname(target), { recursive: true, mode: 0o700 });
  yield* fs.copyFile(source, target);
  yield* fs.chmod(target, 0o600);
});

export const readClaudeTransferCursor = Effect.fnUntraced(function* (
  resumeCursor: unknown,
  sessionId: string,
) {
  const cursor = resumeCursor && typeof resumeCursor === "object" ? resumeCursor : {};
  const resume = "resume" in cursor ? cursor.resume : undefined;
  if (resume !== sessionId) return yield* fail("The Claude resume cursor names another session.");
  const picked = Object.fromEntries(
    Object.entries(cursor).filter(([key]) => key in ResumeFields.fields),
  );
  return yield* decodeResume(picked).pipe(
    Effect.mapError(() => fail("The Claude resume cursor is invalid.")),
  );
});

export const exportClaudeConversation = Effect.fn("exportClaudeConversation")(function* (input: {
  readonly environment: NodeJS.ProcessEnv;
  readonly sessionId: string;
  readonly sourceCwd: string;
  readonly resumeCursor: unknown;
  readonly artifactRoot: string;
  readonly readHistory?: typeof readClaudeSessionMessages;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  if (!isSessionId(input.sessionId)) return yield* fail("The Claude session id is invalid.");
  const resume = yield* readClaudeTransferCursor(input.resumeCursor, input.sessionId);
  const configDir = yield* fs.realPath(claudeConfigDir(input.environment, path));
  const source = yield* locateClaudeSession(configDir, input.sessionId);
  if (!source) return yield* fail("The Claude session to move was not found.");
  const sources = [source.main, ...source.sidecar.map((file) => file.path)];
  yield* checkLimits(sources);
  const before = yield* digestAll(sources);
  yield* fs.makeDirectory(input.artifactRoot, { recursive: true, mode: 0o700 });
  const directory = yield* fs.makeTempDirectory({
    directory: input.artifactRoot,
    prefix: "claude-",
  });
  return yield* Effect.gen(function* () {
    const targets = [
      path.join(directory, "session.jsonl"),
      ...source.sidecar.map((file) =>
        path.join(directory, "sidecar", claudeSidecarArchiveName(file.name)),
      ),
    ];
    for (const [index, file] of sources.entries()) yield* copyPrivate(file, targets[index]!);
    const copied = yield* digestAll(targets);
    if (copied.some((digest, index) => digest !== before[index])) return yield* changed();
    const { claudeVersion } = yield* validateClaudeSessionFile(targets[0]!, input.sessionId);
    const messages = yield* (input.readHistory ?? readClaudeSessionMessages)({
      sessionId: input.sessionId,
      dir: input.sourceCwd,
      environment: input.environment,
    }).pipe(Effect.mapError(() => fail("Claude could not read this session's history.")));
    const last = messages.at(-1);
    if (!last) return yield* fail("Claude could not read this session's history.");
    if ((yield* digestAll(sources)).some((digest, index) => digest !== before[index]))
      return yield* changed();
    const sizes = yield* Effect.forEach(targets, (file) => fs.stat(file));
    const manifest: ClaudeSessionManifest = {
      format: "claude-session-v1",
      sessionId: input.sessionId,
      sourceCwd: yield* canonicalClaudeCwd(input.sourceCwd),
      claudeVersion,
      sha256: before[0]!,
      sizeBytes: Number(sizes[0]!.size),
      files: source.sidecar.map((file, index) => ({
        name: file.name,
        sha256: before[index + 1]!,
        sizeBytes: Number(sizes[index + 1]!.size),
      })),
      resume,
      history: { messageCount: messages.length, lastMessageUuid: last.uuid },
    };
    yield* fs.writeFileString(
      path.join(directory, "manifest.json"),
      yield* encodeManifest(manifest),
      {
        mode: 0o600,
        flag: "wx",
      },
    );
    return { directory, manifest };
  }).pipe(Effect.onError(() => fs.remove(directory, { recursive: true }).pipe(Effect.ignore)));
});

export const verifyClaudeArchive = Effect.fn("verifyClaudeArchive")(function* (
  manifest: ClaudeSessionManifest,
  directory: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* fs.realPath(directory);
  const expected = [
    { file: path.join(root, "session.jsonl"), sha256: manifest.sha256, size: manifest.sizeBytes },
    ...manifest.files.map((file) => ({
      file: path.join(root, "sidecar", claudeSidecarArchiveName(file.name)),
      sha256: file.sha256,
      size: file.sizeBytes,
    })),
  ];
  for (const entry of expected) {
    const info = yield* fs.stat(entry.file);
    if (
      (yield* fs.realPath(entry.file)) !== entry.file ||
      info.type !== "File" ||
      Number(info.size) !== entry.size ||
      (yield* digestFile(entry.file)) !== entry.sha256
    )
      return yield* fail("The transferred Claude session failed its integrity check.");
  }
  yield* validateClaudeSessionFile(expected[0]!.file, manifest.sessionId);
});

export const probeClaudeConversation = Effect.fn("probeClaudeConversation")(function* (input: {
  readonly manifest: ClaudeSessionManifest;
  readonly environment: NodeJS.ProcessEnv;
  readonly destinationCwd: string;
  readonly readHistory?: typeof readClaudeSessionMessages;
}) {
  const messages = yield* (input.readHistory ?? readClaudeSessionMessages)({
    sessionId: input.manifest.sessionId,
    dir: input.destinationCwd,
    environment: input.environment,
  }).pipe(
    Effect.mapError(() => fail("The destination Claude could not read the transferred session.")),
  );
  const expected = input.manifest.history;
  if (messages.length === 0)
    return yield* fail("The destination Claude could not find the transferred session.");
  if (
    messages.length !== expected.messageCount ||
    messages.at(-1)?.uuid !== expected.lastMessageUuid
  )
    return yield* fail(
      `The destination Claude read ${messages.length} of ${expected.messageCount} messages of the transferred session.`,
    );
});

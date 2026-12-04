import * as NodeCrypto from "node:crypto";
import * as Effect from "effect/Effect";
import * as Pull from "effect/Pull";
import * as Stream from "effect/Stream";
import { ChildProcess, ChildProcessSpawner } from "effect/unstable/process";
import { ProcessRunner } from "../processRunner.ts";
import { workspaceFileSystem } from "./ThreadWorkspaceFileSystem.ts";
import { workspaceFailure } from "./ThreadWorkspaceTransferError.ts";

const workspaceGitTimeout = "5 minutes";
const workspaceGitOptions = [
  "-c",
  "core.hooksPath=/dev/null",
  "-c",
  "core.fsmonitor=false",
  "-c",
  "core.untrackedCache=false",
];
const workspaceGitEnv = {
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_COUNT: "0",
  GIT_NO_REPLACE_OBJECTS: "1",
  GIT_OPTIONAL_LOCKS: "0",
  GIT_TERMINAL_PROMPT: "0",
};

export const workspaceGit = Effect.fnUntraced(function* (
  cwd: string,
  args: ReadonlyArray<string>,
  options?: {
    env?: NodeJS.ProcessEnv;
    stdin?: string;
    allowFailure?: boolean;
    rawStdoutOnInvalidUtf8?: true;
  },
) {
  const runner = yield* ProcessRunner;
  const stdoutChunks: Uint8Array[] | undefined = options?.rawStdoutOnInvalidUtf8 ? [] : undefined;
  const result = yield* runner
    .run({
      command: "git",
      args: [...workspaceGitOptions, ...args],
      cwd,
      timeout: workspaceGitTimeout,
      maxOutputBytes: 32 * 1024 * 1024,
      ...(stdoutChunks
        ? { onStdoutChunk: (chunk: Uint8Array) => void stdoutChunks.push(chunk) }
        : {}),
      env: { ...workspaceGitEnv, ...options?.env },
      ...(options?.stdin !== undefined ? { stdin: options.stdin } : {}),
    })
    .pipe(Effect.mapError(() => workspaceFailure("Git could not prepare a portable workspace.")));
  if (
    result.timedOut ||
    result.stdoutTruncated ||
    (result.stdoutInvalidUtf8 && !stdoutChunks?.length) ||
    (!options?.allowFailure && result.code !== 0)
  )
    return yield* workspaceFailure(`Git ${args[0]} could not verify the complete workspace state.`);
  return {
    ...result,
    invalidStdoutBytes:
      result.stdoutInvalidUtf8 && stdoutChunks ? Buffer.concat(stdoutChunks) : undefined,
  };
});
export const workspaceGitText = Effect.fnUntraced(function* (
  cwd: string,
  args: ReadonlyArray<string>,
  env?: NodeJS.ProcessEnv,
) {
  return (yield* workspaceGit(cwd, args, env ? { env } : undefined)).stdout.trim();
});

const openWorkspaceGitBlobs = Effect.fnUntraced(function* (
  cwd: string,
  objectIds: ReadonlyArray<string>,
  failed: () => ReturnType<typeof workspaceFailure>,
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const child = yield* spawner
    .spawn(
      ChildProcess.make("git", [...workspaceGitOptions, "cat-file", "--batch"], {
        cwd,
        env: workspaceGitEnv,
        extendEnv: true,
        stdin: Stream.encodeText(Stream.make(objectIds.join("\n") + "\n")),
        stderr: "ignore",
        forceKillAfter: "2 seconds",
      }),
    )
    .pipe(Effect.mapError(failed));
  const pull = (yield* Stream.toPull(child.stdout.pipe(Stream.rechunk(1)))).pipe(
    Pull.catchDone(() => Effect.succeed(null)),
    Effect.mapError(failed),
  );
  let remaining: Uint8Array = new Uint8Array();
  const take = Effect.fnUntraced(function* (max: number) {
    while (remaining.length === 0) {
      const next = yield* pull;
      if (next === null) return yield* failed();
      remaining = next[0];
    }
    const bytes = remaining.subarray(0, max);
    remaining = remaining.subarray(bytes.length);
    return bytes;
  });
  const expectBytes = Effect.fnUntraced(function* (value: string) {
    let expected: Uint8Array = Buffer.from(value);
    while (expected.length !== 0) {
      const bytes = yield* take(expected.length);
      if (!Buffer.from(bytes).equals(expected.subarray(0, bytes.length))) return yield* failed();
      expected = expected.subarray(bytes.length);
    }
  });
  const finish = Effect.gen(function* () {
    if (remaining.length !== 0 || (yield* pull) !== null) return yield* failed();
    if ((yield* child.exitCode.pipe(Effect.mapError(failed))) !== 0) return yield* failed();
  });
  return { take, expectBytes, finish };
});

export const restoreWorkspaceGitFiles = Effect.fnUntraced(
  function* (
    cwd: string,
    files: ReadonlyArray<{
      readonly target: string;
      readonly objectId: string;
      readonly sha256: string;
      readonly size: number;
      readonly executable: boolean;
    }>,
  ) {
    if (!files.length) return;
    const fs = yield* workspaceFileSystem;
    const failed = () => workspaceFailure("Git could not restore the saved workspace files.");
    const blobs = yield* openWorkspaceGitBlobs(
      cwd,
      files.map((file) => file.objectId),
      failed,
    );
    for (const file of files) {
      yield* blobs.expectBytes(`${file.objectId} blob ${file.size}\n`);
      const mode = file.executable ? 0o700 : 0o600;
      yield* Effect.scoped(
        Effect.gen(function* () {
          const handle = yield* fs.open(file.target, { flag: "wx", mode });
          const digest = NodeCrypto.createHash("sha256");
          let bytesLeft = file.size;
          while (bytesLeft !== 0) {
            const bytes = yield* blobs.take(bytesLeft);
            yield* handle.writeAll(bytes);
            digest.update(bytes);
            bytesLeft -= bytes.length;
          }
          if (digest.digest("hex") !== file.sha256)
            return yield* workspaceFailure("Git workspace object failed its integrity check.");
        }),
      );
      yield* blobs.expectBytes("\n");
      yield* fs.chmod(file.target, mode);
    }
    yield* blobs.finish;
  },
  Effect.scoped,
  Effect.timeoutOrElse({
    duration: workspaceGitTimeout,
    orElse: () =>
      Effect.fail(workspaceFailure("Git timed out restoring the saved workspace files.")),
  }),
);

export const hashWorkspaceGitBlobs = Effect.fnUntraced(
  function* (
    cwd: string,
    blobs: ReadonlyArray<{ readonly objectId: string; readonly size: number }>,
    keepContent: ReadonlySet<string>,
  ) {
    const hashed = new Map<string, { readonly sha256: string; readonly content?: Buffer }>();
    const unique = [...new Map(blobs.map((blob) => [blob.objectId, blob.size])).entries()];
    if (!unique.length) return hashed;
    const failed = () => workspaceFailure("Git could not read the files to transfer.");
    const reader = yield* openWorkspaceGitBlobs(
      cwd,
      unique.map(([objectId]) => objectId),
      failed,
    );
    for (const [objectId, size] of unique) {
      yield* reader.expectBytes(`${objectId} blob ${size}\n`);
      const digest = NodeCrypto.createHash("sha256");
      const content: Buffer[] | undefined = keepContent.has(objectId) ? [] : undefined;
      let bytesLeft = size;
      while (bytesLeft !== 0) {
        const bytes = yield* reader.take(bytesLeft);
        digest.update(bytes);
        content?.push(Buffer.from(bytes));
        bytesLeft -= bytes.length;
      }
      yield* reader.expectBytes("\n");
      hashed.set(objectId, {
        sha256: digest.digest("hex"),
        ...(content ? { content: Buffer.concat(content) } : {}),
      });
    }
    yield* reader.finish;
    return hashed;
  },
  Effect.scoped,
  Effect.timeoutOrElse({
    duration: workspaceGitTimeout,
    orElse: () => Effect.fail(workspaceFailure("Git timed out reading the files to transfer.")),
  }),
);

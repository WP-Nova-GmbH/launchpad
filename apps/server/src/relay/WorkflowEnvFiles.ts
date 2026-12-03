import { renderEnvFile, type RelayWorkflowVmEnvFiles } from "@t3tools/contracts/relay";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { ChildProcess, ChildProcessSpawner } from "effect/unstable/process";
import { collectUint8StreamText } from "../stream/collectUint8StreamText.ts";
import { GitVcsDriver } from "../vcs/GitVcsDriver.ts";

export class WorkflowEnvFilesError extends Schema.TaggedError<WorkflowEnvFilesError>()(
  "WorkflowEnvFilesError",
  { detail: Schema.String },
) {
  override get message() {
    return this.detail;
  }
}

/** Matches exactly one checkout-relative path. The leading slash keeps `#` and `!` off the line start. */
const excludePattern = (path: string) =>
  `/${path
    .replace(/[*?[\]\\!]/gu, "\\$&")
    .replace(/ +$/u, (spaces) => "\\ ".repeat(spaces.length))}`;

/**
 * Runs as the checkout's owner (the workflow user in a guest) and reads
 * `{ files: [{ path, content, exclude }] }` from stdin, so values never reach
 * argv. A file whose path or folders are taken by a symlink, a folder or another
 * non-plain file is skipped and reported on stdout as `{ blocked: [path] }`.
 * It replaces its marked block in `.git/info/exclude` before writing, so a
 * partial failure never leaves a written file outside the ignore rules, and
 * leaves the bytes unchanged when the block already matches. Errors name paths
 * only, never contents.
 */
const writerScript = String.raw`"use strict";
const fs = require("node:fs");
const crypto = require("node:crypto");
const { O_RDONLY, O_WRONLY, O_CREAT, O_TRUNC, O_EXCL, O_NOFOLLOW, O_NONBLOCK } = fs.constants;
const BEGIN = "# BEGIN Launchpad env files";
const END = "# END Launchpad env files";
class Refusal extends Error {}
let current = "the env files";
const entry = (path) => {
  try {
    return fs.lstatSync(path);
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
};
const directory = (path, create, target) => {
  let info = entry(path);
  if (!info && create) {
    fs.mkdirSync(path);
    info = entry(path);
  }
  if (!info || info.isSymbolicLink() || !info.isDirectory())
    throw new Refusal(
      "Launchpad did not write " + target + " because " + path +
        (info ? (info.isSymbolicLink() ? " is a symbolic link." : " is not a directory.") : " is missing."),
    );
};
// The first path in the way: a symlink or non-directory where a folder is needed, or
// anything but a plain file at the env file's own path. Writing never follows it.
const blockingFile = (path) => {
  const segments = path.split("/");
  for (let index = 1; index < segments.length; index++) {
    const parent = segments.slice(0, index).join("/");
    const info = entry(parent);
    if (!info) return null;
    if (info.isSymbolicLink() || !info.isDirectory()) return parent;
  }
  const target = entry(path);
  return target && (!target.isFile() || target.nlink !== 1) ? path : null;
};
const plainFile = (path, target) => {
  const info = entry(path);
  if (info && (!info.isFile() || info.nlink !== 1))
    throw new Refusal("Launchpad did not write " + target + " because " + path + " is not a plain file.");
  return info;
};
const writeAll = (fd, bytes) => {
  let offset = 0;
  while (offset < bytes.length) offset += fs.writeSync(fd, bytes, offset, bytes.length - offset);
};
const updateExclude = (patterns) => {
  const target = "env files";
  directory(".git", false, target);
  directory(".git/info", true, target);
  const path = ".git/info/exclude";
  current = path;
  const before = plainFile(path, target);
  let text = "";
  if (before) {
    const fd = fs.openSync(path, O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
    try {
      text = fs.readFileSync(fd).toString("latin1");
    } finally {
      fs.closeSync(fd);
    }
  }
  const kept = [];
  let inside = false;
  for (const line of text.split("\n")) {
    if (inside) inside = line !== END;
    else if (line === BEGIN) inside = true;
    else kept.push(line);
  }
  if (inside)
    throw new Refusal("Launchpad did not write env files because .git/info/exclude has an unfinished env file block.");
  const base = kept.join("\n").replace(/\n+$/u, "");
  const block = [BEGIN, ...patterns.map((pattern) => Buffer.from(pattern, "utf8").toString("latin1")), END, ""].join("\n");
  const next = base ? base + "\n" + block : block;
  if (before && next === text) return;
  const temporary = path + ".launchpad-" + crypto.randomBytes(8).toString("hex");
  const fd = fs.openSync(temporary, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW, before ? before.mode & 0o777 : 0o644);
  try {
    writeAll(fd, Buffer.from(next, "latin1"));
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(temporary, path);
};
const writeFile = (path, content) => {
  current = path;
  const segments = path.split("/");
  for (let index = 1; index < segments.length; index++)
    directory(segments.slice(0, index).join("/"), true, path);
  plainFile(path, path);
  const fd = fs.openSync(path, O_WRONLY | O_CREAT | O_TRUNC | O_NOFOLLOW | O_NONBLOCK, 0o600);
  try {
    const opened = fs.fstatSync(fd);
    if (!opened.isFile() || opened.nlink !== 1)
      throw new Refusal("Launchpad did not write " + path + " because it is not a plain file.");
    fs.fchmodSync(fd, 0o600);
    writeAll(fd, Buffer.from(content, "utf8"));
  } finally {
    fs.closeSync(fd);
  }
};
const chunks = [];
process.stdin.on("data", (chunk) => chunks.push(chunk));
process.stdin.on("end", () => {
  try {
    const input = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    const blocked = input.files.filter((file) => blockingFile(file.path) !== null);
    const writable = input.files.filter((file) => !blocked.includes(file));
    updateExclude(writable.map((file) => file.exclude));
    for (const file of writable) writeFile(file.path, file.content);
    process.stdout.write(JSON.stringify({ blocked: blocked.map((file) => file.path) }));
  } catch (error) {
    const code = error && typeof error.code === "string" ? " (" + error.code + ")" : "";
    process.stderr.write(
      (error instanceof Refusal ? error.message : "Launchpad could not write " + current + code + ".") + "\n",
    );
    process.exitCode = 1;
  }
});
`;

const failed = (detail: string) => () => new WorkflowEnvFilesError({ detail });
const isWorkflowEnvFilesError = Schema.is(WorkflowEnvFilesError);
const encodeWriterInput = Schema.encodeEffect(
  Schema.fromJsonString(
    Schema.Struct({
      files: Schema.Array(
        Schema.Struct({ path: Schema.String, content: Schema.String, exclude: Schema.String }),
      ),
    }),
  ),
);
const decodeWriterOutput = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.Struct({ blocked: Schema.Array(Schema.String) })),
);

/** Spawned through the ambient spawner, so a workflow guest runs it as the workflow user in `cwd`. */
const runWriter = Effect.fnUntraced(
  function* (cwd: string, files: RelayWorkflowVmEnvFiles["files"]) {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const rendered = yield* Effect.try({
      try: () =>
        files.map(({ path, entries }) => ({
          path,
          content: renderEnvFile(entries),
          exclude: excludePattern(path),
        })),
      catch: failed("An env file has a value Launchpad cannot write."),
    });
    const payload = yield* encodeWriterInput({ files: rendered });
    const child = yield* spawner.spawn(
      ChildProcess.make("node", ["-e", writerScript], {
        cwd,
        env: { PATH: process.env.PATH },
        extendEnv: false,
        stdin: { stream: Stream.make(new TextEncoder().encode(payload)) },
      }),
    );
    const [stdout, stderr, exitCode] = yield* Effect.all(
      [
        collectUint8StreamText({ stream: child.stdout, maxBytes: 64 * 1024 }),
        collectUint8StreamText({ stream: child.stderr, maxBytes: 2048 }),
        child.exitCode,
      ],
      { concurrency: "unbounded" },
    );
    if (exitCode !== 0)
      return yield* new WorkflowEnvFilesError({
        detail: stderr.text.trim() || "Launchpad could not write the env files.",
      });
    if (stdout.truncated) return yield* failed("Launchpad could not read the env file result.")();
    return (yield* decodeWriterOutput(stdout.text)).blocked;
  },
  Effect.scoped,
  Effect.timeout("30 seconds"),
  Effect.mapError((error) =>
    isWorkflowEnvFilesError(error)
      ? error
      : new WorkflowEnvFilesError({ detail: "Launchpad could not write the env files." }),
  ),
);

/**
 * Writes each env file at its path in the checkout and adds the written paths to
 * `.git/info/exclude`, which the run's baseline checkpoint captures as its ignore
 * rules. `kept` lists env files left out because the repository already has a file
 * at that path, or at a parent path where a folder would be needed.
 */
export const writeWorkflowEnvFiles = Effect.fn("writeWorkflowEnvFiles")(function* (
  cwd: string,
  files: RelayWorkflowVmEnvFiles["files"],
) {
  if (files.length === 0) return { written: [], kept: [] };
  const git = yield* GitVcsDriver;
  const listed = yield* git
    .execute({
      operation: "workflow-env-files",
      cwd,
      args: ["ls-files", "-z", "--", ...files.map(({ path }) => `:(literal)${path}`)],
    })
    .pipe(
      Effect.filterOrFail((result) => result.exitCode === 0 && !result.stdoutTruncated),
      Effect.mapError(
        failed("Launchpad could not check which env file paths the repository commits."),
      ),
    );
  const tracked = listed.stdout.split("\0");
  const isCommitted = (path: string) =>
    tracked.some((entry) => entry === path || entry.startsWith(`${path}/`));
  const pending = files.filter(({ path }) => !isCommitted(path));
  const blocked = new Set(pending.length > 0 ? yield* runWriter(cwd, pending) : []);
  return {
    written: pending.flatMap(({ path }) => (blocked.has(path) ? [] : [path])),
    kept: files.flatMap(({ path }) => (isCommitted(path) || blocked.has(path) ? [path] : [])),
  };
});

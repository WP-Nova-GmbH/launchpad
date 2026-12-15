import * as NodeCrypto from "node:crypto";
// @effect-diagnostics-next-line nodeBuiltinImport:off
import type * as NodeFS from "node:fs";
import * as NodeUtil from "node:util";
import * as NodeSqlite from "node:sqlite";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import {
  THREAD_VM_MOVE_CHOOSE_FILES_AGAIN,
  ThreadVmMoveEnvironmentFilePath,
  ThreadVmMoveEnvironmentFilePaths,
} from "@t3tools/contracts";
import type { ProcessRunner } from "../processRunner.ts";
import { decodeUtf8 } from "../stream/collectUint8StreamText.ts";
import { restoreWorkspaceGitFiles, workspaceGit, workspaceGitText } from "./ThreadWorkspaceGit.ts";
import { physicalFs, workspaceFileSystem } from "./ThreadWorkspaceFileSystem.ts";
import {
  quoteWorkspacePath,
  workspaceFailure,
  ThreadWorkspaceTransferError,
} from "./ThreadWorkspaceTransferError.ts";

import { WorkspaceFile } from "@t3tools/contracts/threadTransfer";
export { WorkspaceFile } from "@t3tools/contracts/threadTransfer";
export { ThreadWorkspaceTransferError, workspaceFailure } from "./ThreadWorkspaceTransferError.ts";
export const foldPath = (value: string) => value.normalize("NFD").toLowerCase();

/** Keep the format portable between the supported Mac and Linux filesystems. */
export function safeWorkspacePath(value: string) {
  return (
    value.length > 0 &&
    !value
      .split("/")
      .some(
        (part) =>
          !part ||
          part === "." ||
          part === ".." ||
          part.toLowerCase() === ".git" ||
          part.toLowerCase() === ".t3" ||
          /[\\:]/.test(part) ||
          [...part].some((char) => char.charCodeAt(0) < 32) ||
          /[. ]$/.test(part),
      )
  );
}

export const workspaceFileHash = Effect.fnUntraced(function* (
  file: string,
  gitHash?: NodeCrypto.Hash,
  header?: Uint8Array,
) {
  const fs = yield* workspaceFileSystem;
  const hash = NodeCrypto.createHash("sha256");
  let size = 0;
  yield* fs.stream(file).pipe(
    Stream.runForEach((chunk) =>
      Effect.sync(() => {
        if (header && size < header.length)
          header.set(chunk.subarray(0, header.length - size), size);
        size += chunk.length;
        hash.update(chunk);
        gitHash?.update(chunk);
      }),
    ),
  );
  return { sha256: hash.digest("hex"), size };
});

// lstat is essential here: directory symlinks are data, never traversal instructions.
const lstat = (file: string) =>
  Effect.tryPromise({
    try: () => physicalFs.promises.lstat(file, { bigint: true }),
    catch: () => workspaceFailure("Workspace changed or became unreadable during transfer."),
  });
const signature = (stat: NodeFS.BigIntStats) =>
  `${stat.dev}:${stat.ino}:${stat.mode}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
const filesystemIdentity = (stat: NodeFS.BigIntStats) => `${stat.dev}:${stat.ino}`;

// Git can record a case alias on macOS. Native realpath returns the on-disk spelling.
const canonicalWorktreePath = (file: string) =>
  Effect.tryPromise({
    try: () => physicalFs.promises.realpath(file),
    catch: () => workspaceFailure("Could not verify the linked worktree path."),
  });

const readGitPath = Effect.fnUntraced(function* (root: string, option: string) {
  const { stdout } = yield* workspaceGit(root, ["rev-parse", "--path-format=absolute", option]);
  // Strip Git's record terminator without changing a path that contains whitespace.
  return yield* canonicalWorktreePath(stdout.replace(/\n$/, ""));
});

const linkedWorktreeIdentity = Effect.fnUntraced(function* (checkout: string, commonDir: string) {
  const fs = yield* workspaceFileSystem;
  const path = yield* Path.Path;
  return yield* Effect.gen(function* () {
    const checkoutStat = yield* lstat(checkout);
    if (!checkoutStat.isDirectory() || (yield* canonicalWorktreePath(checkout)) !== checkout)
      return null;
    const marker = path.join(checkout, ".git");
    const markerStat = yield* lstat(marker);
    if (!markerStat.isFile()) return null;
    const [top, adminDir, common] = yield* Effect.all(
      [
        readGitPath(checkout, "--show-toplevel"),
        readGitPath(checkout, "--absolute-git-dir"),
        readGitPath(checkout, "--git-common-dir"),
      ],
      { concurrency: 3 },
    );
    if (top !== checkout || common !== commonDir) return null;
    if (path.dirname(adminDir) !== path.join(commonDir, "worktrees")) return null;
    const backlink = decodeUtf8(yield* fs.readFile(path.join(adminDir, "gitdir")));
    // A listed checkout can still point at another worktree's admin directory.
    if (
      backlink.invalidUtf8 ||
      (yield* canonicalWorktreePath(path.resolve(adminDir, backlink.text.trimEnd()))) !==
        (yield* canonicalWorktreePath(marker))
    )
      return null;
    const admin = yield* lstat(adminDir);
    return {
      checkout: filesystemIdentity(checkoutStat),
      adminDir,
      admin: filesystemIdentity(admin),
      marker: signature(markerStat),
    };
  }).pipe(Effect.orElseSucceed(() => null));
});

function* worktreeRecords(result: Effect.Success<ReturnType<typeof workspaceGit>>) {
  const bytes = result.invalidStdoutBytes;
  if (!bytes) {
    yield* result.stdout.split("\0\0");
    return;
  }
  // A stale path can contain bytes that are not UTF-8. Decode complete records so a
  // replacement character from a damaged record can never identify a different directory.
  for (let start = 0; start < bytes.length;) {
    const end = bytes.indexOf("\0\0", start);
    if (end === -1) return;
    const record = decodeUtf8(bytes.subarray(start, end));
    if (!record.invalidUtf8) yield record.text;
    start = end + 2;
  }
}

const listNestedWorktrees = Effect.fnUntraced(function* (root: string) {
  const path = yield* Path.Path;
  const nested = new Map<
    string,
    NonNullable<Effect.Success<ReturnType<typeof linkedWorktreeIdentity>>>
  >();
  const result = yield* workspaceGit(root, ["worktree", "list", "--porcelain", "-z"], {
    allowFailure: true,
    rawStdoutOnInvalidUtf8: true,
    env: { LC_ALL: "C" },
  });
  if (result.code !== 0) {
    // Older Git cannot list NUL-delimited paths. Keep strict scanning in that case.
    if (result.code === 129 && result.stderr.startsWith("error: unknown switch `z'")) return nested;
    return yield* workspaceFailure("Git worktree could not verify the complete workspace state.");
  }
  const canonicalRoot = yield* canonicalWorktreePath(root);
  const candidates = new Set<string>();
  for (const record of worktreeRecords(result)) {
    const [location, ...fields] = record.split("\0");
    if (
      !location?.startsWith("worktree ") ||
      fields.some(
        (field) => field === "bare" || field === "prunable" || field.startsWith("prunable "),
      )
    )
      continue;
    const absolute = location.slice("worktree ".length);
    if (!path.isAbsolute(absolute)) continue;
    const checkout = yield* canonicalWorktreePath(absolute).pipe(Effect.orElseSucceed(() => null));
    if (!checkout) continue;
    const relative = path.relative(canonicalRoot, checkout);
    // Only the files that travel need portable names.
    if (
      relative &&
      relative !== ".." &&
      !relative.startsWith(`..${path.sep}`) &&
      !path.isAbsolute(relative)
    )
      candidates.add(relative.split(path.sep).join("/"));
  }
  if (!candidates.size) return nested;
  const commonDir = yield* readGitPath(root, "--git-common-dir");
  for (const relative of [...candidates].sort()) {
    if ([...nested.keys()].some((parent) => relative.startsWith(parent + "/"))) continue;
    const identity = yield* linkedWorktreeIdentity(path.join(canonicalRoot, relative), commonDir);
    if (identity) nested.set(relative, identity);
  }
  return nested;
});

const listTrackedPaths = Effect.fnUntraced(function* (
  root: string,
  pathspec: ReadonlyArray<string> = [],
) {
  const { stdout } = yield* workspaceGit(root, ["ls-files", "-z", "--", ...pathspec]);
  return stdout.split("\0").filter(Boolean);
});

const isEnvironmentPath = Schema.is(ThreadVmMoveEnvironmentFilePath);
const isEnvironmentSelection = Schema.is(ThreadVmMoveEnvironmentFilePaths);
export const isEnvironmentName = (entry: string) => {
  const name = entry.split("/").at(-1);
  return name === ".env" || name?.startsWith(".env.") === true;
};

const privateVmIgnoreConfig = Effect.fnUntraced(function* (root: string) {
  // Read just the ignore settings from normal Git configuration. Other
  // transfer commands keep the hardened configuration.
  const args: string[] = [];
  for (const [type, key] of [
    ["--path", "core.excludesFile"],
    ["--bool", "core.ignoreCase"],
    ["--bool", "core.precomposeUnicode"],
  ] as const) {
    const { code, stdout } = yield* workspaceGit(root, ["config", "--null", type, "--get", key], {
      allowFailure: true,
      env: {
        // Unlike ls-files and check-ignore, git config treats this as a config-file override.
        GIT_CONFIG: undefined,
        GIT_CONFIG_COUNT: process.env.GIT_CONFIG_COUNT,
        GIT_CONFIG_GLOBAL: process.env.GIT_CONFIG_GLOBAL,
        GIT_CONFIG_NOSYSTEM: process.env.GIT_CONFIG_NOSYSTEM,
      },
    });
    if (code === 1) continue;
    if (code !== 0 || !stdout.endsWith("\0"))
      return yield* workspaceFailure("Git could not read the checkout's ignore configuration.");
    args.push("-c", `${key}=${stdout.slice(0, -1)}`);
  }
  return args;
});

const checkIgnored = Effect.fnUntraced(function* (
  root: string,
  paths: ReadonlyArray<string>,
  ignoreConfig: ReadonlyArray<string>,
  env?: NodeJS.ProcessEnv,
) {
  if (!paths.length) return new Set<string>();
  const { stdout, code } = yield* workspaceGit(
    root,
    [...ignoreConfig, "check-ignore", "-z", "--stdin"],
    {
      stdin: `${paths.join("\0")}\0`,
      ...(env ? { env } : {}),
      allowFailure: true,
    },
  );
  if (code !== 0 && code !== 1)
    return yield* workspaceFailure("Git could not check which .env files are ignored.");
  return new Set(stdout.split("\0").filter(Boolean));
});

/** Git can classify a file from a saved checkpoint even if it is now absent on disk. */
export const findIgnoredPrivateVmEnvironmentFiles = Effect.fnUntraced(function* (
  root: string,
  entries: ReadonlyArray<string>,
) {
  const paths = entries.filter((entry) => safeWorkspacePath(entry) && isEnvironmentName(entry));
  if (!paths.length) return new Set<string>();
  return yield* checkIgnored(root, paths, yield* privateVmIgnoreConfig(root));
});

export const returnedEnvironmentFiles = Effect.fnUntraced(function* (
  root: string,
  files: ReadonlyArray<WorkspaceFile>,
) {
  const paths = files.flatMap((file) =>
    file.kind === "file" && isEnvironmentName(file.path) ? [file.path] : [],
  );
  const ignored = [...(yield* findIgnoredPrivateVmEnvironmentFiles(root, paths))];
  const unsupported = ignored.find((entry) => !isEnvironmentPath(entry));
  if (unsupported)
    return yield* new ThreadWorkspaceTransferError({
      message: `Git ignores ${quoteWorkspacePath(unsupported)}, but the move cannot protect this path. Move it outside the checkout and retry.`,
      requiresRetry: true,
    });
  if (!isEnvironmentSelection(ignored))
    return yield* new ThreadWorkspaceTransferError({
      message: `This VM has too many ignored .env files to protect ${quoteWorkspacePath(ignored[256]!)}. Keep at most 256 in the checkout and retry.`,
      requiresRetry: true,
    });
  return ignored;
});

export const verifyEnvironmentFileIgnores = Effect.fnUntraced(function* (
  root: string,
  files: ReadonlyArray<string> | undefined,
  staged?: string,
) {
  if (!files?.length) return;
  const path = yield* Path.Path;
  const env = staged
    ? {
        GIT_DIR: (yield* workspaceGit(root, ["rev-parse", "--absolute-git-dir"])).stdout.trimEnd(),
        GIT_INDEX_FILE: path.join(staged, ".git", "index"),
        GIT_WORK_TREE: staged,
      }
    : undefined;
  const ignored = yield* checkIgnored(
    staged ?? root,
    files,
    yield* privateVmIgnoreConfig(root),
    env,
  );
  const unsafe = files.filter((file) => !ignored.has(file));
  if (unsafe.length)
    return yield* workspaceFailure(
      `Git would stage ${unsafe.map((file) => quoteWorkspacePath(file)).join(", ")}. Add an ignore rule on the destination machine and retry the move.`,
    );
});

const validEnvironmentFile = Effect.fnUntraced(function* (root: string, entry: string) {
  const fs = yield* workspaceFileSystem;
  const path = yield* Path.Path;
  if (!isEnvironmentPath(entry)) return null;
  const parents = entry.split("/").slice(0, -1);
  return yield* Effect.gen(function* () {
    let directory = root;
    for (const name of parents) {
      directory = path.join(directory, name);
      if (
        !(yield* lstat(directory)).isDirectory() ||
        (yield* fs.exists(path.join(directory, ".git")))
      )
        return null;
    }
    const file = path.join(root, entry);
    if (!(yield* lstat(file)).isFile()) return null;
    const relative = path
      .relative(root, yield* fs.realPath(file))
      .split(path.sep)
      .join("/");
    return isEnvironmentPath(relative) ? relative : null;
  }).pipe(Effect.orElseSucceed(() => null));
});

const staleEnvironmentChoices = () =>
  new ThreadWorkspaceTransferError({
    message: `This checkout changed after you chose .env files. Tracked .env files move with the checkout. ${THREAD_VM_MOVE_CHOOSE_FILES_AGAIN}`,
    requiresRetry: true,
  });

const keyHalf = (value: string) =>
  NodeCrypto.createHash("sha256").update(value).digest("hex").slice(0, 32);
// The first half binds the checkout and its tracked .env paths, the second half the offered paths.
const checkoutKeyHalf = (key: string) => key.slice(0, 32);
const offeredFilesKeyHalf = (key: string) => key.slice(32);

const checkoutChangedWhileListing = () =>
  workspaceFailure("The checkout changed while listing .env files. Retry the check.");

const discoverPrivateVmEnvironmentFiles = Effect.fnUntraced(function* (
  checkout: string,
  ignoreConfig: ReadonlyArray<string>,
  checkoutChanged: () => ThreadWorkspaceTransferError,
  trackedPaths?: ReadonlyArray<string>,
) {
  const fs = yield* workspaceFileSystem;
  const before = yield* lstat(checkout);
  if (!before.isDirectory() || (yield* fs.realPath(checkout)) !== checkout)
    return yield* checkoutChanged();
  const { stdout } = yield* workspaceGit(checkout, [
    ...ignoreConfig,
    "ls-files",
    "-z",
    "--others",
    "--ignored",
    "--exclude-standard",
    "--",
    ":(top,glob)**/.env",
    ":(top,glob)**/.env.*",
    ":(exclude,icase,glob)**/node_modules/**",
    ":(exclude,icase,glob)**/.venv/**",
    ":(exclude,icase,glob)**/.t3/**",
  ]);
  const offered = new Set<string>();
  for (const entry of stdout.split("\0")) {
    const file = yield* validEnvironmentFile(checkout, entry);
    if (file !== null) offered.add(file);
  }
  const files = [...offered].sort();
  if (!isEnvironmentSelection(files))
    return yield* workspaceFailure("This checkout has too many ignored .env files to list.");
  const trackedEnvironmentFiles = (
    trackedPaths ??
    (yield* listTrackedPaths(checkout, [":(top,icase,glob)**/.env", ":(top,icase,glob)**/.env.*"]))
  )
    .filter((entry) => isEnvironmentName(entry.toLowerCase()))
    .sort();
  const identity = filesystemIdentity(before);
  if (filesystemIdentity(yield* lstat(checkout)) !== identity) return yield* checkoutChanged();
  const checkoutKey =
    keyHalf([checkout, identity, ...trackedEnvironmentFiles].join("\0")) +
    keyHalf(files.join("\0"));
  return { files, checkoutKey, identity };
});

/** List the available paths and identify the checkout and exact set offered to the user. */
export const listPrivateVmEnvironmentFiles = Effect.fn("listPrivateVmEnvironmentFiles")(function* (
  root: string,
) {
  const fs = yield* workspaceFileSystem;
  const checkout = yield* fs.realPath(root);
  const { stdout: top } = yield* workspaceGit(checkout, ["rev-parse", "--show-toplevel"]);
  if ((yield* fs.realPath(top.replace(/\n$/u, ""))) !== checkout)
    return yield* workspaceFailure(
      "This project isn’t at the root of its Git checkout, so its .env files can’t be listed.",
    );
  const { files, checkoutKey } = yield* discoverPrivateVmEnvironmentFiles(
    checkout,
    yield* privateVmIgnoreConfig(checkout),
    checkoutChangedWhileListing,
  );
  if ((yield* fs.realPath(root)) !== checkout) return yield* checkoutChangedWhileListing();
  return { files, checkoutKey };
});

const selectedEnvironmentFileChanged = (entry: string) =>
  new ThreadWorkspaceTransferError({
    message: `Selected .env file ${quoteWorkspacePath(entry)} was deleted or changed since you chose it. Restore it and retry, or cancel the move.`,
    requiresRetry: true,
  });

export const copySelectedEnvironmentFiles = Effect.fn("copySelectedEnvironmentFiles")(function* (
  root: string,
  artifact: string,
  environmentFiles: ReadonlyArray<string>,
  checkoutKey: string | undefined,
) {
  const fs = yield* workspaceFileSystem;
  const path = yield* Path.Path;
  if (!isEnvironmentSelection(environmentFiles))
    return yield* workspaceFailure("The .env file selection is invalid.");
  const ignoreConfig = yield* privateVmIgnoreConfig(root);
  if (checkoutKey !== undefined) {
    const offered = yield* discoverPrivateVmEnvironmentFiles(
      root,
      ignoreConfig,
      staleEnvironmentChoices,
    );
    if (checkoutKeyHalf(offered.checkoutKey) !== checkoutKeyHalf(checkoutKey))
      return yield* staleEnvironmentChoices();
  }
  const ignored = yield* checkIgnored(root, environmentFiles, ignoreConfig);
  yield* fs.makeDirectory(path.join(artifact, "objects"), { recursive: true, mode: 0o700 });
  const files: Array<Extract<WorkspaceFile, { kind: "file" }>> = [];
  for (const entry of environmentFiles) {
    if (!ignored.has(entry) || (yield* validEnvironmentFile(root, entry)) !== entry)
      return yield* selectedEnvironmentFileChanged(entry);
    const source = path.join(root, entry);
    const stat = yield* lstat(source);
    const candidate = path.join(artifact, "environment-candidate");
    yield* fs.copyFile(source, candidate);
    const digest = yield* workspaceFileHash(candidate);
    const target = path.join(artifact, "objects", digest.sha256);
    yield* fs.rename(candidate, target);
    yield* fs.chmod(target, 0o600);
    files.push({ kind: "file", path: entry, ...digest, executable: (stat.mode & 0o111n) !== 0n });
  }
  return files;
});

const pathIncludes = (entry: string, root: string) =>
  entry === root || entry.startsWith(`${root}/`);

function addPathAndParents(paths: Set<string>, entry: string) {
  for (let end = entry.length; end > 0; end = entry.lastIndexOf("/", end - 1))
    paths.add(entry.slice(0, end));
}

const changedFile = (entry: string) =>
  new ThreadWorkspaceTransferError({
    message: `Workspace file ${quoteWorkspacePath(entry)} changed during transfer. Stop its writer and retry.`,
    requiresRetry: true,
  });

const unsafeWorkspaceSymlink = (
  path: string,
  reason = "points outside the transferable repository",
) =>
  new ThreadWorkspaceTransferError({
    message: `Workspace symlink ${quoteWorkspacePath(path)} ${reason}.`,
    requiresRetry: true,
  });

export const validateWorkspaceFiles = Effect.fnUntraced(function* (
  files: ReadonlyArray<WorkspaceFile>,
  skippedWorktrees?: Iterable<string>,
) {
  const paths = new Map<string, WorkspaceFile>();
  const folded = new Map<string, WorkspaceFile>();
  const skipped = new Set(Array.from(skippedWorktrees ?? [], foldPath));
  for (const file of files) {
    if (!safeWorkspacePath(file.path) || paths.has(file.path) || folded.has(foldPath(file.path)))
      return yield* workspaceFailure(
        "Workspace paths are unsafe, duplicated, or collide on the destination filesystem.",
      );
    paths.set(file.path, file);
    folded.set(foldPath(file.path), file);
  }
  const targetParts = (target: string) =>
    !target || target.startsWith("/") || target.includes("\\") || target.includes("\0")
      ? null
      : target.split("/").toReversed();
  for (const file of files) {
    const parent = file.path.split("/").slice(0, -1);
    if (parent.length && paths.get(parent.join("/"))?.kind !== "directory")
      return yield* workspaceFailure("Workspace entries have a missing or non-directory parent.");
    if (file.kind === "symlink") {
      const remaining = targetParts(file.target);
      if (remaining === null) return yield* unsafeWorkspaceSymlink(file.path);
      const resolved = [...parent];
      let followed = 1;
      // Expand links before processing later '..' components, as the filesystem does.
      while (remaining.length) {
        const part = remaining.pop()!;
        if (!part || part === ".") continue;
        if (part === "..") {
          if (!resolved.length) return yield* unsafeWorkspaceSymlink(file.path);
          resolved.pop();
          continue;
        }
        if (!safeWorkspacePath(part)) return yield* unsafeWorkspaceSymlink(file.path);
        resolved.push(part);
        // Treat case/Unicode aliases conservatively for the supported Mac filesystem.
        const key = foldPath(resolved.join("/"));
        if (skipped.has(key))
          return yield* unsafeWorkspaceSymlink(
            file.path,
            "points into a linked worktree left on the source machine",
          );
        const next = folded.get(key);
        if (next?.kind !== "symlink") continue;
        if (++followed > 40)
          return yield* unsafeWorkspaceSymlink(
            file.path,
            "contains a cycle or exceeds the supported link depth",
          );
        const target = targetParts(next.target);
        if (target === null) return yield* unsafeWorkspaceSymlink(next.path);
        resolved.pop();
        for (const component of target) remaining.push(component);
      }
    }
  }
});

/** Writers must already be stopped. Repeated signatures/hashes detect changes; they cannot freeze external writers. */
export const scanWorkspaceFiles = Effect.fn("scanWorkspaceFiles")(function* (
  root: string,
  skipLocalDirectories?: true,
  environmentFiles?: ReadonlyArray<string>,
  checkoutKey?: string,
  gitObjectFormat?: "sha1" | "sha256",
) {
  const fs = yield* workspaceFileSystem;
  const path = yield* Path.Path;
  const files: WorkspaceFile[] = [];
  const sqlite = new Set<string>();
  const excludedPaths: string[] = [];
  const gitAware = environmentFiles !== undefined;
  const skipLocal = skipLocalDirectories || gitAware;
  const skippedWorktrees = skipLocal ? yield* listNestedWorktrees(root) : undefined;
  let trackedPaths = gitAware || skippedWorktrees?.size ? yield* listTrackedPaths(root) : undefined;
  const gitPaths = gitObjectFormat
    ? new Set(trackedPaths ?? (yield* listTrackedPaths(root)))
    : undefined;
  const gitObjectIds = new Map<string, string>();
  if (trackedPaths && skippedWorktrees?.size) {
    const foldedTracked = trackedPaths.map((file) => ({ file, key: foldPath(file) }));
    for (const entry of skippedWorktrees.keys()) {
      const key = foldPath(entry);
      const overlap = foldedTracked.find(
        ({ key: tracked }) => pathIncludes(key, tracked) || pathIncludes(tracked, key),
      );
      if (overlap)
        return yield* workspaceFailure(
          `Linked worktree ${entry} overlaps tracked checkout path ${overlap.file}.`,
        );
    }
  }
  let selected: Set<string> | undefined;
  let selectedAliases: Map<string, string> | undefined;
  let selectedEnvironmentFiles: Set<string> | undefined;
  let ignoredEnvironmentFiles: Set<string> | undefined;
  let uncheckedEnvironmentFiles: Set<string> | undefined;
  let intendedCheckoutIdentity: string | undefined;
  let offeredFilesChanged = false;
  if (environmentFiles !== undefined) {
    if (!isEnvironmentSelection(environmentFiles))
      return yield* workspaceFailure("The .env file selection is invalid.");
    selectedEnvironmentFiles = new Set(environmentFiles);
    const ignoreConfig = yield* privateVmIgnoreConfig(root);
    if (checkoutKey !== undefined) {
      const offered = yield* discoverPrivateVmEnvironmentFiles(
        root,
        ignoreConfig,
        staleEnvironmentChoices,
        trackedPaths,
      );
      if (checkoutKeyHalf(offered.checkoutKey) !== checkoutKeyHalf(checkoutKey))
        return yield* staleEnvironmentChoices();
      // Ignored files that appeared or disappeared since the picker stay local. Only a
      // file that Git stopped ignoring could travel against the user's choice.
      offeredFilesChanged =
        offeredFilesKeyHalf(offered.checkoutKey) !== offeredFilesKeyHalf(checkoutKey);
      intendedCheckoutIdentity = offered.identity;
      ignoredEnvironmentFiles = new Set(offered.files);
      uncheckedEnvironmentFiles = new Set(
        offered.files.filter((file) => !selectedEnvironmentFiles?.has(file)),
      );
    }
    if (environmentFiles.length > 0) {
      const ignored = yield* checkIgnored(root, environmentFiles, ignoreConfig);
      for (const entry of environmentFiles) {
        if (
          !ignored.has(entry) ||
          (ignoredEnvironmentFiles !== undefined && !ignoredEnvironmentFiles.has(entry)) ||
          (yield* validEnvironmentFile(root, entry)) !== entry ||
          [...(skippedWorktrees?.keys() ?? [])].some((checkout) =>
            pathIncludes(foldPath(entry), foldPath(checkout)),
          )
        )
          return yield* selectedEnvironmentFileChanged(entry);
      }
    }
    const { stdout } = yield* workspaceGit(root, [
      ...ignoreConfig,
      "ls-files",
      "-z",
      "--others",
      "--exclude-standard",
    ]);
    selected = new Set<string>();
    for (const entry of [...(trackedPaths ?? []), ...environmentFiles])
      addPathAndParents(selected, entry);
    for (const entry of stdout.split("\0").filter(Boolean)) {
      if (uncheckedEnvironmentFiles?.has(entry)) continue;
      // The picker's file list changed, so this file may have been offered and left unchecked.
      if (offeredFilesChanged && isEnvironmentName(entry) && !selectedEnvironmentFiles.has(entry))
        return yield* new ThreadWorkspaceTransferError({
          message: `Git no longer ignores ${quoteWorkspacePath(entry)}, so it would be copied to the VM. ${THREAD_VM_MOVE_CHOOSE_FILES_AGAIN}`,
          requiresRetry: true,
        });
      // Git emits an untracked nested repository as a directory, which the scan checks for .git.
      addPathAndParents(selected, entry.replace(/\/$/u, ""));
    }
    selectedAliases = new Map([...selected].map((entry) => [foldPath(entry), entry]));
  }
  const isDependencyDirectory = (name: string) => {
    const lowerName = name.toLowerCase();
    return lowerName === "node_modules" || (skipLocal && lowerName === ".venv");
  };
  let dependencyPaths: Set<string> | undefined;
  const sqliteSignature = Buffer.from("SQLite format 3\0");
  const fileHeader = Buffer.alloc(sqliteSignature.length);
  const sameEntry = (before: NodeFS.BigIntStats, after: NodeFS.BigIntStats) =>
    gitAware && before.isDirectory()
      ? before.mode === after.mode && filesystemIdentity(before) === filesystemIdentity(after)
      : signature(before) === signature(after);
  const walk = Effect.fnUntraced(function* (
    relative: string,
    inDependencies = false,
  ): Effect.fn.Return<
    void,
    ThreadWorkspaceTransferError | import("effect/PlatformError").PlatformError,
    FileSystem.FileSystem | Path.Path | ProcessRunner
  > {
    const directory = path.join(root, relative);
    const before = yield* lstat(directory);
    if (
      !relative &&
      intendedCheckoutIdentity &&
      filesystemIdentity(before) !== intendedCheckoutIdentity
    )
      return yield* staleEnvironmentChoices();
    if (!before.isDirectory() || (yield* fs.realPath(directory)) !== directory)
      return yield* workspaceFailure("A workspace directory changed into a link during transfer.");
    const names = (yield* fs.readDirectory(directory)).sort();
    for (const name of names) {
      const entry = relative ? `${relative}/${name}` : name;
      const lowerName = name.toLowerCase();
      const full = path.join(root, entry);
      // Git may normalize an untracked name differently from the directory entry.
      if (uncheckedEnvironmentFiles?.has(entry)) continue;
      if (selected && !selected.has(entry) && lowerName !== ".git" && lowerName !== ".t3") {
        const alias = selectedAliases?.get(foldPath(entry));
        if (alias === undefined) continue;
        const aliasParent = path.dirname(alias);
        if (aliasParent !== path.dirname(entry)) {
          const known = yield* lstat(path.join(root, aliasParent)).pipe(
            Effect.orElseSucceed(() => null),
          );
          if (known === null || filesystemIdentity(known) !== filesystemIdentity(before)) continue;
        }
        const aliasName = path.basename(alias);
        if (aliasName !== name) {
          // A case-sensitive checkout may have a different, excluded file with this spelling.
          if (names.includes(aliasName)) continue;
          const known = yield* lstat(path.join(directory, aliasName)).pipe(
            Effect.orElseSucceed(() => null),
          );
          if (
            known === null ||
            filesystemIdentity(known) !== filesystemIdentity(yield* lstat(full))
          )
            continue;
        }
      }
      const venv = skipLocal && lowerName === ".venv" ? yield* lstat(full) : undefined;
      const dependency =
        inDependencies ||
        lowerName === "node_modules" ||
        venv?.isDirectory() ||
        venv?.isSymbolicLink();
      if (lowerName === ".t3") {
        excludedPaths.push(entry);
        continue;
      }
      if (dependency) {
        // Tracked dependency fixtures are source. Only indexed paths and their parents travel.
        if (!dependencyPaths) {
          dependencyPaths = new Set();
          trackedPaths ??= yield* listTrackedPaths(root);
          for (const file of trackedPaths) {
            const parts = file.split("/");
            if (!parts.some(isDependencyDirectory)) continue;
            for (let i = 1; i <= parts.length; i++)
              dependencyPaths.add(parts.slice(0, i).join("/"));
          }
        }
        if (!dependencyPaths.has(entry)) {
          excludedPaths.push(entry);
          continue;
        }
      }
      if (name.toLowerCase() === ".git") {
        if (!relative) continue;
        return yield* workspaceFailure(
          "Nested repositories and submodules must be removed or handled before moving.",
        );
      }
      if (skippedWorktrees?.has(entry)) continue;
      if (!safeWorkspacePath(entry))
        return yield* workspaceFailure("A workspace filename cannot be transferred safely.");
      const stat = venv ?? (yield* lstat(full));
      if (selectedEnvironmentFiles?.delete(entry) && !stat.isFile())
        return yield* changedFile(entry);
      if (stat.isSymbolicLink())
        files.push({ kind: "symlink", path: entry, target: yield* fs.readLink(full) });
      else if (stat.isDirectory()) {
        files.push({ kind: "directory", path: entry });
        yield* walk(entry, dependency);
      } else if (stat.isFile()) {
        if (name === "PG_VERSION" || name === "WiredTiger")
          return yield* workspaceFailure(
            "This database requires an explicit stopped-workload export before moving.",
          );
        const gitHash =
          gitObjectFormat && gitPaths?.has(entry) && !isEnvironmentName(entry)
            ? NodeCrypto.createHash(gitObjectFormat).update(`blob ${stat.size}\0`)
            : undefined;
        const digest = yield* workspaceFileHash(full, gitHash, fileHeader);
        const isSqlite = digest.size >= fileHeader.length && fileHeader.equals(sqliteSignature);
        if (isSqlite) sqlite.add(entry);
        files.push({
          kind: "file",
          path: entry,
          ...digest,
          executable: (stat.mode & 0o111n) !== 0n,
        });
        if (gitHash && !isSqlite) gitObjectIds.set(entry, gitHash.digest("hex"));
      } else
        return yield* workspaceFailure(
          "Sockets, devices, and other live workspace files cannot be transferred.",
        );
      if (!sameEntry(stat, yield* lstat(full))) return yield* changedFile(entry);
    }
    if (!sameEntry(before, yield* lstat(directory)))
      return yield* workspaceFailure("Workspace entries changed during transfer.");
  });
  yield* walk("");
  // The registry is read before walking, including worktrees under directories we never enter.
  for (const [entry, identity] of skippedWorktrees ?? []) {
    const checkout = path.join(root, entry);
    if (
      filesystemIdentity(yield* lstat(checkout)) !== identity.checkout ||
      filesystemIdentity(yield* lstat(identity.adminDir)) !== identity.admin ||
      signature(yield* lstat(path.join(checkout, ".git"))) !== identity.marker
    )
      return yield* workspaceFailure(
        "Linked worktree registrations changed during export; retry the move.",
      );
  }
  for (const entry of selectedEnvironmentFiles ?? []) return yield* changedFile(entry);
  yield* validateWorkspaceFiles(files, skippedWorktrees?.keys());
  return {
    files,
    sqlite,
    gitObjectIds,
    excludedPaths: excludedPaths.sort(),
    skippedWorktrees,
    environmentFiles,
    ignoredEnvironmentFiles,
    checkoutKey,
  };
});

export const isWorkspaceSqliteSidecar = (path: string, sqlite: ReadonlySet<string>) =>
  ["-wal", "-shm", "-journal"].some(
    (suffix) => path.endsWith(suffix) && sqlite.has(path.slice(0, -suffix.length)),
  );

export const copyWorkspaceFiles = Effect.fn("copyWorkspaceFiles")(function* (
  root: string,
  artifact: string,
  scan: Effect.Success<ReturnType<typeof scanWorkspaceFiles>>,
  gitBackedPaths?: ReadonlySet<string>,
) {
  const fs = yield* workspaceFileSystem;
  const path = yield* Path.Path;
  yield* fs.makeDirectory(path.join(artifact, "objects"), { mode: 0o700 });
  const output: WorkspaceFile[] = [];
  for (const file of scan.files) {
    if (isWorkspaceSqliteSidecar(file.path, scan.sqlite)) continue;
    if (file.kind !== "file" || gitBackedPaths?.has(file.path)) {
      output.push(file);
      continue;
    }
    const source = path.join(root, file.path);
    if ((yield* fs.realPath(source)) !== source)
      return yield* workspaceFailure("Workspace file changed into a link.");
    if (scan.sqlite.has(file.path)) {
      const candidate = path.join(artifact, "sqlite-candidate");
      // SQLite's backup API includes committed WAL data and excludes unfinished transactions.
      // Let an admitted backup finish before closing its connection on interruption.
      yield* Effect.tryPromise({
        try: async () => {
          const db = new NodeSqlite.DatabaseSync(source, { readOnly: true, allowExtension: false });
          try {
            await NodeSqlite.backup(db, candidate);
          } finally {
            db.close();
          }
          const copy = new NodeSqlite.DatabaseSync(candidate, {
            readOnly: true,
            allowExtension: false,
          });
          try {
            const rows = copy.prepare("PRAGMA quick_check").all();
            if (rows.length !== 1 || rows[0]?.quick_check !== "ok")
              throw new Error("invalid SQLite backup");
          } finally {
            copy.close();
          }
        },
        catch: () => workspaceFailure("SQLite backup could not be verified."),
      }).pipe(Effect.uninterruptible);
      const digest = yield* workspaceFileHash(candidate);
      yield* fs.rename(candidate, path.join(artifact, "objects", digest.sha256));
      output.push({ ...file, ...digest });
    } else {
      const target = path.join(artifact, "objects", file.sha256);
      if (!(yield* fs.exists(target))) yield* fs.copyFile(source, target);
      const digest = yield* workspaceFileHash(target);
      if (digest.sha256 !== file.sha256 || digest.size !== file.size)
        return yield* changedFile(file.path);
      output.push(file);
    }
    const copied = output[output.length - 1]!;
    if (copied.kind === "file")
      yield* fs.chmod(path.join(artifact, "objects", copied.sha256), 0o600);
  }
  const after = yield* scanWorkspaceFiles(
    root,
    scan.skippedWorktrees ? true : undefined,
    scan.environmentFiles,
    scan.checkoutKey,
  );
  if (!NodeUtil.isDeepStrictEqual(after.skippedWorktrees, scan.skippedWorktrees))
    return yield* workspaceFailure(
      "Linked worktree registrations changed during export; retry the move.",
    );
  // SQLite's shared-memory lock bookkeeping may change when opening a read connection.
  const stable = (value: typeof scan) =>
    value.files.filter(
      (file) => !(file.path.endsWith("-shm") && value.sqlite.has(file.path.slice(0, -4))),
    );
  const captured = new Map(stable(scan).map((file) => [file.path, file]));
  for (const file of stable(after)) {
    if (!NodeUtil.isDeepStrictEqual(file, captured.get(file.path)))
      return yield* changedFile(file.path);
    captured.delete(file.path);
  }
  for (const entry of captured.keys()) return yield* changedFile(entry);
  return output;
});

export const flushWorkspace = Effect.fnUntraced(function* (
  root: string,
  files: ReadonlyArray<WorkspaceFile>,
) {
  const fs = yield* workspaceFileSystem;
  const path = yield* Path.Path;
  const gitDir = yield* fs.realPath(
    yield* workspaceGitText(root, ["rev-parse", "--absolute-git-dir"]),
  );
  for (const file of [
    path.join(gitDir, "index"),
    ...files.filter((f) => f.kind !== "symlink").map((f) => path.join(root, f.path)),
    gitDir,
    root,
  ])
    yield* Effect.scoped(
      fs.open(file, { flag: "r" }).pipe(Effect.flatMap((handle) => handle.sync)),
    );
});

export const materializeWorkspaceFiles = Effect.fn("materializeWorkspaceFiles")(function* (
  files: ReadonlyArray<WorkspaceFile>,
  artifact: string,
  destination: string,
  gitBackedFiles?: ReadonlyMap<string, string>,
  environmentFiles?: ReadonlyArray<string>,
) {
  const fs = yield* workspaceFileSystem;
  const path = yield* Path.Path;
  yield* validateWorkspaceFiles(files);
  const protectedPaths = new Set(environmentFiles);
  const deferred: Array<Extract<WorkspaceFile, { kind: "file" }>> = [];
  const copy = Effect.fnUntraced(function* (file: Extract<WorkspaceFile, { kind: "file" }>) {
    const target = path.join(destination, file.path);
    const source = path.join(artifact, "objects", file.sha256);
    if ((yield* fs.realPath(source)) !== source || !(yield* lstat(source)).isFile())
      return yield* workspaceFailure("Workspace object is not a regular artifact file.");
    yield* Effect.tryPromise({
      try: () => physicalFs.promises.copyFile(source, target, physicalFs.constants.COPYFILE_EXCL),
      catch: () =>
        workspaceFailure(
          "A destination file appeared during installation; it was not overwritten.",
        ),
    });
    const digest = yield* workspaceFileHash(target);
    if (digest.sha256 !== file.sha256 || digest.size !== file.size)
      return yield* workspaceFailure("Workspace object failed its integrity check.");
    yield* fs.chmod(target, file.executable ? 0o700 : 0o600);
  });
  const gitFiles: Array<{
    target: string;
    objectId: string;
    sha256: string;
    size: number;
    executable: boolean;
  }> = [];
  for (const file of [...files].sort(
    (a, b) => a.path.split("/").length - b.path.split("/").length,
  )) {
    const target = path.join(destination, file.path);
    if (file.kind === "directory") yield* fs.makeDirectory(target, { mode: 0o700 });
    else if (file.kind === "symlink") yield* fs.symlink(file.target, target);
    else {
      if (protectedPaths.has(file.path)) {
        deferred.push(file);
        continue;
      }
      const objectId = gitBackedFiles?.get(file.path);
      if (objectId) {
        gitFiles.push({ target, objectId, ...file });
        continue;
      }
      yield* copy(file);
    }
  }
  yield* restoreWorkspaceGitFiles(destination, gitFiles);
  if (!protectedPaths.size) return;
  if (deferred.length !== protectedPaths.size)
    return yield* workspaceFailure("A private .env file is missing or already indexed.");
  yield* flushWorkspace(
    destination,
    files.filter((file) => !protectedPaths.has(file.path)),
  );
  yield* verifyEnvironmentFileIgnores(destination, environmentFiles);
  for (const file of deferred) yield* copy(file);
});

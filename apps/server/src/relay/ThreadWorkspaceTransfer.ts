import * as NodeUtil from "node:util";
import * as Encoding from "effect/Encoding";
import * as Effect from "effect/Effect";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import {
  THREAD_VM_MOVE_CHOOSE_FILES_AGAIN,
  ThreadVmMoveEnvironmentFilePath,
} from "@t3tools/contracts";
import { syncThreadArtifactPath } from "./ThreadArtifactDurability.ts";
import { workspaceGit as git, workspaceGitText as gitText } from "./ThreadWorkspaceGit.ts";
import { workspaceFileSystem } from "./ThreadWorkspaceFileSystem.ts";
import {
  copyWorkspaceFiles,
  findIgnoredPrivateVmEnvironmentFiles,
  foldPath,
  isWorkspaceSqliteSidecar,
  materializeWorkspaceFiles,
  safeWorkspacePath,
  scanWorkspaceFiles,
  validateWorkspaceFiles,
  workspaceFailure,
  workspaceFileHash,
} from "./ThreadWorkspaceFiles.ts";
import {
  quoteWorkspacePath,
  ThreadWorkspaceOmittedFileError,
} from "./ThreadWorkspaceTransferError.ts";

import { ThreadWorkspaceManifest, type WorkspaceFile } from "@t3tools/contracts/threadTransfer";
import { normalizeGitRemoteUrl } from "@t3tools/shared/git";
export { ThreadWorkspaceManifest } from "@t3tools/contracts/threadTransfer";
const decodeManifest = Schema.decodeUnknownEffect(ThreadWorkspaceManifest);
const encodeManifest = Schema.encodeEffect(Schema.fromJsonString(ThreadWorkspaceManifest));
const checkpointPrefix = (threadId: string) =>
  `refs/t3/checkpoints/${Encoding.encodeBase64Url(threadId)}/turn/`;
const headRef = "refs/t3/transfer/head";
const indexRef = "refs/t3/transfer/index";
const isEnvironmentPath = Schema.is(ThreadVmMoveEnvironmentFilePath);

const readIndexBlobs = Effect.fnUntraced(function* (cwd: string, indexTree: string) {
  const { stdout } = yield* git(cwd, ["ls-tree", "-r", "--full-tree", "-z", indexTree]);
  const blobs = new Map<string, { objectId: string; executable: boolean }>();
  for (const entry of stdout.split("\0")) {
    const match = /^(100644|100755) blob ([a-f0-9]{40}|[a-f0-9]{64})\t([\s\S]+)$/.exec(entry);
    if (match) blobs.set(match[3]!, { objectId: match[2]!, executable: match[1] === "100755" });
  }
  return blobs;
});

export const resolveGitBackedFiles = Effect.fnUntraced(function* (
  checkout: string,
  manifest: Pick<ThreadWorkspaceManifest, "files" | "gitBackedPaths" | "indexTree">,
) {
  const gitBackedFiles = new Map<string, string>();
  if (!manifest.gitBackedPaths?.length) return gitBackedFiles;
  const blobs = yield* readIndexBlobs(checkout, manifest.indexTree);
  const files = new Map(manifest.files.map((file) => [file.path, file]));
  for (const entry of manifest.gitBackedPaths) {
    const blob = blobs.get(entry);
    const file = files.get(entry);
    if (
      !blob ||
      file?.kind !== "file" ||
      blob.executable !== file.executable ||
      isEnvironmentPath(entry)
    )
      return yield* workspaceFailure("Git workspace file does not match the saved index.");
    gitBackedFiles.set(entry, blob.objectId);
  }
  return gitBackedFiles;
});

const readSourceState = Effect.fnUntraced(function* (cwd: string, threadId: string) {
  const fs = yield* workspaceFileSystem;
  const path = yield* Path.Path;
  const top = yield* gitText(cwd, ["rev-parse", "--show-toplevel"]);
  if ((yield* fs.realPath(top)) !== cwd)
    return yield* workspaceFailure("Transfer must start at the repository checkout root.");
  const head = yield* gitText(cwd, ["rev-parse", "--verify", "HEAD^{commit}"]);
  const symbolic = yield* git(cwd, ["symbolic-ref", "--quiet", "--short", "HEAD"], {
    allowFailure: true,
  });
  if (symbolic.code !== 0 && symbolic.code !== 1)
    return yield* workspaceFailure("Cannot determine the source branch.");
  const branch = symbolic.code === 0 ? symbolic.stdout.trim() : null;
  const objectFormat = yield* gitText(cwd, ["rev-parse", "--show-object-format"]);
  if (objectFormat !== "sha1" && objectFormat !== "sha256")
    return yield* workspaceFailure("Unsupported Git object format.");
  const gitDir = yield* fs.realPath(yield* gitText(cwd, ["rev-parse", "--absolute-git-dir"]));
  for (const marker of [
    "index.lock",
    "MERGE_HEAD",
    "CHERRY_PICK_HEAD",
    "REVERT_HEAD",
    "rebase-merge",
    "rebase-apply",
  ]) {
    if (yield* fs.exists(path.join(gitDir, marker)))
      return yield* workspaceFailure("Finish the active Git operation before moving this thread.");
  }
  if ((yield* gitText(cwd, ["rev-parse", "--is-shallow-repository"])) !== "false")
    return yield* workspaceFailure("Fetch complete Git history before moving this checkout.");
  const listing = (yield* git(cwd, ["ls-files", "--stage", "-z"])).stdout;
  const trackedPaths: string[] = [];
  for (const entry of listing.split("\0").filter(Boolean)) {
    const match = /^(\d+) ([0-9a-f]+) ([0-3])\t([\s\S]+)$/.exec(entry);
    if (
      !match ||
      match[3] !== "0" ||
      !["100644", "100755", "120000"].includes(match[1]!) ||
      !safeWorkspacePath(match[4]!)
    )
      return yield* workspaceFailure(
        "Unmerged, sparse, nested, or excluded Git entries cannot be transferred.",
      );
    trackedPaths.push(match[4]!);
  }
  const tracked = (yield* git(cwd, ["ls-files", "-z"])).stdout;
  const filters = (yield* git(cwd, ["check-attr", "-z", "--stdin", "filter"], {
    stdin: tracked,
  })).stdout.split("\0");
  for (let i = 2; i < filters.length; i += 3) {
    if (filters[i] !== "unspecified" && filters[i] !== "unset")
      return yield* workspaceFailure(
        "Git LFS and custom checkout filters require a supported transfer adapter.",
      );
  }
  const refs = (yield* git(cwd, [
    "for-each-ref",
    "--format=%(refname) %(objectname) %(tree)",
    checkpointPrefix(threadId),
  ])).stdout;
  const checkpoints = refs.trim()
    ? refs
        .trim()
        .split("\n")
        .map((line) => {
          const [ref, commit, tree] = line.split(" ");
          return { ref: ref!, commit: commit!, tree: tree || commit! };
        })
    : [];
  const indexPath = path.join(gitDir, "index");
  const index = yield* workspaceFileHash(indexPath);
  return {
    head,
    branch,
    objectFormat: objectFormat as "sha1" | "sha256",
    checkpoints,
    trackedPaths,
    index,
    indexPath,
  };
});

const checkCheckpointEnvironmentFiles = Effect.fnUntraced(function* (
  root: string,
  state: Effect.Success<ReturnType<typeof readSourceState>>,
  selected: ReadonlyArray<string>,
  files: ReadonlyArray<WorkspaceFile>,
  artifact: string,
  ignoredAtCapture: ReadonlySet<string> | undefined,
) {
  const path = yield* Path.Path;
  const tracked = new Set(state.trackedPaths);
  const selectedPaths = new Set(selected);
  const copied = new Map(
    files.flatMap((file) =>
      file.kind === "file" && selectedPaths.has(file.path)
        ? [[file.path, file.sha256] as const]
        : [],
    ),
  );
  const blobs = new Map<string, string>();
  // The working file may already be gone. Hidden checkpoints still carry its bytes.
  const candidates = new Set<string>();
  for (const tree of new Set(state.checkpoints.map((checkpoint) => checkpoint.tree))) {
    const { stdout } = yield* git(root, ["ls-tree", "-r", "--full-tree", "-z", tree]);
    for (const entry of stdout.split("\0")) {
      const file = entry.slice(entry.indexOf("\t") + 1);
      const name = file.slice(file.lastIndexOf("/") + 1);
      if ((name !== ".env" && !name.startsWith(".env.")) || tracked.has(file)) continue;
      if (!safeWorkspacePath(file))
        return yield* new ThreadWorkspaceOmittedFileError({
          message: `A saved turn in this thread includes ${quoteWorkspacePath(file)}, which can’t be copied to a VM. Cancel the move to keep working here.`,
        });
      if (!selectedPaths.has(file)) {
        candidates.add(file);
        continue;
      }
      const digest = copied.get(file);
      if (!digest) return yield* workspaceFailure("A selected .env file is missing from the copy.");
      let blob = blobs.get(digest);
      if (!blob) {
        blob = yield* gitText(root, [
          "hash-object",
          "--no-filters",
          "--",
          path.join(artifact, "objects", digest),
        ]);
        blobs.set(digest, blob);
      }
      if (entry !== `100644 blob ${blob}\t${file}` && entry !== `100755 blob ${blob}\t${file}`)
        return yield* new ThreadWorkspaceOmittedFileError({
          message: `A saved turn in this thread includes a different version of ${quoteWorkspacePath(file)}. Cancel the move to keep that version on this machine.`,
        });
    }
  }
  if (candidates.size === 0) return;
  const file =
    [...candidates].find((candidate) => ignoredAtCapture?.has(candidate)) ??
    (yield* findIgnoredPrivateVmEnvironmentFiles(root, [...candidates])).values().next().value;
  if (file !== undefined)
    return yield* new ThreadWorkspaceOmittedFileError({
      message: `A saved turn in this thread includes ${quoteWorkspacePath(file)}, which you didn’t choose to copy. ${THREAD_VM_MOVE_CHOOSE_FILES_AGAIN}`,
    });
});

const findRepositoryRemote = Effect.fnUntraced(function* (root: string, canonicalKey: string) {
  const urls = yield* git(root, ["config", "--get-regexp", "^remote\\..*\\.url$"], {
    allowFailure: true,
  });
  for (const line of urls.code === 0 ? urls.stdout.split("\n") : []) {
    const [, remote, url] = /^remote\.(.+)\.url (.+)$/u.exec(line.trim()) ?? [];
    if (remote && url && normalizeGitRemoteUrl(url) === canonicalKey.toLowerCase()) return remote;
  }
  return undefined;
});

const findRemoteBase = Effect.fnUntraced(function* (root: string, remote: string, head: string) {
  for (const branch of ["HEAD", "main", "master"]) {
    const tip = yield* git(
      root,
      ["rev-parse", "--verify", "--quiet", `refs/remotes/${remote}/${branch}^{commit}`],
      { allowFailure: true },
    );
    if (tip.code !== 0) continue;
    const base = yield* git(root, ["merge-base", head, tip.stdout.trim()], {
      allowFailure: true,
    });
    return base.code === 0 ? base.stdout.trim() : undefined;
  }
  return undefined;
});

/** Requires a frozen thread and stopped external writers; never publishes or changes placement. */
export const exportThreadWorkspace = Effect.fn("exportThreadWorkspace")(function* (input: {
  readonly threadId: string;
  readonly workspaceRoot: string;
  readonly artifactRoot: string;
  readonly skipLocalDirectories?: true;
  readonly environmentFiles?: ReadonlyArray<string>;
  readonly environmentFileCheckoutKey?: string;
  readonly requiredFiles?: ReadonlyArray<string>;
  readonly gitBackedFiles?: true;
  readonly baseRepository?: string;
}) {
  const fs = yield* workspaceFileSystem;
  const path = yield* Path.Path;
  const root = yield* fs.realPath(input.workspaceRoot);
  const requestedArtifactRoot = path.resolve(input.artifactRoot);
  let ancestor = requestedArtifactRoot;
  while (!(yield* fs.exists(ancestor))) ancestor = path.dirname(ancestor);
  const resolvedArtifactRoot = path.resolve(
    yield* fs.realPath(ancestor),
    path.relative(ancestor, requestedArtifactRoot),
  );
  if (resolvedArtifactRoot === root || resolvedArtifactRoot.startsWith(`${root}${path.sep}`))
    return yield* workspaceFailure("Workspace artifacts must be stored outside the checkout.");
  yield* fs.makeDirectory(requestedArtifactRoot, { recursive: true, mode: 0o700 });
  const artifactRoot = yield* fs.realPath(requestedArtifactRoot);
  if (artifactRoot === root || artifactRoot.startsWith(`${root}${path.sep}`))
    return yield* workspaceFailure("Workspace artifacts must be stored outside the checkout.");
  const state = yield* readSourceState(root, input.threadId);
  const scan = yield* scanWorkspaceFiles(
    root,
    input.skipLocalDirectories,
    input.environmentFiles,
    input.environmentFileCheckoutKey,
    input.gitBackedFiles ? state.objectFormat : undefined,
  );
  if (input.requiredFiles?.length) {
    const omitted = [...(scan.skippedWorktrees?.keys() ?? [])].map(foldPath);
    const selected =
      input.environmentFiles === undefined
        ? undefined
        : new Set(scan.files.filter((file) => file.kind === "file").map((file) => file.path));
    for (const file of input.requiredFiles) {
      const relative = path.relative(root, path.resolve(file));
      if (
        !relative ||
        relative === ".." ||
        relative.startsWith(`..${path.sep}`) ||
        path.isAbsolute(relative)
      )
        continue;
      const source = relative.split(path.sep).join("/");
      const folded = foldPath(source);
      if (omitted.some((entry) => folded === entry || folded.startsWith(`${entry}/`)))
        return yield* new ThreadWorkspaceOmittedFileError({
          message:
            "Codex history refers to a file in a linked worktree that stays on this machine. Cancel the move to keep working here.",
        });
      if (selected && !selected.has(source)) {
        return yield* new ThreadWorkspaceOmittedFileError({
          message: isEnvironmentPath(source)
            ? `Codex history refers to ${quoteWorkspacePath(source)}, which you didn’t choose to copy. ${THREAD_VM_MOVE_CHOOSE_FILES_AGAIN}`
            : `Codex history refers to ${quoteWorkspacePath(source)}, which stays on this machine. Cancel the move to keep working here.`,
        });
      }
    }
  }
  yield* fs.makeDirectory(artifactRoot, { recursive: true, mode: 0o700 });
  const directory = yield* fs.makeTempDirectory({ directory: artifactRoot, prefix: "workspace-" });
  return yield* Effect.gen(function* () {
    const temporaryGit = path.join(directory, "git-build");
    yield* git(directory, [
      "init",
      "--bare",
      `--object-format=${state.objectFormat}`,
      temporaryGit,
    ]);
    const sourceObjects = yield* fs.realPath(
      path.resolve(root, yield* gitText(root, ["rev-parse", "--git-path", "objects"])),
    );
    // The alternate exists only in the temporary builder. The final bundle is self-contained.
    yield* fs.writeFileString(
      path.join(temporaryGit, "objects", "info", "alternates"),
      `${sourceObjects}\n`,
      { mode: 0o600 },
    );
    const indexPath = path.join(directory, "index");
    yield* fs.copyFile(state.indexPath, indexPath);
    const indexEnv = {
      GIT_INDEX_FILE: indexPath,
      GIT_OBJECT_DIRECTORY: path.join(temporaryGit, "objects"),
    };
    yield* git(
      root,
      ["update-index", "--no-split-index", "--no-fsmonitor", "--no-untracked-cache"],
      { env: indexEnv },
    );
    const indexTree = yield* gitText(root, ["write-tree"], indexEnv);
    const indexCommit = (yield* git(temporaryGit, ["commit-tree", indexTree, "-p", state.head], {
      stdin: "Portable workspace index\n",
      env: {
        GIT_AUTHOR_NAME: "Launchpad",
        GIT_AUTHOR_EMAIL: "workspace@localhost",
        GIT_AUTHOR_DATE: "2000-01-01T00:00:00Z",
        GIT_COMMITTER_NAME: "Launchpad",
        GIT_COMMITTER_EMAIL: "workspace@localhost",
        GIT_COMMITTER_DATE: "2000-01-01T00:00:00Z",
      },
    })).stdout.trim();
    const refs = [
      { ref: headRef, commit: state.head },
      { ref: indexRef, commit: indexCommit },
      ...state.checkpoints,
    ];
    for (const ref of refs) yield* git(temporaryGit, ["update-ref", ref.ref, ref.commit]);
    const bundlePath = path.join(directory, "repository.bundle");
    const baseRemote =
      input.baseRepository === undefined
        ? undefined
        : yield* findRepositoryRemote(root, input.baseRepository);
    const baseCommit =
      baseRemote === undefined ? undefined : yield* findRemoteBase(root, baseRemote, state.head);
    yield* git(temporaryGit, [
      "bundle",
      "create",
      bundlePath,
      ...refs.map((ref) => ref.ref),
      ...(baseCommit === undefined ? [] : [`^${baseCommit}`]),
    ]);
    const blobs =
      input.gitBackedFiles && scan.gitObjectIds.size > 0
        ? yield* readIndexBlobs(temporaryGit, indexTree).pipe(Effect.orElseSucceed(() => null))
        : null;
    const matchingPaths = new Set<string>();
    if (blobs) {
      for (const file of scan.files) {
        if (file.kind !== "file" || isWorkspaceSqliteSidecar(file.path, scan.sqlite)) continue;
        const blob = blobs.get(file.path);
        if (
          blob &&
          blob.executable === file.executable &&
          blob.objectId === scan.gitObjectIds.get(file.path)
        )
          matchingPaths.add(file.path);
      }
    }
    const gitBackedPaths = matchingPaths.size > 0 ? matchingPaths : undefined;
    const files = yield* copyWorkspaceFiles(root, directory, scan, gitBackedPaths);
    if (input.environmentFiles !== undefined)
      yield* checkCheckpointEnvironmentFiles(
        root,
        state,
        input.environmentFiles,
        files,
        directory,
        scan.ignoredEnvironmentFiles,
      );
    if (!NodeUtil.isDeepStrictEqual(yield* readSourceState(root, input.threadId), state))
      return yield* workspaceFailure(
        "Git state changed during export; stop its writers and retry.",
      );
    yield* fs.remove(temporaryGit, { recursive: true });
    const manifest: ThreadWorkspaceManifest = {
      format: baseCommit
        ? "launchpad-workspace-v4"
        : gitBackedPaths
          ? "launchpad-workspace-v3"
          : input.environmentFiles?.length
            ? "launchpad-workspace-v2"
            : "launchpad-workspace-v1",
      threadId: input.threadId,
      objectFormat: state.objectFormat,
      head: state.head,
      branch: state.branch,
      indexTree,
      indexCommit,
      checkpoints: state.checkpoints.map(({ ref, commit }) => ({ ref, commit })),
      bundle: yield* workspaceFileHash(bundlePath),
      index: yield* workspaceFileHash(indexPath),
      files,
      ...(gitBackedPaths ? { gitBackedPaths: [...gitBackedPaths] } : {}),
      ...(input.environmentFiles?.length ? { environmentFiles: input.environmentFiles } : {}),
      ...(baseCommit ? { baseCommit } : {}),
    };
    yield* fs.chmod(indexPath, 0o600);
    yield* fs.chmod(bundlePath, 0o600);
    yield* fs.writeFileString(
      path.join(directory, "manifest.json"),
      yield* encodeManifest(manifest),
      { mode: 0o600, flag: "wx" },
    );
    return { directory, manifest };
  }).pipe(Effect.onError(() => fs.remove(directory, { recursive: true }).pipe(Effect.ignore)));
});

const excludeImportedEnvironmentFiles = Effect.fnUntraced(function* (
  directory: string,
  environmentFiles: ReadonlyArray<string>,
) {
  const fs = yield* workspaceFileSystem;
  const path = yield* Path.Path;
  const rules = environmentFiles.map((file) => `/${file.replace(/[\\*?[\] ]/gu, "\\$&")}`);
  const info = path.join(directory, ".git", "info");
  const exclude = path.join(info, "exclude");
  yield* fs.makeDirectory(info, { recursive: true, mode: 0o700 });
  yield* fs.writeFileString(exclude, `\n${rules.join("\n")}\n`, {
    flag: "a",
    mode: 0o600,
  });
  // A transferred .gitignore has priority over info/exclude. Fail before activation
  // if any selected file is tracked or a higher-priority rule makes it stageable.
  const { stdout } = yield* git(directory, ["check-ignore", "-z", "--stdin"], {
    stdin: `${environmentFiles.join("\0")}\0`,
    allowFailure: true,
  });
  const ignored = new Set(stdout.split("\0"));
  for (const file of environmentFiles)
    if (!ignored.has(file))
      return yield* workspaceFailure(
        `Could not keep the copied .env file ${quoteWorkspacePath(file)} ignored by Git on the VM.`,
      );
  yield* syncThreadArtifactPath(exclude);
  yield* syncThreadArtifactPath(info);
});

type WorkspaceRef = { readonly ref: string; readonly commit: string };
export type FetchWorkspaceBase<E, R> = (
  checkout: string,
  commit: string,
) => Effect.Effect<void, E, R>;

const fetchWorkspaceBase = Effect.fnUntraced(function* <E, R>(
  checkout: string,
  baseCommit: string,
  fetchBase: FetchWorkspaceBase<E, R> | undefined,
) {
  if (!fetchBase)
    return yield* workspaceFailure(
      "This move needs Git history from the repository's remote, which this environment can't fetch.",
    );
  yield* fetchBase(checkout, baseCommit);
  const fetched = yield* git(checkout, ["cat-file", "-e", `${baseCommit}^{commit}`], {
    allowFailure: true,
  });
  if (fetched.code !== 0)
    return yield* workspaceFailure(
      "Couldn't get the Git history this move builds on from the repository's remote.",
    );
});

const selectBundledRefs = Effect.fnUntraced(function* (
  checkout: string,
  bundle: string,
  expected: ReadonlyArray<WorkspaceRef>,
  baseCommit: string | undefined,
) {
  const heads = new Set((yield* gitText(checkout, ["bundle", "list-heads", bundle])).split("\n"));
  const bundled = expected.filter((ref) => heads.delete(`${ref.commit} ${ref.ref}`));
  const mismatch = () =>
    workspaceFailure("Git bundle does not match the selected thread's references.");
  if (heads.size > 0) return yield* mismatch();
  for (const ref of expected) {
    if (bundled.includes(ref)) continue;
    const inBase =
      baseCommit !== undefined &&
      (yield* git(checkout, ["merge-base", "--is-ancestor", ref.commit, baseCommit], {
        allowFailure: true,
      })).code === 0;
    if (!inBase) return yield* mismatch();
  }
  return bundled;
});

/** Imports to a new quarantine checkout. Checkout claims and ownership activation happen separately. */
export const importThreadWorkspace = Effect.fn("importThreadWorkspace")(function* <
  E = never,
  R = never,
>(input: {
  readonly threadId: string;
  readonly manifest: unknown;
  readonly artifactDirectory: string;
  readonly destinationRoot: string;
  readonly fetchBase?: FetchWorkspaceBase<E, R>;
}) {
  const fs = yield* workspaceFileSystem;
  const path = yield* Path.Path;
  const manifest = yield* decodeManifest(input.manifest);
  if (manifest.threadId !== input.threadId)
    return yield* workspaceFailure("Workspace belongs to another thread.");
  yield* validateWorkspaceFiles(manifest.files);
  if (manifest.environmentFiles) {
    const regularFiles = new Set(
      manifest.files.filter((file) => file.kind === "file").map((file) => file.path),
    );
    if (manifest.environmentFiles.some((file) => !regularFiles.has(file)))
      return yield* workspaceFailure("A copied .env file is missing from this workspace.");
  }
  const prefix = checkpointPrefix(input.threadId);
  if (
    new Set(manifest.checkpoints.map((ref) => ref.ref)).size !== manifest.checkpoints.length ||
    manifest.checkpoints.some(
      (ref) => !ref.ref.startsWith(prefix) || !/^\d+$/.test(ref.ref.slice(prefix.length)),
    )
  )
    return yield* workspaceFailure("Workspace contains checkpoint references from another thread.");
  const root = yield* fs.realPath(input.artifactDirectory);
  for (const [name, expected] of [
    ["repository.bundle", manifest.bundle],
    ["index", manifest.index],
  ] as const) {
    const file = path.join(root, name);
    if (
      (yield* fs.realPath(file)) !== file ||
      !NodeUtil.isDeepStrictEqual(yield* workspaceFileHash(file), expected)
    )
      return yield* workspaceFailure("Git artifact failed its integrity check.");
  }
  yield* fs.makeDirectory(input.destinationRoot, { recursive: true, mode: 0o700 });
  const directory = yield* fs.makeTempDirectory({
    directory: input.destinationRoot,
    prefix: "checkout-",
  });
  return yield* Effect.gen(function* () {
    yield* git(directory, ["init", `--object-format=${manifest.objectFormat}`, "."]);
    if (manifest.branch)
      yield* git(directory, ["check-ref-format", `refs/heads/${manifest.branch}`]);
    const bundle = path.join(root, "repository.bundle");
    if (manifest.baseCommit !== undefined)
      yield* fetchWorkspaceBase(directory, manifest.baseCommit, input.fetchBase);
    yield* git(directory, ["bundle", "verify", bundle]);
    const expectedRefs = [
      { ref: headRef, commit: manifest.head },
      { ref: indexRef, commit: manifest.indexCommit },
      ...manifest.checkpoints,
    ];
    const bundled = yield* selectBundledRefs(directory, bundle, expectedRefs, manifest.baseCommit);
    yield* git(directory, [
      "fetch",
      "--no-tags",
      "--no-write-fetch-head",
      bundle,
      ...bundled.map((ref) => `+${ref.ref}:${ref.ref}`),
    ]);
    for (const ref of expectedRefs)
      if (!bundled.includes(ref)) yield* git(directory, ["update-ref", ref.ref, ref.commit]);
    yield* git(directory, ["fsck", "--full", "--strict", "--no-reflogs"]);
    if (
      (yield* gitText(directory, ["rev-parse", `${manifest.indexCommit}^{tree}`])) !==
      manifest.indexTree
    )
      return yield* workspaceFailure("The saved Git index is not bound to its bundle.");
    yield* fs.copyFile(path.join(root, "index"), path.join(directory, ".git", "index"));
    // Intent-to-add entries refer to Git's empty blob, which write-tree omits from the saved tree.
    yield* git(directory, ["hash-object", "-w", "--stdin"], { stdin: "" });
    if ((yield* gitText(directory, ["write-tree"])) !== manifest.indexTree)
      return yield* workspaceFailure("The saved Git index failed validation.");
    if (manifest.branch) {
      yield* git(directory, ["symbolic-ref", "HEAD", `refs/heads/${manifest.branch}`]);
      yield* git(directory, ["update-ref", `refs/heads/${manifest.branch}`, manifest.head]);
    } else yield* git(directory, ["update-ref", "--no-deref", "HEAD", manifest.head]);
    yield* materializeWorkspaceFiles(
      manifest.files,
      root,
      directory,
      yield* resolveGitBackedFiles(directory, manifest),
    );
    if (manifest.environmentFiles)
      yield* excludeImportedEnvironmentFiles(directory, manifest.environmentFiles);
    yield* git(directory, ["update-ref", "-d", headRef]);
    yield* git(directory, ["update-ref", "-d", indexRef]);
    return { workspaceRoot: directory, manifest };
  }).pipe(Effect.onError(() => fs.remove(directory, { recursive: true }).pipe(Effect.ignore)));
});

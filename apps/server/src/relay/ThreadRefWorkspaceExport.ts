import * as Effect from "effect/Effect";
import * as Path from "effect/Path";
import { THREAD_VM_MOVE_CHOOSE_FILES_AGAIN } from "@t3tools/contracts";
import type { ThreadWorkspaceManifest, WorkspaceFile } from "@t3tools/contracts/threadTransfer";
import {
  checkpointPrefix,
  findRepositoryRemote,
  headRef,
  indexRef,
  openWorkspaceBuilder,
  resolveWorkspaceArtifactRoot,
  writeIndexCommit,
  writeWorkspaceBundle,
  writeWorkspaceManifest,
} from "./ThreadWorkspaceArchive.ts";
import {
  hashWorkspaceGitBlobs,
  restoreWorkspaceGitFiles,
  workspaceGit as git,
  workspaceGitText as gitText,
} from "./ThreadWorkspaceGit.ts";
import { workspaceFileSystem } from "./ThreadWorkspaceFileSystem.ts";
import {
  copySelectedEnvironmentFiles,
  isEnvironmentName,
  safeWorkspacePath,
  validateWorkspaceFiles,
  workspaceFileHash,
} from "./ThreadWorkspaceFiles.ts";
import {
  quoteWorkspacePath,
  ThreadWorkspaceTransferError,
  workspaceFailure,
} from "./ThreadWorkspaceTransferError.ts";

type StartBlob = {
  readonly mode: "100644" | "100755" | "120000";
  readonly objectId: string;
  readonly size: number;
  readonly path: string;
};

const compareScanOrder = (left: WorkspaceFile, right: WorkspaceFile) => {
  const a = left.path.split("/"),
    b = right.path.split("/");
  for (let i = 0; i < Math.min(a.length, b.length); i++)
    if (a[i] !== b[i]) return a[i]! < b[i]! ? -1 : 1;
  return a.length - b.length;
};

const readStartCommit = Effect.fnUntraced(function* (input: {
  readonly root: string;
  readonly threadId: string;
  readonly startCommit: string;
  readonly branch: string;
}) {
  const fs = yield* workspaceFileSystem;
  const top = yield* gitText(input.root, ["rev-parse", "--show-toplevel"]);
  if ((yield* fs.realPath(top)) !== input.root)
    return yield* workspaceFailure("Transfer must start at the repository checkout root.");
  const objectFormat = yield* gitText(input.root, ["rev-parse", "--show-object-format"]);
  if (objectFormat !== "sha1" && objectFormat !== "sha256")
    return yield* workspaceFailure("Unsupported Git object format.");
  const commit = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u.test(input.startCommit)
    ? yield* git(
        input.root,
        ["rev-parse", "--verify", "--quiet", `${input.startCommit}^{commit}`],
        {
          allowFailure: true,
        },
      )
    : undefined;
  if (commit?.code !== 0 || commit.stdout.trim() !== input.startCommit)
    return yield* workspaceFailure(
      "The start commit isn't in this checkout. Fetch the branch and retry.",
    );
  const branch = yield* git(input.root, ["check-ref-format", `refs/heads/${input.branch}`], {
    allowFailure: true,
  });
  if (branch.code !== 0 || input.branch.startsWith("-"))
    return yield* workspaceFailure(
      `${quoteWorkspacePath(input.branch)} isn't a valid branch name.`,
    );
  const checkpoint = yield* gitText(input.root, [
    "for-each-ref",
    "--count=1",
    "--format=%(refname)",
    checkpointPrefix(input.threadId),
  ]);
  if (checkpoint) return yield* workspaceFailure("Only a new thread can start from a branch.");
  return objectFormat;
});

const listStartTree = Effect.fnUntraced(function* (root: string, commit: string) {
  const { stdout } = yield* git(root, ["ls-tree", "-r", "-t", "-l", "-z", "--full-tree", commit]);
  const directories: string[] = [];
  const blobs: StartBlob[] = [];
  for (const entry of stdout.split("\0").filter(Boolean)) {
    const [, mode, type, objectId, size, path] =
      /^(\d{6}) (blob|tree|commit) ([0-9a-f]{40}|[0-9a-f]{64}) +(-|\d+)\t([\s\S]+)$/u.exec(entry) ??
      [];
    if (!path || !safeWorkspacePath(path))
      return yield* workspaceFailure(
        "A filename on the start branch cannot be transferred safely.",
      );
    if (type === "commit")
      return yield* workspaceFailure("Submodules can't be transferred to a VM yet.");
    if (type === "tree") directories.push(path);
    else if (mode === "100644" || mode === "100755" || mode === "120000")
      blobs.push({ mode, objectId: objectId!, size: Number(size), path });
    else
      return yield* workspaceFailure("The start branch has a file type that can't be transferred.");
  }
  return { directories, blobs };
});

const checkStartFilters = Effect.fnUntraced(function* (
  root: string,
  indexEnv: NodeJS.ProcessEnv,
  paths: ReadonlyArray<string>,
) {
  if (!paths.length) return;
  const filters = (yield* git(root, ["check-attr", "--cached", "-z", "--stdin", "filter"], {
    stdin: `${paths.join("\0")}\0`,
    env: indexEnv,
  })).stdout.split("\0");
  for (let i = 2; i < filters.length; i += 3)
    if (filters[i] !== "unspecified" && filters[i] !== "unset")
      return yield* workspaceFailure(
        "Git LFS and custom checkout filters require a supported transfer adapter.",
      );
});

const describeStartFiles = Effect.fnUntraced(function* (
  root: string,
  tree: Effect.Success<ReturnType<typeof listStartTree>>,
) {
  const links = new Set(
    tree.blobs.flatMap((blob) => (blob.mode === "120000" ? [blob.objectId] : [])),
  );
  const hashed = yield* hashWorkspaceGitBlobs(root, tree.blobs, links);
  const decoder = new TextDecoder("utf-8", { fatal: true });
  const files: WorkspaceFile[] = tree.directories.map((path) => ({ kind: "directory", path }));
  for (const blob of tree.blobs) {
    const object = hashed.get(blob.objectId);
    if (!object) return yield* workspaceFailure("Git could not read the files to transfer.");
    if (blob.mode !== "120000") {
      files.push({
        kind: "file",
        path: blob.path,
        sha256: object.sha256,
        size: blob.size,
        executable: blob.mode === "100755",
      });
      continue;
    }
    const target = yield* Effect.try({
      try: () => decoder.decode(object.content),
      catch: () =>
        workspaceFailure(`Symlink ${quoteWorkspacePath(blob.path)} has an unreadable target.`),
    });
    files.push({ kind: "symlink", path: blob.path, target });
  }
  return files;
});

const addEnvironmentFiles = Effect.fnUntraced(function* (
  files: Array<WorkspaceFile>,
  environment: ReadonlyArray<WorkspaceFile>,
) {
  const known = new Set(files.map((file) => file.path));
  for (const file of environment) {
    if (known.has(file.path))
      return yield* new ThreadWorkspaceTransferError({
        message: `${quoteWorkspacePath(file.path)} is tracked on the start branch, so it can't be copied as an ignored .env file. ${THREAD_VM_MOVE_CHOOSE_FILES_AGAIN}`,
        requiresRetry: true,
      });
    const parts = file.path.split("/");
    for (let end = 1; end < parts.length; end++) {
      const directory = parts.slice(0, end).join("/");
      if (known.has(directory)) continue;
      known.add(directory);
      files.push({ kind: "directory", path: directory });
    }
    known.add(file.path);
    files.push(file);
  }
});

const saveTrackedEnvironmentFiles = Effect.fnUntraced(function* (
  root: string,
  directory: string,
  blobs: ReadonlyArray<StartBlob>,
  files: ReadonlyArray<WorkspaceFile>,
) {
  const fs = yield* workspaceFileSystem;
  const path = yield* Path.Path;
  const templates = new Map(
    blobs
      .filter((blob) => blob.mode !== "120000" && isEnvironmentName(blob.path))
      .map((blob) => [blob.path, blob.objectId]),
  );
  const saved = new Set<string>();
  const objects = [];
  for (const file of files) {
    const objectId = templates.get(file.path);
    if (!objectId || file.kind !== "file" || saved.has(file.sha256)) continue;
    saved.add(file.sha256);
    const target = path.join(directory, "objects", file.sha256);
    if (!(yield* fs.exists(target))) objects.push({ ...file, objectId, target, executable: false });
  }
  yield* restoreWorkspaceGitFiles(root, objects);
});

const findStartBase = Effect.fnUntraced(function* (
  root: string,
  commit: string,
  repository: string | undefined,
) {
  const remote =
    repository === undefined ? undefined : yield* findRepositoryRemote(root, repository);
  const published =
    remote !== undefined &&
    (yield* gitText(root, [
      "for-each-ref",
      "--count=1",
      "--format=%(refname)",
      "--contains",
      commit,
      `refs/remotes/${remote}/`,
    ])) !== "";
  if (published) return commit;
  if ((yield* gitText(root, ["rev-parse", "--is-shallow-repository"])) !== "false")
    return yield* workspaceFailure("Fetch complete Git history before moving this checkout.");
  return undefined;
});

export const exportRefWorkspace = Effect.fn("exportRefWorkspace")(function* (input: {
  readonly threadId: string;
  readonly workspaceRoot: string;
  readonly artifactRoot: string;
  readonly startCommit: string;
  readonly branch: string;
  readonly environmentFiles: ReadonlyArray<string>;
  readonly environmentFileCheckoutKey?: string;
  readonly baseRepository?: string;
}) {
  const fs = yield* workspaceFileSystem;
  const root = yield* fs.realPath(input.workspaceRoot);
  const objectFormat = yield* readStartCommit({ ...input, root });
  const artifactRoot = yield* resolveWorkspaceArtifactRoot(root, input.artifactRoot);
  const tree = yield* listStartTree(root, input.startCommit);
  const directory = yield* fs.makeTempDirectory({ directory: artifactRoot, prefix: "workspace-" });
  return yield* Effect.gen(function* () {
    const builder = yield* openWorkspaceBuilder(root, directory, objectFormat);
    yield* git(root, ["read-tree", input.startCommit], { env: builder.indexEnv });
    const indexTree = yield* gitText(root, ["write-tree"], builder.indexEnv);
    if (indexTree !== (yield* gitText(root, ["rev-parse", `${input.startCommit}^{tree}`])))
      return yield* workspaceFailure("The start commit's files could not be indexed.");
    yield* checkStartFilters(
      root,
      builder.indexEnv,
      tree.blobs.map((blob) => blob.path),
    );
    const files = yield* describeStartFiles(root, tree);
    const gitBacked = new Set(
      tree.blobs.flatMap((blob) =>
        blob.mode === "120000" || isEnvironmentName(blob.path) ? [] : [blob.path],
      ),
    );
    yield* addEnvironmentFiles(
      files,
      yield* copySelectedEnvironmentFiles(
        root,
        directory,
        input.environmentFiles,
        input.environmentFileCheckoutKey,
      ),
    );
    files.sort(compareScanOrder);
    yield* validateWorkspaceFiles(files);
    yield* saveTrackedEnvironmentFiles(root, directory, tree.blobs, files);
    const indexCommit = yield* writeIndexCommit(builder.temporaryGit, indexTree, input.startCommit);
    const baseCommit = yield* findStartBase(root, input.startCommit, input.baseRepository);
    const bundlePath = yield* writeWorkspaceBundle(
      builder.temporaryGit,
      directory,
      [
        { ref: headRef, commit: input.startCommit },
        { ref: indexRef, commit: indexCommit },
      ],
      baseCommit,
    );
    yield* fs.remove(builder.temporaryGit, { recursive: true });
    const manifest: ThreadWorkspaceManifest = {
      format: baseCommit ? "launchpad-workspace-v4" : "launchpad-workspace-v3",
      threadId: input.threadId,
      objectFormat,
      head: input.startCommit,
      branch: input.branch,
      indexTree,
      indexCommit,
      checkpoints: [],
      bundle: yield* workspaceFileHash(bundlePath),
      index: yield* workspaceFileHash(builder.indexPath),
      files,
      gitBackedPaths: files.flatMap((file) =>
        file.kind === "file" && gitBacked.has(file.path) ? [file.path] : [],
      ),
      ...(input.environmentFiles.length ? { environmentFiles: [...input.environmentFiles] } : {}),
      ...(baseCommit ? { baseCommit } : {}),
    };
    yield* writeWorkspaceManifest(directory, manifest);
    return { directory, manifest };
  }).pipe(Effect.onError(() => fs.remove(directory, { recursive: true }).pipe(Effect.ignore)));
});

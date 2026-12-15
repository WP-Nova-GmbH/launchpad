import * as Effect from "effect/Effect";
import * as Encoding from "effect/Encoding";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { ThreadWorkspaceManifest } from "@t3tools/contracts/threadTransfer";
import { normalizeGitRemoteUrl } from "@t3tools/shared/git";
import { workspaceGit as git, workspaceGitText as gitText } from "./ThreadWorkspaceGit.ts";
import { workspaceFileSystem } from "./ThreadWorkspaceFileSystem.ts";
import { workspaceFailure } from "./ThreadWorkspaceTransferError.ts";

const encodeManifest = Schema.encodeEffect(Schema.fromJsonString(ThreadWorkspaceManifest));
export const checkpointPrefix = (threadId: string) =>
  `refs/t3/checkpoints/${Encoding.encodeBase64Url(threadId)}/turn/`;
export const headRef = "refs/t3/transfer/head";
export const indexRef = "refs/t3/transfer/index";
export type WorkspaceRef = { readonly ref: string; readonly commit: string };

export const findRepositoryRemote = Effect.fnUntraced(function* (
  root: string,
  canonicalKey: string,
) {
  const urls = yield* git(root, ["config", "--get-regexp", "^remote\\..*\\.url$"], {
    allowFailure: true,
  });
  for (const line of urls.code === 0 ? urls.stdout.split("\n") : []) {
    const [, remote, url] = /^remote\.(.+)\.url (.+)$/u.exec(line.trim()) ?? [];
    if (remote && url && normalizeGitRemoteUrl(url) === canonicalKey.toLowerCase()) return remote;
  }
  return undefined;
});

export const resolveWorkspaceArtifactRoot = Effect.fnUntraced(function* (
  root: string,
  artifactRoot: string,
) {
  const fs = yield* workspaceFileSystem;
  const path = yield* Path.Path;
  const inside = (candidate: string) =>
    candidate === root || candidate.startsWith(`${root}${path.sep}`);
  const requestedArtifactRoot = path.resolve(artifactRoot);
  let ancestor = requestedArtifactRoot;
  while (!(yield* fs.exists(ancestor))) ancestor = path.dirname(ancestor);
  const resolvedArtifactRoot = path.resolve(
    yield* fs.realPath(ancestor),
    path.relative(ancestor, requestedArtifactRoot),
  );
  if (inside(resolvedArtifactRoot))
    return yield* workspaceFailure("Workspace artifacts must be stored outside the checkout.");
  yield* fs.makeDirectory(requestedArtifactRoot, { recursive: true, mode: 0o700 });
  const resolved = yield* fs.realPath(requestedArtifactRoot);
  if (inside(resolved))
    return yield* workspaceFailure("Workspace artifacts must be stored outside the checkout.");
  return resolved;
});

export const openWorkspaceBuilder = Effect.fnUntraced(function* (
  root: string,
  directory: string,
  objectFormat: "sha1" | "sha256",
) {
  const fs = yield* workspaceFileSystem;
  const path = yield* Path.Path;
  const temporaryGit = path.join(directory, "git-build");
  yield* git(directory, ["init", "--bare", `--object-format=${objectFormat}`, temporaryGit]);
  const sourceObjects = yield* fs.realPath(
    path.resolve(root, yield* gitText(root, ["rev-parse", "--git-path", "objects"])),
  );
  // The alternate exists only in the temporary builder. The final bundle is self-contained.
  yield* fs.writeFileString(
    path.join(temporaryGit, "objects", "info", "alternates"),
    `${sourceObjects}\n`,
    { mode: 0o600 },
  );
  return {
    temporaryGit,
    indexPath: path.join(directory, "index"),
    indexEnv: {
      GIT_INDEX_FILE: path.join(directory, "index"),
      GIT_OBJECT_DIRECTORY: path.join(temporaryGit, "objects"),
    },
  };
});

export const writeIndexCommit = Effect.fnUntraced(function* (
  temporaryGit: string,
  indexTree: string,
  head: string,
) {
  const result = yield* git(temporaryGit, ["commit-tree", indexTree, "-p", head], {
    stdin: "Portable workspace index\n",
    env: {
      GIT_AUTHOR_NAME: "Launchpad",
      GIT_AUTHOR_EMAIL: "workspace@localhost",
      GIT_AUTHOR_DATE: "2000-01-01T00:00:00Z",
      GIT_COMMITTER_NAME: "Launchpad",
      GIT_COMMITTER_EMAIL: "workspace@localhost",
      GIT_COMMITTER_DATE: "2000-01-01T00:00:00Z",
    },
  });
  return result.stdout.trim();
});

export const writeWorkspaceBundle = Effect.fnUntraced(function* (
  temporaryGit: string,
  directory: string,
  refs: ReadonlyArray<WorkspaceRef>,
  baseCommit: string | undefined,
) {
  const path = yield* Path.Path;
  for (const ref of refs) yield* git(temporaryGit, ["update-ref", ref.ref, ref.commit]);
  const bundlePath = path.join(directory, "repository.bundle");
  yield* git(temporaryGit, [
    "bundle",
    "create",
    bundlePath,
    ...refs.map((ref) => ref.ref),
    ...(baseCommit === undefined ? [] : [`^${baseCommit}`]),
  ]);
  return bundlePath;
});

export const writeWorkspaceManifest = Effect.fnUntraced(function* (
  directory: string,
  manifest: ThreadWorkspaceManifest,
) {
  const fs = yield* workspaceFileSystem;
  const path = yield* Path.Path;
  yield* fs.chmod(path.join(directory, "index"), 0o600);
  yield* fs.chmod(path.join(directory, "repository.bundle"), 0o600);
  yield* fs.writeFileString(
    path.join(directory, "manifest.json"),
    yield* encodeManifest(manifest),
    { mode: 0o600, flag: "wx" },
  );
});

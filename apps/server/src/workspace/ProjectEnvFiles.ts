// @effect-diagnostics nodeBuiltinImport:off - lstat tells a symlinked env file from a regular one.
/**
 * Finds the env files a local checkout keeps out of Git, so a client can import them as the
 * repository's env files. Paths are relative to the checkout root, whichever folder inside the
 * checkout the request names.
 *
 * @module ProjectEnvFiles
 */
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import {
  type ProjectEnvFileCandidate,
  ProjectFindEnvFilesError,
  type ProjectFindEnvFilesInput,
} from "@t3tools/contracts";
import { isEnvFilePath, RELAY_ENV_FILE_TOTAL_MAX_BYTES } from "@t3tools/contracts/relay";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import { GitVcsDriver, WORKSPACE_GIT_HARDENED_CONFIG_ARGS } from "../vcs/GitVcsDriver.ts";
import { WorkspaceFileSystem } from "./WorkspaceFileSystem.ts";

/** Example files describe the variables a checkout needs; they are not its values. */
const TEMPLATE_NAMES = new Set([
  ".env.example",
  ".env.sample",
  ".env.template",
  ".env.dist",
  ".env.defaults",
]);

/**
 * `*` stops at `/`, so this matches `.env*` basenames at any depth. With `--directory`, Git
 * still prints each wholly ignored directory once, with a trailing slash, instead of walking it.
 */
const ENV_FILE_PATHSPEC = ":(glob)**/.env*";

const isCandidatePath = (path: string) => {
  const name = path.slice(path.lastIndexOf("/") + 1);
  return (
    name.startsWith(".env") &&
    !TEMPLATE_NAMES.has(name.toLowerCase()) &&
    !path.split("/").includes("node_modules") &&
    // The wire trims paths, and the relay only takes paths a run can write.
    path.trim() === path &&
    isEnvFilePath(path)
  );
};

/**
 * Lists the checkout's untracked `.env*` files, ignored ones included, outside wholly ignored
 * directories, and reads them in path order until their contents would pass the relay's total
 * env file size.
 */
export const findProjectEnvFiles = Effect.fn("findProjectEnvFiles")(function* (
  input: ProjectFindEnvFilesInput,
) {
  const git = yield* GitVcsDriver;
  const workspaceFileSystem = yield* WorkspaceFileSystem;
  const searchFailed = (cause?: unknown) =>
    new ProjectFindEnvFilesError({
      cwd: input.cwd,
      message: "Launchpad could not search this checkout for env files.",
      ...(cause === undefined ? {} : { cause }),
    });

  const topLevel = yield* git
    .execute({
      operation: "ProjectEnvFiles.checkoutRoot",
      cwd: input.cwd,
      args: ["rev-parse", "--show-toplevel"],
      allowNonZeroExit: true,
    })
    .pipe(Effect.mapError(searchFailed));
  const root = topLevel.stdout.trim();
  if (topLevel.exitCode !== 0 || root === "") {
    return yield* new ProjectFindEnvFilesError({
      cwd: input.cwd,
      message: "This project is not a Git checkout.",
    });
  }

  const list = (operation: string, args: ReadonlyArray<string>) =>
    git
      .execute({
        operation,
        cwd: root,
        args: [...WORKSPACE_GIT_HARDENED_CONFIG_ARGS, ...args, "--", ENV_FILE_PATHSPEC],
      })
      .pipe(Effect.mapError(searchFailed));
  const listings = yield* Effect.all(
    [
      // Untracked files Git does not ignore, in every untracked directory too.
      list("ProjectEnvFiles.listUntracked", ["ls-files", "-z", "--others", "--exclude-standard"]),
      // Ignored files, where env files usually are. Ignored directories stay unwalked.
      list("ProjectEnvFiles.listIgnored", [
        "ls-files",
        "-z",
        "--others",
        "--ignored",
        "--exclude-standard",
        "--directory",
      ]),
    ],
    { concurrency: "unbounded" },
  );
  if (listings.some((listing) => listing.exitCode !== 0 || listing.stdoutTruncated)) {
    return yield* searchFailed();
  }
  const paths = Array.from(
    new Set(listings.flatMap((listing) => listing.stdout.split("\0")).filter(isCandidatePath)),
  ).toSorted();

  const files: Array<ProjectEnvFileCandidate> = [];
  let totalBytes = 0;
  for (const path of paths) {
    // Git lists a symlink like a file. Only regular files are offered.
    const isRegularFile = yield* Effect.promise(() =>
      NodeFSP.lstat(NodePath.join(root, path)).then(
        (stat) => stat.isFile(),
        () => false,
      ),
    );
    if (!isRegularFile) continue;
    // The workspace read keeps the target inside the checkout and refuses binary files.
    const read = yield* Effect.option(
      workspaceFileSystem.readFile({ cwd: root, relativePath: path }),
    );
    if (Option.isNone(read)) continue;
    const bytes = Buffer.byteLength(read.value.contents, "utf8");
    if (totalBytes + bytes > RELAY_ENV_FILE_TOTAL_MAX_BYTES) return { files, truncated: true };
    totalBytes += bytes;
    files.push({ path, contents: read.value.contents });
  }
  return { files, truncated: false };
});

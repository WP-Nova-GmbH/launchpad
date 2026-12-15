import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import { THREAD_VM_MOVE_CHOOSE_FILES_AGAIN, ThreadId } from "@t3tools/contracts";
import { checkpointRefForThreadTurn } from "../checkpointing/Utils.ts";
import { ProcessRunner, layer as ProcessRunnerLayer } from "../processRunner.ts";
import { exportRefWorkspace } from "./ThreadRefWorkspaceExport.ts";
import { listPrivateVmEnvironmentFiles } from "./ThreadWorkspaceFiles.ts";
import { importThreadWorkspace } from "./ThreadWorkspaceTransfer.ts";

const repository = "github.com/acme/app";

const makeTools = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const runner = yield* ProcessRunner;
  const root = yield* fs.realPath(
    yield* fs.makeTempDirectoryScoped({ prefix: "thread-ref-workspace-" }),
  );
  const git = Effect.fnUntraced(function* (args: ReadonlyArray<string>, cwd: string) {
    const result = yield* runner.run({
      command: "git",
      args: ["-c", "core.hooksPath=/dev/null", "-c", "commit.gpgsign=false", ...args],
      cwd,
      env: {
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_CONFIG_COUNT: "0",
        GIT_AUTHOR_NAME: "Test",
        GIT_AUTHOR_EMAIL: "test@localhost",
        GIT_COMMITTER_NAME: "Test",
        GIT_COMMITTER_EMAIL: "test@localhost",
      },
    });
    if (result.code !== 0) throw new Error(`fixture git ${args[0]} failed: ${result.stderr}`);
    return result.stdout.trim();
  });
  const write = Effect.fnUntraced(function* (directory: string, file: string, content: string) {
    yield* fs.makeDirectory(path.dirname(path.join(directory, file)), { recursive: true });
    yield* fs.writeFileString(path.join(directory, file), content);
  });
  return { fs, path, root, git, write };
});

const seedRemote = Effect.fnUntraced(function* (
  { fs, path, root, git, write }: Effect.Success<typeof makeTools>,
  upstream: string,
  remote: string,
) {
  const commitOn = Effect.fnUntraced(function* <E>(
    branch: string,
    change: Effect.Effect<void, E, FileSystem.FileSystem>,
  ) {
    yield* git(["checkout", "-q", "-B", branch, "main"], upstream);
    yield* change;
    yield* git(["add", "--all", "--force"], upstream);
    yield* git(["commit", "-q", "-m", branch], upstream);
  });
  yield* git(["init", "-q", "-b", "main", upstream], root);
  yield* write(upstream, "README.md", "main\n");
  yield* write(upstream, ".gitignore", ".env\n.env.*\n");
  yield* git(["add", "--all"], upstream);
  yield* git(["commit", "-q", "-m", "main"], upstream);
  yield* commitOn(
    "feature",
    Effect.gen(function* () {
      yield* write(upstream, "README.md", "feature\n");
      yield* write(upstream, "bin/run.sh", "#!/bin/sh\necho run\n");
      yield* fs.chmod(path.join(upstream, "bin/run.sh"), 0o755);
      yield* write(upstream, "docs/guide.md", "guide\n");
      yield* fs.symlink("docs/guide.md", path.join(upstream, "latest"));
    }),
  );
  yield* commitOn(
    "lfs",
    Effect.gen(function* () {
      yield* write(upstream, ".gitattributes", "*.bin filter=lfs diff=lfs merge=lfs -text\n");
      yield* write(upstream, "asset.bin", "pointer\n");
    }),
  );
  yield* commitOn("tracked-template", write(upstream, ".env.example", "PORT=4000\n"));
  yield* commitOn("tracked-env", write(upstream, ".env", "TRACKED=1\n"));
  yield* commitOn("linked-env", fs.symlink("README.md", path.join(upstream, ".env")));
  yield* git(["checkout", "-q", "-B", "submodule", "main"], upstream);
  const main = yield* git(["rev-parse", "main"], upstream);
  yield* git(["update-index", "--add", "--cacheinfo", `160000,${main},vendor/lib`], upstream);
  yield* git(["commit", "-q", "-m", "submodule"], upstream);
  yield* git(["init", "-q", "--bare", remote], root);
  yield* git(["push", "-q", remote, "refs/heads/*:refs/heads/*"], upstream);
});

const fixture = Effect.gen(function* () {
  const tools = yield* makeTools;
  const { fs, path, root, write } = tools;
  const remote = path.join(root, "remote.git");
  const source = path.join(root, "source");
  const git = (args: ReadonlyArray<string>, cwd = source) => tools.git(args, cwd);
  yield* seedRemote(tools, path.join(root, "upstream"), remote);
  yield* git(["clone", "-q", "-b", "main", remote, source], root);
  yield* git(["remote", "set-url", "origin", `https://${repository}.git`]);
  yield* write(source, "README.md", "local edit\n");
  yield* write(source, "staged.txt", "staged\n");
  yield* git(["add", "staged.txt"]);
  yield* write(source, "scratch.txt", "untracked\n");
  yield* write(source, ".env", "SECRET=local\n");
  yield* write(source, "apps/web/.env.local", "WEB=local\n");
  yield* write(source, "node_modules/pkg/.env", "DEPENDENCY=local\n");
  yield* write(source, ".gitattributes", "*.md filter=lfs diff=lfs merge=lfs -text\n");
  const picker = yield* listPrivateVmEnvironmentFiles(source);
  const tip = (branch: string) => git(["rev-parse", `refs/remotes/origin/${branch}`]);
  const snapshot = Effect.all({
    head: git(["rev-parse", "HEAD"]),
    index: git(["ls-files", "--stage"]),
    status: git(["status", "--porcelain=v2", "--untracked-files=all", "--ignored"]),
    refs: git(["for-each-ref"]),
    objects: git(["count-objects"]),
  });
  const exportFrom = (input: {
    readonly startCommit: string;
    readonly branch: string;
    readonly environmentFiles?: ReadonlyArray<string>;
    readonly environmentFileCheckoutKey?: string;
    readonly baseRepository?: string;
  }) =>
    exportRefWorkspace({
      threadId: "thread-1",
      workspaceRoot: source,
      artifactRoot: path.join(root, "artifacts"),
      environmentFileCheckoutKey: picker.checkoutKey,
      environmentFiles: [],
      ...input,
    });
  const importInto = (artifact: Effect.Success<ReturnType<typeof exportRefWorkspace>>) =>
    importThreadWorkspace({
      threadId: "thread-1",
      manifest: artifact.manifest,
      artifactDirectory: artifact.directory,
      destinationRoot: path.join(root, "destinations"),
      fetchBase: (checkout: string, commit: string) =>
        git(["fetch", "-q", "--no-tags", "--no-write-fetch-head", remote, commit], checkout).pipe(
          Effect.asVoid,
        ),
    });
  return { fs, path, root, source, git, picker, tip, snapshot, exportFrom, importInto };
});

const failureOf = <A, R>(effect: Effect.Effect<A, { readonly message: string }, R>) =>
  Effect.flip(effect).pipe(Effect.map((error) => error.message));

const testLayer = ProcessRunnerLayer.pipe(Layer.provideMerge(NodeServices.layer));
it.layer(testLayer)("branch workspace export", (it) => {
  it.effect("moves a pushed branch with the chosen .env files and leaves the checkout alone", () =>
    Effect.gen(function* () {
      const f = yield* fixture;
      expect(f.picker.files).toEqual([".env", "apps/web/.env.local"]);
      const before = yield* f.snapshot;
      const startCommit = yield* f.tip("feature");
      const artifact = yield* f.exportFrom({
        startCommit,
        branch: "feature",
        environmentFiles: [".env", "apps/web/.env.local"],
        baseRepository: repository,
      });
      expect(yield* f.snapshot).toEqual(before);
      expect(artifact.manifest).toMatchObject({
        format: "launchpad-workspace-v4",
        head: startCommit,
        baseCommit: startCommit,
        branch: "feature",
        checkpoints: [],
        environmentFiles: [".env", "apps/web/.env.local"],
        gitBackedPaths: [".gitignore", "README.md", "bin/run.sh", "docs/guide.md"],
      });
      expect(artifact.manifest.files).toEqual(
        expect.arrayContaining([
          { kind: "directory", path: "apps/web" },
          { kind: "symlink", path: "latest", target: "docs/guide.md" },
          expect.objectContaining({ kind: "file", path: "bin/run.sh", executable: true }),
        ]),
      );
      const bundle = f.path.join(artifact.directory, "repository.bundle");
      expect(yield* f.git(["bundle", "list-heads", bundle])).toBe(
        `${artifact.manifest.indexCommit} refs/t3/transfer/index`,
      );

      const imported = yield* f.importInto(artifact);
      const at = (file: string) => f.path.join(imported.workspaceRoot, file);
      expect(yield* f.git(["status", "--porcelain", "--untracked-files=all"], at("."))).toBe("");
      expect(yield* f.git(["branch", "--show-current"], at("."))).toBe("feature");
      expect(yield* f.git(["rev-parse", "HEAD"], at("."))).toBe(startCommit);
      expect(yield* f.fs.readFileString(at("README.md"))).toBe("feature\n");
      expect(yield* f.fs.readFileString(at(".env"))).toBe("SECRET=local\n");
      expect(yield* f.fs.readFileString(at("apps/web/.env.local"))).toBe("WEB=local\n");
      expect(yield* f.fs.readLink(at("latest"))).toBe("docs/guide.md");
      expect(((yield* f.fs.stat(at("bin/run.sh"))).mode & 0o111) !== 0).toBe(true);
    }),
  );

  it.effect("starts a new branch with its own history when the base isn't on GitHub", () =>
    Effect.gen(function* () {
      const f = yield* fixture;
      const startCommit = yield* f.tip("main");
      const artifact = yield* f.exportFrom({ startCommit, branch: "t3code/fresh" });
      expect(artifact.manifest.format).toBe("launchpad-workspace-v3");
      expect(artifact.manifest.baseCommit).toBeUndefined();
      expect(artifact.manifest.environmentFiles).toBeUndefined();

      const imported = yield* f.importInto(artifact);
      const cwd = imported.workspaceRoot;
      expect(yield* f.git(["branch", "--show-current"], cwd)).toBe("t3code/fresh");
      expect(yield* f.git(["status", "--porcelain", "--untracked-files=all"], cwd)).toBe("");
      expect(yield* f.fs.readFileString(f.path.join(cwd, "README.md"))).toBe("main\n");
      expect(yield* f.fs.exists(f.path.join(cwd, ".env"))).toBe(false);
    }),
  );

  it.effect("imports the committed env template in full and thin transfers", () =>
    Effect.gen(function* () {
      const f = yield* fixture;
      const startCommit = yield* f.tip("tracked-template");
      yield* f.fs.writeFileString(f.path.join(f.source, ".env.example"), "LOCAL=1\n");
      const artifact = yield* f.exportFrom({ startCommit, branch: "t3code/fresh" });
      expect(artifact.manifest.gitBackedPaths).not.toContain(".env.example");
      const { workspaceRoot } = yield* f.importInto(artifact);
      expect(yield* f.fs.readFileString(f.path.join(workspaceRoot, ".env.example"))).toBe(
        "PORT=4000\n",
      );
      expect(yield* f.fs.exists(f.path.join(workspaceRoot, ".env"))).toBe(false);
      const thin = yield* f.exportFrom({
        startCommit,
        branch: "tracked-template",
        baseRepository: repository,
        environmentFiles: [".env"],
      });
      expect(thin.manifest.format).toBe("launchpad-workspace-v4");
      const result = yield* f.importInto(thin);
      expect(yield* f.fs.readFileString(f.path.join(result.workspaceRoot, ".env.example"))).toBe(
        "PORT=4000\n",
      );
      expect(yield* f.fs.readFileString(f.path.join(result.workspaceRoot, ".env"))).toBe(
        "SECRET=local\n",
      );
    }),
  );

  it.effect("refuses starts that can't be reproduced on the VM", () =>
    Effect.gen(function* () {
      const f = yield* fixture;
      const main = yield* f.tip("main");
      const cases: ReadonlyArray<readonly [Parameters<typeof f.exportFrom>[0], string]> = [
        [
          { startCommit: "0".repeat(40), branch: "main" },
          "The start commit isn't in this checkout. Fetch the branch and retry.",
        ],
        [{ startCommit: main, branch: "bad..name" }, `"bad..name" isn't a valid branch name.`],
        [{ startCommit: main, branch: "-main" }, `"-main" isn't a valid branch name.`],
        [
          { startCommit: yield* f.tip("submodule"), branch: "submodule" },
          "Submodules can't be transferred to a VM yet.",
        ],
        [
          { startCommit: yield* f.tip("lfs"), branch: "lfs" },
          "Git LFS and custom checkout filters require a supported transfer adapter.",
        ],
        [
          { startCommit: yield* f.tip("tracked-env"), branch: "x", environmentFiles: [".env"] },
          `".env" is tracked on the start branch, so it can't be copied as an ignored .env file. ${THREAD_VM_MOVE_CHOOSE_FILES_AGAIN}`,
        ],
        [
          { startCommit: yield* f.tip("linked-env"), branch: "x", environmentFiles: [".env"] },
          `".env" is tracked on the start branch, so it can't be copied as an ignored .env file. ${THREAD_VM_MOVE_CHOOSE_FILES_AGAIN}`,
        ],
        [
          { startCommit: main, branch: "x", environmentFiles: [".env.missing"] },
          `Selected .env file ".env.missing" was deleted or changed since you chose it. Restore it and retry, or cancel the move.`,
        ],
        [
          {
            startCommit: main,
            branch: "x",
            environmentFiles: [".env"],
            environmentFileCheckoutKey: "0".repeat(64),
          },
          `This checkout changed after you chose .env files. Tracked .env files move with the checkout. ${THREAD_VM_MOVE_CHOOSE_FILES_AGAIN}`,
        ],
        [
          { startCommit: main, branch: "x", environmentFiles: ["node_modules/pkg/.env"] },
          "The .env file selection is invalid.",
        ],
      ];
      for (const [input, message] of cases)
        expect(yield* failureOf(f.exportFrom(input))).toBe(message);
      expect(yield* f.fs.readDirectory(f.path.join(f.root, "artifacts"))).toEqual([]);

      yield* f.git(["update-ref", checkpointRefForThreadTurn(ThreadId.make("thread-1"), 1), main]);
      expect(yield* failureOf(f.exportFrom({ startCommit: main, branch: "main" }))).toBe(
        "Only a new thread can start from a branch.",
      );
    }),
  );
});

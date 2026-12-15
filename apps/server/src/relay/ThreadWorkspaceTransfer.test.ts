import * as NodeCrypto from "node:crypto";
import * as NodeSqlite from "node:sqlite";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Deferred from "effect/Deferred";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Layer from "effect/Layer";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as ChildProcessSpawner from "effect/unstable/process/ChildProcessSpawner";
import { ThreadId } from "@t3tools/contracts";
import { checkpointRefForThreadTurn } from "../checkpointing/Utils.ts";
import { ProcessRunner, layer as ProcessRunnerLayer } from "../processRunner.ts";
import {
  exportThreadWorkspace,
  importThreadWorkspace,
  verifyLegacyVmReturn,
  type FetchWorkspaceBase,
} from "./ThreadWorkspaceTransfer.ts";
import {
  listPrivateVmEnvironmentFiles,
  scanWorkspaceFiles,
  validateWorkspaceFiles,
  workspaceFileHash,
  type WorkspaceFile,
} from "./ThreadWorkspaceFiles.ts";

const fixture = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const runner = yield* ProcessRunner;
  const root = yield* fs.realPath(
    yield* fs.makeTempDirectoryScoped({ prefix: "thread-workspace-transfer-" }),
  );
  const source = path.join(root, "source");
  yield* fs.makeDirectory(source);
  const git = Effect.fnUntraced(function* (args: ReadonlyArray<string>, cwd = source) {
    const result = yield* runner.run({
      command: "git",
      args: ["-c", "core.hooksPath=/dev/null", ...args],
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
    if (result.code !== 0) throw new Error(`fixture git failed: ${result.stderr}`);
    return result.stdout.trim();
  });
  yield* git(["init", "-b", "work"]);
  yield* fs.writeFileString(path.join(source, "README.md"), "committed\n");
  yield* fs.writeFileString(
    path.join(source, ".gitignore"),
    "ignored/\nnode_modules/\n.t3/\n*.sqlite*\n",
  );
  yield* git(["add", "."]);
  yield* git(["commit", "-m", "base"]);
  const head = yield* git(["rev-parse", "HEAD"]);
  const ownRef = checkpointRefForThreadTurn(ThreadId.make("thread-1"), 1);
  const otherRef = checkpointRefForThreadTurn(ThreadId.make("thread-other"), 1);
  yield* git(["update-ref", ownRef, head]);
  yield* git(["checkout", "-b", "unrelated"]);
  yield* fs.writeFileString(path.join(source, "unrelated-secret.txt"), "must not be in artifact\n");
  yield* git(["add", "."]);
  yield* git(["commit", "-m", "other thread"]);
  const unrelatedCommit = yield* git(["rev-parse", "HEAD"]);
  yield* git(["update-ref", otherRef, unrelatedCommit]);
  yield* git(["checkout", "work"]);
  yield* fs.writeFileString(path.join(source, "README.md"), "staged\n");
  yield* git(["add", "README.md"]);
  yield* fs.writeFileString(path.join(source, "README.md"), "unstaged\n");
  yield* fs.makeDirectory(path.join(source, "ignored"));
  yield* fs.writeFileString(path.join(source, "ignored", "local.txt"), "keep ignored data\n");
  for (const directory of ["node_modules", ".t3"]) {
    yield* fs.makeDirectory(path.join(source, directory));
    yield* fs.writeFileString(path.join(source, directory, "private.txt"), "must not be copied");
  }
  yield* fs.writeFileString(
    path.join(source, ".git", "credentials"),
    "never copy git configuration",
  );
  const input = {
    threadId: "thread-1",
    workspaceRoot: source,
    artifactRoot: path.join(root, "artifacts"),
  };
  const request = (artifact: Effect.Success<ReturnType<typeof exportThreadWorkspace>>) => ({
    threadId: input.threadId,
    manifest: artifact.manifest,
    artifactDirectory: artifact.directory,
    destinationRoot: path.join(root, "destinations"),
  });
  return {
    root,
    source,
    fs,
    path,
    runner,
    git,
    head,
    ownRef,
    otherRef,
    unrelatedCommit,
    input,
    request,
  };
});
const withRemoteBase = Effect.fnUntraced(function* (
  f: Effect.Success<typeof fixture>,
  artifact: Effect.Success<ReturnType<typeof exportThreadWorkspace>>,
) {
  const remote = f.path.join(f.root, "remote.git");
  const builder = f.path.join(f.root, "thin-builder.git");
  for (const repository of [remote, builder]) yield* f.git(["init", "--bare", repository], f.root);
  yield* f.git(["push", remote, `${f.head}:refs/heads/main`]);
  const bundle = f.path.join(artifact.directory, "repository.bundle");
  const refs = (yield* f.git(["bundle", "list-heads", bundle], builder))
    .split("\n")
    .map((line) => line.split(" ")[1]!);
  yield* f.git(["fetch", "--no-tags", bundle, ...refs.map((ref) => `+${ref}:${ref}`)], builder);
  yield* f.fs.remove(bundle);
  yield* f.git(["bundle", "create", bundle, ...refs, `^${f.head}`], builder);
  const thin = {
    ...artifact,
    manifest: {
      ...artifact.manifest,
      format: "launchpad-workspace-v4" as const,
      baseCommit: f.head,
      bundle: yield* workspaceFileHash(bundle),
    },
  };
  const fetchBase = (checkout: string, commit: string) =>
    f
      .git(["fetch", "--no-tags", "--no-write-fetch-head", remote, commit], checkout)
      .pipe(Effect.asVoid);
  return { thin, fetchBase, heads: yield* f.git(["bundle", "list-heads", bundle], builder) };
});
const testLayer = ProcessRunnerLayer.pipe(Layer.provideMerge(NodeServices.layer));
it.layer(testLayer)("portable workspace", (it) => {
  it.effect("rebuilds exact files from the saved Git index and transfers the remaining bytes", () =>
    Effect.gen(function* () {
      const f = yield* fixture;
      const at = (name: string) => f.path.join(f.source, name);
      const binary = new Uint8Array(140_000).map((_, index) => index % 251);
      yield* f.fs.writeFile(at("binary.dat"), binary);
      yield* f.fs.writeFileString(at("staged.txt"), "already in the saved index\n");
      yield* f.fs.writeFileString(at("deleted.txt"), "removed before the move\n");
      yield* f.fs.writeFileString(at(".gitattributes"), "text.txt text eol=lf\n");
      yield* f.fs.writeFileString(at("text.txt"), "first\nsecond\n");
      yield* f.fs.writeFileString(at("mode.txt"), "mode change only\n");
      yield* f.git([
        "add",
        "--",
        "binary.dat",
        "staged.txt",
        "deleted.txt",
        "text.txt",
        ".gitattributes",
        "mode.txt",
      ]);
      yield* f.fs.remove(at("deleted.txt"));
      yield* f.fs.writeFileString(at("text.txt"), "first\r\nsecond\r\n");
      yield* f.fs.chmod(at("mode.txt"), 0o700);
      yield* f.fs.writeFileString(at("new.txt"), "already in the saved index\n");
      yield* f.fs.writeFileString(at("intent.txt"), "content awaiting staging\n");
      yield* f.git(["add", "-N", "--", "intent.txt"]);
      yield* f.fs.writeFileString(at("ignored/.env"), "VALUE=copy-explicitly\n");
      const input = {
        ...f.input,
        environmentFiles: ["ignored/.env"],
      };
      const full = yield* exportThreadWorkspace(input);
      const optimized = yield* exportThreadWorkspace({ ...input, gitBackedFiles: true });
      expect(optimized.manifest.format).toBe("launchpad-workspace-v3");
      expect(optimized.manifest.gitBackedPaths).toEqual([
        ".gitattributes",
        ".gitignore",
        "binary.dat",
        "staged.txt",
      ]);
      expect(optimized.manifest.files).toEqual(full.manifest.files);
      const binaryDescriptor = yield* workspaceFileHash(at("binary.dat"));
      const sharedDescriptor = yield* workspaceFileHash(at("new.txt"));
      const objects = f.path.join(optimized.directory, "objects");
      expect(yield* f.fs.exists(f.path.join(objects, binaryDescriptor.sha256))).toBe(false);
      expect(yield* f.fs.exists(f.path.join(objects, sharedDescriptor.sha256))).toBe(true);

      const imported = yield* importThreadWorkspace(f.request(optimized));
      expect(yield* f.fs.readFile(f.path.join(imported.workspaceRoot, "binary.dat"))).toEqual(
        Buffer.from(binary),
      );
      expect((yield* scanWorkspaceFiles(imported.workspaceRoot)).files).toEqual(
        full.manifest.files,
      );
      const workingChanges = ["status", "--short", "--untracked-files=all"];
      expect(yield* f.git(workingChanges, imported.workspaceRoot)).toBe(
        yield* f.git(workingChanges),
      );
    }),
  );

  it.effect(
    "keeps the complete workspace when the optional Git tree listing exceeds its limit",
    () =>
      Effect.gen(function* () {
        const f = yield* fixture;
        let limited = false;
        const exported = yield* exportThreadWorkspace({ ...f.input, gitBackedFiles: true }).pipe(
          Effect.provideService(ProcessRunner, {
            run: (input) =>
              f.runner.run(input).pipe(
                Effect.map((output) => {
                  if (!input.args.includes("ls-tree")) return output;
                  limited = true;
                  return { ...output, stdout: "", stdoutTruncated: true };
                }),
              ),
          }),
        );
        expect(limited).toBe(true);
        expect(exported.manifest.format).toBe("launchpad-workspace-v1");
        const restored = yield* importThreadWorkspace(f.request(exported));
        expect((yield* scanWorkspaceFiles(restored.workspaceRoot)).files).toEqual(
          exported.manifest.files,
        );
      }),
  );

  it.effect("rejects a Git-backed path that is absent from the index or has the wrong bytes", () =>
    Effect.gen(function* () {
      const f = yield* fixture;
      yield* f.fs.writeFileString(f.path.join(f.source, "new.txt"), "local-only");
      const optimized = yield* exportThreadWorkspace({ ...f.input, gitBackedFiles: true });
      const request = f.request(optimized);
      const missing = yield* Effect.flip(
        importThreadWorkspace({
          ...request,
          manifest: {
            ...request.manifest,
            gitBackedPaths: ["new.txt"],
          },
        }),
      );
      expect(missing).toMatchObject({
        message: "Git workspace file does not match the saved index.",
      });
      const wrongBytes = yield* Effect.flip(
        importThreadWorkspace({
          ...request,
          manifest: {
            ...request.manifest,
            files: request.manifest.files.map((file) =>
              file.kind === "file" && file.path === ".gitignore"
                ? { ...file, sha256: "f".repeat(64) }
                : file,
            ),
          },
        }),
      );
      expect(wrongBytes).toMatchObject({
        message: "Git workspace object failed its integrity check.",
      });
    }),
  );

  it.effect(
    "closes a stuck Git restore before reporting the timeout and cleaning its staging checkout",
    () =>
      Effect.gen(function* () {
        const f = yield* fixture;
        const artifact = yield* exportThreadWorkspace({ ...f.input, gitBackedFiles: true });
        const request = f.request(artifact);
        const spawned = yield* Deferred.make<boolean>();
        const closing = yield* Deferred.make<void>();
        const allowClose = yield* Deferred.make<void>();
        const finished = yield* Deferred.make<void>();
        const spawner = ChildProcessSpawner.make((command) =>
          Effect.acquireRelease(
            Deferred.succeed(
              spawned,
              command._tag === "StandardCommand" && command.options.forceKillAfter === "2 seconds",
            ),
            () =>
              Deferred.succeed(closing, undefined).pipe(Effect.andThen(Deferred.await(allowClose))),
          ).pipe(
            Effect.as(
              ChildProcessSpawner.makeHandle({
                pid: ChildProcessSpawner.ProcessId(1),
                exitCode: Effect.never,
                isRunning: Effect.succeed(true),
                kill: () => Effect.void,
                unref: Effect.succeed(Effect.void),
                stdin: Sink.drain,
                stdout: Stream.never,
                stderr: Stream.empty,
                all: Stream.never,
                getInputFd: () => Sink.drain,
                getOutputFd: () => Stream.empty,
              }),
            ),
          ),
        );
        const importFiber = yield* importThreadWorkspace(request).pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
          Effect.flip,
          Effect.ensuring(Deferred.succeed(finished, undefined)),
          Effect.forkChild,
        );
        yield* Effect.gen(function* () {
          expect(yield* Deferred.await(spawned)).toBe(true);
          yield* TestClock.adjust("4 minutes");
          expect(yield* Deferred.isDone(closing)).toBe(false);
          yield* TestClock.adjust("1 minute");
          yield* Deferred.await(closing);
          expect(yield* Deferred.isDone(finished)).toBe(false);
        }).pipe(Effect.ensuring(Deferred.succeed(allowClose, undefined)));
        expect(yield* Fiber.join(importFiber)).toMatchObject({
          message: "Git timed out restoring the saved workspace files.",
        });
        expect(yield* f.fs.readDirectory(request.destinationRoot)).toEqual([]);
      }),
  );

  it.effect("accepts bounded internal symlink chains with dangling targets", () =>
    Effect.gen(function* () {
      const files: WorkspaceFile[] = Array.from({ length: 40 }, (_, index) => ({
        kind: "symlink",
        path: `link-${index}`,
        target: index === 39 ? "missing/file" : `link-${index + 1}`,
      }));
      yield* validateWorkspaceFiles(files);
    }),
  );
  const rejectedLinks: ReadonlyArray<{
    name: string;
    files: ReadonlyArray<WorkspaceFile>;
    message: string;
  }> = [
    {
      name: "self cycle",
      files: [{ kind: "symlink", path: "loop", target: "loop" }],
      message: "cycle",
    },
    {
      name: "two-link cycle",
      files: [
        { kind: "symlink", path: "first", target: "second" },
        { kind: "symlink", path: "second", target: "first" },
      ],
      message: "cycle",
    },
    {
      name: "excessive link depth",
      files: Array.from({ length: 41 }, (_, index) => ({
        kind: "symlink",
        path: `link-${index}`,
        target: index === 40 ? "missing/file" : `link-${index + 1}`,
      })),
      message: "depth",
    },
    ...["parent", "PARENT"].map((target) => ({
      name: `escape after expanding ${target} before dot-dot`,
      files: [
        { kind: "directory" as const, path: "nested" },
        { kind: "symlink" as const, path: "nested/parent", target: ".." },
        { kind: "symlink" as const, path: "escape", target: `nested/${target}/../outside` },
      ],
      message: "outside",
    })),
    {
      name: "escape through a Unicode alias before dot-dot",
      files: [
        { kind: "symlink", path: "é", target: "." },
        { kind: "symlink", path: "escape", target: "e\u0301/../outside" },
      ],
      message: "outside",
    },
    ...["/etc/passwd", ".git/config", ".t3/state.sqlite"].map((target) => ({
      name: `chain reaching ${target}`,
      files: [
        { kind: "symlink" as const, path: "first", target: "second" },
        { kind: "symlink" as const, path: "second", target },
      ],
      message: "outside",
    })),
    {
      name: "materialization through a symlink parent",
      files: [
        { kind: "directory", path: "real" },
        { kind: "symlink", path: "alias", target: "real" },
        { kind: "directory", path: "alias/child" },
      ],
      message: "parent",
    },
  ];
  for (const { name, files, message } of rejectedLinks)
    it.effect(`blocks ${name} in the workspace manifest`, () =>
      Effect.gen(function* () {
        expect((yield* Effect.flip(validateWorkspaceFiles(files))).message).toContain(message);
      }),
    );
  it.effect("preserves internal framework symlink chains through a complete workspace move", () =>
    Effect.gen(function* () {
      const f = yield* fixture;
      const framework = "Framework.framework";
      yield* f.fs.makeDirectory(f.path.join(f.source, framework, "Versions/A/Resources"), {
        recursive: true,
      });
      yield* f.fs.writeFileString(
        f.path.join(f.source, framework, "Versions/A/Binary"),
        "framework executable\n",
      );
      yield* f.fs.writeFileString(
        f.path.join(f.source, framework, "Versions/A/Resources/Info.plist"),
        "framework metadata\n",
      );
      for (const [name, target] of [
        ["Versions/Current", "A"],
        ["Binary", "Versions/Current/Binary"],
        ["Resources", "Versions/Current/Resources"],
      ])
        yield* f.fs.symlink(target!, f.path.join(f.source, framework, name!));
      yield* f.fs.symlink(
        `${framework}/Resources/../Binary`,
        f.path.join(f.source, "framework-alias"),
      );
      yield* f.fs.symlink(
        `${framework}/Resources/missing-file`,
        f.path.join(f.source, "dangling-alias"),
      );
      const artifact = yield* exportThreadWorkspace(f.input);
      yield* f.fs.remove(f.source, { recursive: true });
      const imported = yield* importThreadWorkspace(f.request(artifact));
      expect(
        yield* f.fs.readFileString(f.path.join(imported.workspaceRoot, framework, "Binary")),
      ).toBe("framework executable\n");
      expect(
        yield* f.fs.readFileString(f.path.join(imported.workspaceRoot, "framework-alias")),
      ).toBe("framework executable\n");
      expect(
        yield* f.fs.readFileString(
          f.path.join(imported.workspaceRoot, framework, "Resources/Info.plist"),
        ),
      ).toBe("framework metadata\n");
      expect(
        yield* f.fs.readLink(f.path.join(imported.workspaceRoot, framework, "Versions/Current")),
      ).toBe("A");
      expect(yield* f.fs.readLink(f.path.join(imported.workspaceRoot, "dangling-alias"))).toBe(
        `${framework}/Resources/missing-file`,
      );
    }),
  );
  it.effect(
    "keeps committed, staged, unstaged, ignored and executable files after deleting the source",
    () =>
      Effect.gen(function* () {
        const f = yield* fixture;
        yield* f.fs.writeFileString(f.path.join(f.source, "run.sh"), "#!/bin/sh\necho hi\n", {
          mode: 0o755,
        });
        yield* f.fs.symlink("README.md", f.path.join(f.source, "readme-link"));
        const staged = yield* f.git(["diff", "--cached", "--binary"]);
        const unstaged = yield* f.git(["diff", "--binary"]);
        const artifact = yield* exportThreadWorkspace(f.input);
        yield* f.fs.remove(f.source, { recursive: true });
        const imported = yield* importThreadWorkspace(f.request(artifact));
        expect(yield* f.git(["rev-parse", "HEAD"], imported.workspaceRoot)).toBe(f.head);
        expect(yield* f.git(["branch", "--show-current"], imported.workspaceRoot)).toBe("work");
        expect(yield* f.git(["diff", "--cached", "--binary"], imported.workspaceRoot)).toBe(staged);
        expect(yield* f.git(["diff", "--binary"], imported.workspaceRoot)).toBe(unstaged);
        expect(
          yield* f.fs.readFileString(f.path.join(imported.workspaceRoot, "ignored/local.txt")),
        ).toBe("keep ignored data\n");
        expect(yield* f.fs.readLink(f.path.join(imported.workspaceRoot, "readme-link"))).toBe(
          "README.md",
        );
        expect(
          (yield* f.fs.stat(f.path.join(imported.workspaceRoot, "run.sh"))).mode & 0o111,
        ).not.toBe(0);
        for (const excluded of [
          "node_modules",
          ".t3",
          ".git/credentials",
          "unrelated-secret.txt",
        ]) {
          expect(yield* f.fs.exists(f.path.join(imported.workspaceRoot, excluded))).toBe(false);
        }
        expect(yield* f.git(["rev-parse", f.ownRef], imported.workspaceRoot)).toBe(f.head);
        const missing = yield* f.runner.run({
          command: "git",
          args: ["cat-file", "-e", f.unrelatedCommit],
          cwd: imported.workspaceRoot,
        });
        expect(missing.code).not.toBe(0);
        expect(
          yield* f.git(["for-each-ref", "--format=%(refname)"], imported.workspaceRoot),
        ).not.toContain(f.otherRef);
      }),
  );
  it.effect(
    "preserves tracked node_modules fixtures and their edits without copying dependencies",
    () =>
      Effect.gen(function* () {
        const f = yield* fixture;
        const directory = ".repos/tool/test/fixtures/node_modules/@fixtures/package";
        const file = `${directory}/index.js`;
        const removed = `${directory}/package.json`;
        const added = `${directory}/new.js`;
        yield* f.fs.makeDirectory(f.path.join(f.source, directory), { recursive: true });
        yield* f.fs.writeFileString(f.path.join(f.source, file), "committed fixture\n");
        yield* f.fs.writeFileString(f.path.join(f.source, removed), "{}\n");
        yield* f.git(["add", "--force", "--", file, removed]);
        yield* f.git(["commit", "--only", "-m", "fixture", "--", file, removed]);
        yield* f.fs.writeFileString(f.path.join(f.source, file), "staged fixture\n");
        yield* f.fs.writeFileString(f.path.join(f.source, added), "new fixture\n");
        yield* f.git(["add", "--force", "--", file, added]);
        yield* f.fs.writeFileString(f.path.join(f.source, file), "unstaged fixture\n");
        yield* f.fs.remove(f.path.join(f.source, removed));
        yield* f.fs.writeFileString(
          f.path.join(f.source, directory, "generated.txt"),
          "dependency data",
        );
        const dependency = ".repos/tool/test/fixtures/node_modules/installed-package";
        yield* f.fs.makeDirectory(f.path.join(f.source, dependency));
        yield* f.fs.writeFileString(
          f.path.join(f.source, dependency, "index.js"),
          "installed package",
        );
        const staged = yield* f.git(["diff", "--cached", "--binary"]);
        const unstaged = yield* f.git(["diff", "--binary"]);
        const artifact = yield* exportThreadWorkspace(f.input);
        yield* f.fs.remove(f.source, { recursive: true });
        const imported = yield* importThreadWorkspace(f.request(artifact));
        expect(yield* f.fs.readFileString(f.path.join(imported.workspaceRoot, file))).toBe(
          "unstaged fixture\n",
        );
        expect(yield* f.fs.readFileString(f.path.join(imported.workspaceRoot, added))).toBe(
          "new fixture\n",
        );
        for (const excluded of [
          removed,
          `${directory}/generated.txt`,
          dependency,
          "node_modules",
          ".t3",
        ])
          expect(yield* f.fs.exists(f.path.join(imported.workspaceRoot, excluded))).toBe(false);
        expect(yield* f.git(["diff", "--cached", "--binary"], imported.workspaceRoot)).toBe(staged);
        expect(yield* f.git(["diff", "--binary"], imported.workspaceRoot)).toBe(unstaged);
        expect((yield* scanWorkspaceFiles(imported.workspaceRoot)).files).toEqual(
          artifact.manifest.files,
        );
      }),
  );
  it.effect(
    "exports Git files plus only the ignored environment files selected for a private VM",
    () =>
      Effect.gen(function* () {
        const f = yield* fixture;
        const env = "ignored/.env.local";
        const otherEnv = ".env.test";
        yield* f.fs.writeFileString(f.path.join(f.source, ".git/info/exclude"), `${otherEnv}\n`);
        yield* f.fs.writeFileString(f.path.join(f.source, env), "SELECTED=1\n");
        yield* f.fs.writeFileString(f.path.join(f.source, otherEnv), "LOCAL=1\n");
        yield* f.fs.symlink("README.md", f.path.join(f.source, "ignored/.env.link"));
        yield* f.fs.writeFileString(f.path.join(f.source, ".env.example"), "TEMPLATE=1\n");
        yield* f.fs.writeFileString(f.path.join(f.source, "ignored/tracked fixture"), "old\n");
        yield* f.git(["add", "--force", "--", "ignored/tracked fixture"]);
        yield* f.fs.writeFileString(f.path.join(f.source, "ignored/tracked fixture"), "edited\n");
        yield* f.fs.remove(f.path.join(f.source, "README.md"));

        const preview = yield* listPrivateVmEnvironmentFiles(f.source);
        expect(preview.files).toEqual([otherEnv, env]);
        const artifact = yield* exportThreadWorkspace({
          ...f.input,
          environmentFiles: [env],
          environmentFileCheckoutKey: preview.checkoutKey,
        });
        const imported = yield* importThreadWorkspace(f.request(artifact));
        const files = artifact.manifest.files.filter((file) => file.kind === "file");
        expect(files.map((file) => file.path)).toEqual([
          ".env.example",
          ".gitignore",
          env,
          "ignored/tracked fixture",
        ]);
        expect(yield* f.fs.readFileString(f.path.join(imported.workspaceRoot, env))).toBe(
          "SELECTED=1\n",
        );
        expect(yield* f.git(["show", ":ignored/tracked fixture"], imported.workspaceRoot)).toBe(
          "old",
        );
        expect(
          yield* f.fs.readFileString(
            f.path.join(imported.workspaceRoot, "ignored/tracked fixture"),
          ),
        ).toBe("edited\n");
        expect(yield* f.fs.exists(f.path.join(imported.workspaceRoot, "README.md"))).toBe(false);
        expect(yield* f.fs.readFileString(f.path.join(f.source, otherEnv))).toBe("LOCAL=1\n");
      }),
  );
  it.effect("asks for a fresh selection when an unchecked environment file is staged", () =>
    Effect.gen(function* () {
      const f = yield* fixture;
      const env = "ignored/.env.local";
      yield* f.fs.writeFileString(f.path.join(f.source, env), "LOCAL=1\n");
      const preview = yield* listPrivateVmEnvironmentFiles(f.source);
      expect(preview.files).toContain(env);

      yield* f.git(["add", "--force", "--", env]);
      const input = { ...f.input, environmentFiles: [] };
      expect(
        yield* Effect.flip(
          exportThreadWorkspace({ ...input, environmentFileCheckoutKey: preview.checkoutKey }),
        ),
      ).toMatchObject({
        requiresRetry: true,
        message: expect.stringContaining("checkout changed"),
      });

      const fresh = yield* listPrivateVmEnvironmentFiles(f.source);
      expect(fresh.files).not.toContain(env);
      const exported = yield* exportThreadWorkspace({
        ...input,
        environmentFileCheckoutKey: fresh.checkoutKey,
      });
      expect(exported.manifest.files.map(({ path }) => path)).toContain(env);
    }),
  );
  it.effect(
    "honors the user's configured global Git excludes during VM selection and capture",
    () =>
      Effect.gen(function* () {
        const f = yield* fixture;
        const config = f.path.join(f.root, "global git config");
        const ignore = f.path.join(f.root, "global git ignores");
        const local = ".env.global";
        yield* f.fs.writeFileString(ignore, `${local}\n`);
        yield* f.git(["config", "--file", config, "core.excludesFile", ignore]);
        yield* f.fs.writeFileString(f.path.join(f.source, local), "LOCAL=1\n");

        yield* Effect.gen(function* () {
          const preview = yield* listPrivateVmEnvironmentFiles(f.source);
          expect(preview.files).toEqual([local]);
          const omitted = yield* exportThreadWorkspace({ ...f.input, environmentFiles: [] });
          expect(omitted.manifest.files.map((file) => file.path)).not.toContain(local);
          const selected = yield* exportThreadWorkspace({ ...f.input, environmentFiles: [local] });
          expect(selected.manifest.files.map((file) => file.path)).toContain(local);
          const returning = yield* exportThreadWorkspace({ ...f.input, returningFromVm: true });
          expect(returning.manifest.environmentFiles).toEqual([local]);
          const ordinary = yield* exportThreadWorkspace(f.input);
          expect(ordinary.manifest.environmentFiles).toBeUndefined();
        }).pipe(
          Effect.provideService(ProcessRunner, {
            run: (input) =>
              f.runner.run(
                input.args.includes("config") && input.args.includes("core.excludesFile")
                  ? { ...input, env: { ...input.env, GIT_CONFIG_GLOBAL: config } }
                  : input,
              ),
          }),
        );
      }),
  );
  it.effect("blocks unselected native history files and invalid environment selections", () =>
    Effect.gen(function* () {
      const f = yield* fixture;
      const env = "ignored/.env";
      const full = f.path.join(f.source, env);
      yield* f.fs.writeFileString(full, "LOCAL=1\n");
      const omitted = yield* Effect.flip(
        exportThreadWorkspace({
          ...f.input,
          environmentFiles: [],
          requiredFiles: [full],
        }),
      );
      expect(omitted._tag).toBe("ThreadWorkspaceOmittedFileError");
      if (omitted._tag === "ThreadWorkspaceOmittedFileError") {
        expect(omitted.message).toContain(env);
        expect(omitted.message).not.toContain(f.source);
      }
      yield* exportThreadWorkspace({ ...f.input, environmentFiles: [env], requiredFiles: [full] });

      yield* f.fs.remove(full);
      yield* f.fs.symlink("../README.md", full);
      expect((yield* listPrivateVmEnvironmentFiles(f.source)).files).toEqual([]);
      const stale = yield* Effect.flip(
        exportThreadWorkspace({ ...f.input, environmentFiles: [env] }),
      );
      expect(stale).toMatchObject({ _tag: "ThreadWorkspaceTransferError", requiresRetry: true });
    }),
  );
  it.effect("does not send an unchecked environment file from a hidden Git checkpoint", () =>
    Effect.gen(function* () {
      const f = yield* fixture;
      const env = ".env.later-ignored";
      const local = f.path.join(f.source, env);
      yield* f.fs.writeFileString(local, "OLD_VALUE=initial\n");
      yield* f.git(["add", "--", env]);
      const tree = yield* f.git(["write-tree"]);
      const checkpoint = yield* f.git(["commit-tree", tree, "-m", "Agent checkpoint"]);
      yield* f.git(["update-ref", f.ownRef, checkpoint]);
      yield* f.git(["reset", "--", env]);
      const excludes = f.path.join(f.source, ".git", "info", "exclude");
      yield* f.fs.writeFileString(excludes, `${env}\n`);

      const input = { ...f.input, environmentFiles: [] };
      expect(yield* Effect.flip(exportThreadWorkspace(input))).toMatchObject({
        _tag: "ThreadWorkspaceOmittedFileError",
        message: expect.stringContaining(env),
      });
      const preview = yield* listPrivateVmEnvironmentFiles(f.source);
      const changedIgnore = yield* Effect.flip(
        exportThreadWorkspace({ ...input, environmentFileCheckoutKey: preview.checkoutKey }).pipe(
          Effect.provideService(ProcessRunner, {
            run: (command) =>
              command.args.includes("ls-tree")
                ? f.fs
                    .writeFileString(excludes, "")
                    .pipe(Effect.orDie, Effect.andThen(f.runner.run(command)))
                : f.runner.run(command),
          }),
        ),
      );
      expect(changedIgnore).toMatchObject({
        _tag: "ThreadWorkspaceOmittedFileError",
        message: expect.stringContaining(env),
      });
      yield* f.fs.writeFileString(excludes, `${env}\n`);
      yield* f.fs.writeFileString(local, "NEW_VALUE=rotated\n");
      expect(
        yield* Effect.flip(exportThreadWorkspace({ ...input, environmentFiles: [env] })),
      ).toMatchObject({
        _tag: "ThreadWorkspaceOmittedFileError",
        message: expect.stringContaining("different version"),
      });
      yield* f.fs.writeFileString(local, "OLD_VALUE=initial\n");
      yield* exportThreadWorkspace({ ...input, environmentFiles: [env] });
      yield* f.fs.remove(local);
      expect(yield* Effect.flip(exportThreadWorkspace(input))).toMatchObject({
        _tag: "ThreadWorkspaceOmittedFileError",
        message: expect.stringContaining(env),
      });
      expect(yield* f.git(["rev-parse", f.ownRef])).toBe(checkpoint);

      const localOnly = ".t3/.env.backup";
      yield* f.fs.writeFileString(f.path.join(f.source, localOnly), "PRIVATE=fixture\n");
      yield* f.git(["add", "--force", "--", localOnly]);
      const localTree = yield* f.git(["write-tree"]);
      const localCheckpoint = yield* f.git(["commit-tree", localTree, "-m", "Local checkpoint"]);
      yield* f.git(["update-ref", f.ownRef, localCheckpoint]);
      yield* f.git(["reset", "--", localOnly]);
      expect(yield* Effect.flip(exportThreadWorkspace(input))).toMatchObject({
        _tag: "ThreadWorkspaceOmittedFileError",
        message: expect.stringContaining(localOnly),
      });
    }),
  );

  it.effect("keeps a locally excluded env file ignored after moving back to another checkout", () =>
    Effect.gen(function* () {
      const f = yield* fixture;
      const env = ".env.prod.local";
      yield* f.fs.writeFileString(f.path.join(f.source, ".git/info/exclude"), env + "\n");
      yield* f.fs.writeFileString(f.path.join(f.source, env), "LOCAL=1\n");
      const outbound = yield* exportThreadWorkspace({ ...f.input, environmentFiles: [env] });
      const vm = yield* importThreadWorkspace(f.request(outbound));
      expect(yield* f.git(["check-ignore", "--", env], vm.workspaceRoot)).toBe(env);
      yield* f.fs.makeDirectory(f.path.join(vm.workspaceRoot, "ignored"));
      yield* f.fs.writeFileString(f.path.join(vm.workspaceRoot, "ignored/cache"), "keep me");
      yield* f.fs.symlink("cache", f.path.join(vm.workspaceRoot, "ignored/.env.link"));
      yield* f.fs.writeFileString(f.path.join(vm.workspaceRoot, "ignored/.env.example"), "PORT=1");
      yield* f.git(["add", "--force", "ignored/.env.example"], vm.workspaceRoot);
      const incoming = yield* exportThreadWorkspace({
        ...f.input,
        workspaceRoot: vm.workspaceRoot,
        returningFromVm: true,
      });
      expect(incoming.manifest.environmentFiles).toEqual([env]);
      const { workspaceRoot } = yield* importThreadWorkspace(f.request(incoming));
      expect(yield* f.fs.readFileString(f.path.join(workspaceRoot, env))).toBe("LOCAL=1\n");
      expect(yield* f.fs.readFileString(f.path.join(workspaceRoot, "ignored/cache"))).toBe(
        "keep me",
      );
      yield* f.git(["add", "-A"], workspaceRoot);
      expect(yield* f.git(["ls-files", "--", env], workspaceRoot)).toBe("");
    }),
  );

  it.effect("keeps ignored env files private when a VM returns a .venv directory", () =>
    Effect.gen(function* () {
      const f = yield* fixture;
      const path = "tools/.venv/.env.local";
      yield* f.fs.makeDirectory(f.path.join(f.source, "tools/.venv"), { recursive: true });
      yield* f.fs.writeFileString(f.path.join(f.source, path), "TEST=value");
      yield* f.fs.writeFileString(f.path.join(f.source, ".git/info/exclude"), path + "\n");
      expect(yield* f.git(["check-ignore", "--", path])).toBe(path);
      const error = yield* Effect.flip(
        exportThreadWorkspace({ ...f.input, returningFromVm: true }),
      );
      expect(error.message).toContain(path);
      expect(error.message).toContain("retry");
      expect(error.message).not.toContain("TEST=value");
      expect(yield* f.fs.readDirectory(f.input.artifactRoot)).toEqual([]);
      const ordinary = yield* exportThreadWorkspace(f.input);
      expect(ordinary.manifest.files.map((file) => file.path)).toContain(path);
      expect(ordinary.manifest.environmentFiles).toBeUndefined();
      expect(ordinary.manifest.environmentFilesChecked).toBeUndefined();
    }),
  );
  it.effect("protects 256 ignored env files on a VM return and stops at 257", () =>
    Effect.gen(function* () {
      const f = yield* fixture;
      for (let i = 0; i < 256; i++)
        yield* f.fs.writeFileString(f.path.join(f.source, `ignored/.env.${i}`), "LOCAL=1");
      const exported = yield* exportThreadWorkspace({ ...f.input, returningFromVm: true });
      expect(exported.manifest.environmentFiles).toHaveLength(256);
      expect(exported.manifest.environmentFilesChecked).toBe(true);
      yield* f.fs.writeFileString(f.path.join(f.source, "ignored/.env.256"), "LOCAL=1");
      const error = yield* Effect.flip(
        exportThreadWorkspace({ ...f.input, returningFromVm: true }),
      );
      expect(error.message).toContain("too many ignored .env files");
      expect(error.message).toContain("ignored/.env.");
      expect(error.message).toContain("retry");
    }),
  );

  it.effect(
    "checks ambiguous old VM metadata against the sealed index without using local edits",
    () =>
      Effect.gen(function* () {
        const f = yield* fixture;
        const untracked = ".env.development";
        const tracked = ".env.template";
        yield* f.fs.writeFileString(f.path.join(f.source, tracked), "PORT=8000");
        yield* f.git(["add", "--", tracked]);
        yield* f.fs.writeFileString(f.path.join(f.source, "ignored/.env"), "SECRET=hidden");
        yield* f.fs.writeFileString(f.path.join(f.source, untracked), "PORT=8080");
        const exported = yield* exportThreadWorkspace({ ...f.input, returningFromVm: true });
        yield* f.git(["add", "--force", untracked]);
        const { environmentFilesChecked, ...legacy } = exported.manifest;
        expect(environmentFilesChecked).toBe(true);
        expect(legacy.environmentFiles).toEqual(["ignored/.env"]);
        yield* verifyLegacyVmReturn(f.source, exported.directory, exported.manifest);
        const failure = yield* Effect.flip(
          verifyLegacyVmReturn(f.source, exported.directory, legacy),
        );
        expect(failure.message).toContain(untracked);
        expect(failure.message).toContain("new move");
        const { environmentFiles, ...missing } = legacy;
        expect(environmentFiles).toBeDefined();
        const templates = missing.files.filter((file) => file.path !== untracked);
        const unsafe = yield* Effect.flip(
          verifyLegacyVmReturn(f.source, exported.directory, { ...missing, files: templates }),
        );
        expect(unsafe.message).toContain("ignored/.env");
        yield* verifyLegacyVmReturn(f.source, exported.directory, { ...legacy, files: templates });
        yield* f.fs.copyFile(
          f.path.join(f.source, ".git/index"),
          f.path.join(exported.directory, "index"),
        );
        const changed = yield* Effect.flip(
          verifyLegacyVmReturn(f.source, exported.directory, legacy),
        );
        expect(changed.message).toContain("index");
      }),
  );

  it.effect("keeps a copied locally ignored file out of Git without ignoring other files", () =>
    Effect.gen(function* () {
      const f = yield* fixture;
      const env = ".env.prod [8]*";
      const neighboring = ".env.prod 8";
      const excludes = f.path.join(f.source, ".git", "info", "exclude");
      yield* f.fs.writeFileString(excludes, ".env.prod*\n");
      yield* f.fs.writeFileString(f.path.join(f.source, env), "LOCAL=1\n");
      const artifact = yield* exportThreadWorkspace({ ...f.input, environmentFiles: [env] });
      expect(artifact.manifest).toMatchObject({
        format: "launchpad-workspace-v2",
        environmentFiles: [env],
      });
      const imported = yield* importThreadWorkspace(f.request(artifact));
      expect(yield* f.git(["check-ignore", "--", env], imported.workspaceRoot)).toBe(env);
      yield* f.fs.writeFileString(f.path.join(imported.workspaceRoot, neighboring), "other\n");
      yield* f.git(["add", "-A"], imported.workspaceRoot);
      expect(yield* f.git(["ls-files", "--", neighboring], imported.workspaceRoot)).toBe(
        neighboring,
      );
      expect(
        yield* f.git(["--literal-pathspecs", "ls-files", "--", env], imported.workspaceRoot),
      ).toBe("");
      expect(yield* f.fs.readFileString(excludes)).toBe(".env.prod*\n");
    }),
  );
  it.effect(
    "ignores omitted churn but fails with the selected filename when its bytes change",
    () =>
      Effect.gen(function* () {
        const f = yield* fixture;
        yield* f.fs.writeFileString(f.path.join(f.source, ".git/info/exclude"), "local.tmp\n");
        let mutateSelected = false;
        const transfer = exportThreadWorkspace({ ...f.input, environmentFiles: [] }).pipe(
          Effect.provideService(FileSystem.FileSystem, {
            ...f.fs,
            readDirectory: (directory, options) =>
              f.fs
                .readDirectory(directory, options)
                .pipe(
                  Effect.tap(() =>
                    directory === f.source
                      ? f.fs.writeFileString(f.path.join(f.source, "local.tmp"), "ignored churn\n")
                      : Effect.void,
                  ),
                ),
            copyFile: (source, target) =>
              (mutateSelected && source === f.path.join(f.source, "README.md")
                ? f.fs.writeFileString(source, "changed during copy\n")
                : Effect.void
              ).pipe(Effect.andThen(f.fs.copyFile(source, target))),
          }),
        );
        const artifact = yield* transfer;
        expect(artifact.manifest.files.map((file) => file.path)).not.toContain("local.tmp");
        mutateSelected = true;
        const failure = yield* Effect.flip(transfer);
        expect(failure).toMatchObject({
          _tag: "ThreadWorkspaceTransferError",
          message: expect.stringContaining("README.md"),
          requiresRetry: true,
        });
      }),
  );
  it.effect("leaves untracked Python virtual environments on the source for private VM moves", () =>
    Effect.gen(function* () {
      const f = yield* fixture;
      for (const directory of [".venv", "tools/.venv"]) {
        yield* f.fs.makeDirectory(f.path.join(f.source, directory, "bin"), { recursive: true });
        yield* f.fs.writeFileString(
          f.path.join(f.source, directory, "pyvenv.cfg"),
          "local config\n",
        );
      }
      const link = ".venv/bin/python";
      yield* f.fs.symlink("/usr/bin/python3", f.path.join(f.source, link));
      const tracked = "tools/.venv/fixture.txt";
      yield* f.fs.writeFileString(f.path.join(f.source, tracked), "staged fixture\n");
      yield* f.git(["add", "--", tracked]);
      yield* f.fs.writeFileString(f.path.join(f.source, tracked), "unstaged fixture\n");
      const staged = yield* f.git(["diff", "--cached", "--binary", "--", tracked]);

      const strictError = yield* Effect.flip(exportThreadWorkspace(f.input));
      expect(strictError.message).toContain("outside the transferable repository");
      expect(strictError.message).toContain(link);
      const artifact = yield* exportThreadWorkspace({ ...f.input, skipLocalDirectories: true });
      const imported = yield* importThreadWorkspace(f.request(artifact));

      expect(yield* f.fs.exists(f.path.join(imported.workspaceRoot, ".venv"))).toBe(false);
      expect(yield* f.fs.readDirectory(f.path.join(imported.workspaceRoot, "tools/.venv"))).toEqual(
        ["fixture.txt"],
      );
      expect(yield* f.fs.readFileString(f.path.join(imported.workspaceRoot, tracked))).toBe(
        "unstaged fixture\n",
      );
      expect(
        yield* f.git(["diff", "--cached", "--binary", "--", tracked], imported.workspaceRoot),
      ).toBe(staged);
      expect(yield* f.fs.readLink(f.path.join(f.source, link))).toBe("/usr/bin/python3");
    }),
  );
  it.effect(
    "keeps nested linked worktrees on the source while transferring their ordinary siblings",
    () =>
      Effect.gen(function* () {
        const f = yield* fixture;
        const named = f.path.join(f.source, "ignored", "named worktree");
        const detached = f.path.join(f.source, "ignored", "detached");
        yield* f.git(["worktree", "add", "-b", "named", named, f.head]);
        yield* f.git(["worktree", "add", "--detach", detached, f.head]);
        yield* f.git(["worktree", "lock", detached]);
        yield* f.fs.writeFileString(f.path.join(named, "README.md"), "named worktree edit\n");
        yield* f.git(["add", "README.md"], named);
        yield* f.fs.writeFileString(f.path.join(detached, "scratch.txt"), "detached notes\n");
        yield* f.fs.symlink("ignored/missing.txt", f.path.join(f.source, "dangling"));
        const worktrees = yield* f.git(["worktree", "list", "--porcelain"]);
        const namedStatus = yield* f.git(["status", "--porcelain=v1"], named);
        const staged = yield* f.git(["diff", "--cached", "--binary"]);
        const unstaged = yield* f.git(["diff", "--binary"]);

        const strictError = yield* Effect.flip(exportThreadWorkspace(f.input));
        expect(strictError.message).toContain("Nested repositories and submodules");
        const artifact = yield* exportThreadWorkspace({ ...f.input, skipLocalDirectories: true });
        const imported = yield* importThreadWorkspace(f.request(artifact));

        expect(yield* f.git(["diff", "--cached", "--binary"], imported.workspaceRoot)).toBe(staged);
        expect(yield* f.git(["diff", "--binary"], imported.workspaceRoot)).toBe(unstaged);
        expect(
          yield* f.fs.readFileString(f.path.join(imported.workspaceRoot, "ignored/local.txt")),
        ).toBe("keep ignored data\n");
        expect(yield* f.fs.readLink(f.path.join(imported.workspaceRoot, "dangling"))).toBe(
          "ignored/missing.txt",
        );
        expect(
          yield* f.fs.exists(f.path.join(imported.workspaceRoot, "ignored/named worktree")),
        ).toBe(false);
        expect(yield* f.fs.exists(f.path.join(imported.workspaceRoot, "ignored/detached"))).toBe(
          false,
        );
        expect(yield* f.git(["worktree", "list", "--porcelain"])).toBe(worktrees);
        expect(yield* f.git(["status", "--porcelain=v1"], named)).toBe(namedStatus);
        expect(yield* f.fs.readFileString(f.path.join(named, "README.md"))).toBe(
          "named worktree edit\n",
        );
        expect(yield* f.fs.readFileString(f.path.join(detached, "scratch.txt"))).toBe(
          "detached notes\n",
        );
      }),
  );
  it.effect(
    "excludes a worktree with case aliases in its registered directory and Git marker",
    () =>
      Effect.gen(function* () {
        const f = yield* fixture;
        const parent = f.path.join(f.source, "Nested");
        const alias = f.path.join(f.source, "nested");
        yield* f.fs.makeDirectory(parent);
        // This fresh fixture only contains the capitalized directory.
        const registered = f.path.join((yield* f.fs.exists(alias)) ? alias : parent, "Linked");
        yield* f.git(["worktree", "add", "--detach", registered, f.head]);
        expect(yield* f.git(["worktree", "list", "--porcelain"])).toContain(
          `worktree ${registered}\n`,
        );
        if (yield* f.fs.exists(alias)) {
          const marker = f.path.join(registered, ".git");
          const temporary = `${marker}.rename`;
          yield* f.fs.rename(marker, temporary);
          yield* f.fs.rename(temporary, f.path.join(registered, ".GIT"));
          expect(yield* f.git(["rev-parse", "--is-inside-work-tree"], registered)).toBe("true");
        }
        yield* f.fs.writeFileString(f.path.join(parent, "local.txt"), "keep the sibling\n");

        const artifact = yield* exportThreadWorkspace({ ...f.input, skipLocalDirectories: true });
        const imported = yield* importThreadWorkspace(f.request(artifact));
        expect(yield* f.fs.exists(f.path.join(imported.workspaceRoot, "Nested", "Linked"))).toBe(
          false,
        );
        expect(
          yield* f.fs.readFileString(f.path.join(imported.workspaceRoot, "Nested", "local.txt")),
        ).toBe("keep the sibling\n");
        expect(yield* f.fs.exists(f.path.join(parent, "Linked", ".git"))).toBe(true);
      }),
  );
  it.effect("leaves verified linked worktrees with local-only names on the source", () =>
    Effect.gen(function* () {
      const f = yield* fixture;
      const names = ["with a trailing space ", "with\na newline"];
      for (const name of names) {
        const worktree = f.path.join(f.source, "ignored", name);
        yield* f.git(["worktree", "add", "--detach", worktree, f.head]);
        yield* f.fs.writeFileString(f.path.join(worktree, "local.txt"), "keep this edit locally\n");
      }
      const artifact = yield* exportThreadWorkspace({ ...f.input, skipLocalDirectories: true });
      const imported = yield* importThreadWorkspace(f.request(artifact));
      for (const name of names) {
        expect(yield* f.fs.exists(f.path.join(imported.workspaceRoot, "ignored", name))).toBe(
          false,
        );
        expect(
          yield* f.fs.readFileString(f.path.join(f.source, "ignored", name, "local.txt")),
        ).toBe("keep this edit locally\n");
      }
    }),
  );
  it.effect("scans strictly when Git cannot list NUL-delimited worktrees", () =>
    Effect.gen(function* () {
      const f = yield* fixture;
      const exportWithListError = (stderr: string) =>
        exportThreadWorkspace({ ...f.input, skipLocalDirectories: true }).pipe(
          Effect.provideService(ProcessRunner, {
            run: (input) =>
              input.args.includes("worktree") && input.args.at(-1) === "-z"
                ? Effect.succeed({
                    code: ChildProcessSpawner.ExitCode(129),
                    stdout: "",
                    stderr,
                    timedOut: false,
                    stdoutTruncated: false,
                    stderrTruncated: false,
                    stdoutInvalidUtf8: false,
                    stderrInvalidUtf8: false,
                  })
                : f.runner.run(input),
          }),
        );
      const unsupported =
        "error: unknown switch `z'\nusage: git worktree list [-v | --porcelain]\n";
      const artifact = yield* exportWithListError(unsupported);
      expect(artifact.manifest.files).toContainEqual(
        expect.objectContaining({ path: "README.md", kind: "file" }),
      );
      const unrelated = yield* Effect.flip(exportWithListError("fatal: unreadable worktree"));
      expect(unrelated.message).toContain("Git worktree could not verify");

      yield* f.git(["worktree", "add", "--detach", "ignored/linked", f.head]);
      const nested = yield* Effect.flip(exportWithListError(unsupported));
      expect(nested.message).toContain("Nested repositories and submodules");
    }),
  );
  it.effect(
    "ignores a stale external worktree path with invalid UTF-8 and keeps valid records",
    () =>
      Effect.gen(function* () {
        const f = yield* fixture;
        const external = f.path.join(f.root, "external");
        yield* f.git(["worktree", "add", "--detach", external, f.head]);
        const externalGitDir = yield* f.git(["rev-parse", "--absolute-git-dir"], external);
        yield* f.fs.writeFile(
          f.path.join(externalGitDir, "gitdir"),
          Buffer.concat([
            Buffer.from(`${f.root}/stale-`),
            Buffer.from([0xff]),
            Buffer.from("/.git\n"),
          ]),
        );
        const nested = f.path.join(f.source, "ignored", "linked-\ufffd");
        yield* f.git(["worktree", "add", "--detach", nested, f.head]);

        const artifact = yield* exportThreadWorkspace({ ...f.input, skipLocalDirectories: true });
        expect(artifact.manifest.files.map(({ path }) => path)).toContain("ignored/local.txt");
        expect(yield* f.fs.exists(f.path.join(nested, ".git"))).toBe(true);
        expect(artifact.manifest.files.map(({ path }) => path)).not.toContain(
          "ignored/linked-\ufffd",
        );
      }),
  );
  it.effect("does not accept an invalid backlink that decodes as a real worktree path", () =>
    Effect.gen(function* () {
      const f = yield* fixture;
      const nested = f.path.join(f.source, "ignored", "linked-\ufffd");
      const external = f.path.join(f.root, "external");
      yield* f.git(["worktree", "add", "--detach", nested, f.head]);
      yield* f.git(["worktree", "add", "--detach", external, f.head]);
      const nestedGitDir = yield* f.git(["rev-parse", "--absolute-git-dir"], nested);
      const externalGitDir = yield* f.git(["rev-parse", "--absolute-git-dir"], external);
      // The separate registration supplies a real listing path, but the marker points back
      // to the original admin directory. Its malformed path bytes must fail verification.
      yield* f.fs.writeFileString(f.path.join(externalGitDir, "gitdir"), `${nested}/.git\n`);
      yield* f.fs.writeFile(
        f.path.join(nestedGitDir, "gitdir"),
        Buffer.concat([
          Buffer.from(`${f.source}/ignored/linked-`),
          Buffer.from([0xff]),
          Buffer.from("/.git\n"),
        ]),
      );

      const error = yield* Effect.flip(
        exportThreadWorkspace({ ...f.input, skipLocalDirectories: true }),
      );
      expect(error.message).toContain("Nested repositories and submodules");
    }),
  );
  it.effect("rejects a registered path whose Git pointer belongs to another worktree", () =>
    Effect.gen(function* () {
      const f = yield* fixture;
      const stale = f.path.join(f.source, "ignored", "stale");
      const actual = f.path.join(f.source, "ignored", "actual");
      yield* f.git(["worktree", "add", "--detach", stale, f.head]);
      yield* f.git(["worktree", "add", "--detach", actual, f.head]);
      yield* f.fs.copyFile(f.path.join(actual, ".git"), f.path.join(stale, ".git"));
      // Git still lists both paths and resolves the redirected pointer to the same repository.
      expect(yield* f.git(["worktree", "list", "--porcelain"])).toContain(`worktree ${stale}\n`);

      const error = yield* Effect.flip(
        exportThreadWorkspace({ ...f.input, skipLocalDirectories: true }),
      );
      expect(error.message).toMatch(/worktree|nested repositor/i);
      expect(yield* f.fs.readDirectory(f.input.artifactRoot)).toEqual([]);
    }),
  );
  it.effect("rejects a nested worktree that overlaps a tracked path with different casing", () =>
    Effect.gen(function* () {
      const f = yield* fixture;
      const tracked = "ignored/Tracked/keep.txt";
      const trackedRoot = f.path.join(f.source, "ignored", "Tracked");
      yield* f.fs.makeDirectory(trackedRoot);
      yield* f.fs.writeFileString(f.path.join(f.source, tracked), "tracked source data\n");
      yield* f.git(["add", "--force", "--", tracked]);
      yield* f.fs.rename(trackedRoot, f.path.join(f.root, "retained-tracked"));
      const linked = f.path.join(f.source, "ignored", "tracked");
      yield* f.git(["worktree", "add", "--detach", linked, f.head]);

      const error = yield* Effect.flip(
        exportThreadWorkspace({ ...f.input, skipLocalDirectories: true }),
      );
      expect(error.message).toMatch(/tracked/i);
      expect(yield* f.git(["show", `:${tracked}`])).toBe("tracked source data");
      expect(yield* f.fs.readDirectory(f.input.artifactRoot)).toEqual([]);
    }),
  );
  it.effect("rejects a symlink chain into a nested worktree that would stay local", () =>
    Effect.gen(function* () {
      const f = yield* fixture;
      const linked = f.path.join(f.source, "ignored", "feature");
      yield* f.git(["worktree", "add", "--detach", linked, f.head]);
      yield* f.fs.symlink("worktree-alias/README.md", f.path.join(f.source, "config.local"));
      yield* f.fs.symlink("ignored/feature", f.path.join(f.source, "worktree-alias"));

      const error = yield* Effect.flip(
        exportThreadWorkspace({ ...f.input, skipLocalDirectories: true }),
      );
      expect(error.message).toContain("config.local");
      expect(yield* f.fs.readDirectory(f.input.artifactRoot)).toEqual([]);
    }),
  );
  it.effect("detects linked worktrees inside directories already excluded from transfer", () =>
    Effect.gen(function* () {
      const f = yield* fixture;
      for (const directory of ["node_modules", ".t3"]) {
        yield* f.git(["worktree", "add", "--detach", `${directory}/linked`, f.head]);
      }
      const scan = yield* scanWorkspaceFiles(f.source, true);
      expect([...scan.skippedWorktrees!.keys()]).toEqual([".t3/linked", "node_modules/linked"]);

      yield* f.fs.symlink("node_modules/linked/README.md", f.path.join(f.source, "sdk"));
      const error = yield* Effect.flip(
        exportThreadWorkspace({ ...f.input, skipLocalDirectories: true }),
      );
      expect(error.message).toContain('Workspace symlink "sdk" points into a linked worktree');
    }),
  );
  it.effect(
    "exports a linked worktree without exporting its common repository's unrelated branch",
    () =>
      Effect.gen(function* () {
        const f = yield* fixture;
        const linked = f.path.join(f.root, "linked");
        yield* f.git(["worktree", "add", "-b", "linked", linked, f.head]);
        yield* f.fs.writeFileString(f.path.join(linked, "README.md"), "linked edits\n");
        const artifact = yield* exportThreadWorkspace({
          ...f.input,
          workspaceRoot: linked,
          skipLocalDirectories: true,
        });
        const imported = yield* importThreadWorkspace(f.request(artifact));
        expect(yield* f.fs.readFileString(f.path.join(imported.workspaceRoot, "README.md"))).toBe(
          "linked edits\n",
        );
        expect(yield* f.git(["branch", "--show-current"], imported.workspaceRoot)).toBe("linked");
        expect(yield* f.git(["branch", "--list"], imported.workspaceRoot)).not.toContain(
          "unrelated",
        );
      }),
  );
  it.effect(
    "preserves split-index and intent-to-add state without requiring source index objects",
    () =>
      Effect.gen(function* () {
        const f = yield* fixture;
        yield* f.fs.writeFileString(f.path.join(f.source, "new.txt"), "not staged yet\n");
        yield* f.git(["add", "--intent-to-add", "new.txt"]);
        yield* f.git(["update-index", "--split-index"]);
        const status = yield* f.git(["status", "--porcelain=v1"]);
        const artifact = yield* exportThreadWorkspace(f.input);
        const imported = yield* importThreadWorkspace(f.request(artifact));
        expect(yield* f.git(["status", "--porcelain=v1"], imported.workspaceRoot)).toBe(status);
      }),
  );
  it.effect("supports a detached HEAD", () =>
    Effect.gen(function* () {
      const f = yield* fixture;
      yield* f.git(["checkout", "--detach"]);
      const artifact = yield* exportThreadWorkspace(f.input);
      const imported = yield* importThreadWorkspace(f.request(artifact));
      expect(yield* f.git(["rev-parse", "HEAD"], imported.workspaceRoot)).toBe(f.head);
      expect(yield* f.git(["branch", "--show-current"], imported.workspaceRoot)).toBe("");
    }),
  );
  it.effect("backs up committed SQLite WAL data and excludes an unfinished transaction", () =>
    Effect.gen(function* () {
      const f = yield* fixture;
      const file = f.path.join(f.source, "data.sqlite");
      const db = yield* Effect.acquireRelease(
        Effect.sync(() => new NodeSqlite.DatabaseSync(file)),
        (db) => Effect.sync(() => db.close()),
      );
      db.exec(
        "PRAGMA journal_mode=WAL; CREATE TABLE messages(text TEXT); INSERT INTO messages VALUES ('committed'); BEGIN IMMEDIATE; INSERT INTO messages VALUES ('uncommitted');",
      );
      const artifact = yield* exportThreadWorkspace(f.input);
      db.exec("ROLLBACK");
      const imported = yield* importThreadWorkspace(f.request(artifact));
      const restored = new NodeSqlite.DatabaseSync(
        f.path.join(imported.workspaceRoot, "data.sqlite"),
        {
          readOnly: true,
        },
      );
      try {
        expect(
          restored
            .prepare("SELECT text FROM messages")
            .all()
            .map((row) => row.text),
        ).toEqual(["committed"]);
        expect(restored.prepare("PRAGMA integrity_check").get()?.integrity_check).toBe("ok");
      } finally {
        restored.close();
      }
      expect(
        artifact.manifest.files.some((file) => /data.sqlite-(wal|shm|journal)$/.test(file.path)),
      ).toBe(false);
    }),
  );
  for (const part of ["bundle", "index", "object"] as const) {
    it.effect(`rejects a corrupt ${part} and retains existing destinations`, () =>
      Effect.gen(function* () {
        const f = yield* fixture;
        const artifact = yield* exportThreadWorkspace(f.input);
        const request = f.request(artifact);
        yield* f.fs.makeDirectory(request.destinationRoot);
        yield* f.fs.writeFileString(
          f.path.join(request.destinationRoot, "keep"),
          "existing checkout",
        );
        const file = artifact.manifest.files.find((file) => file.kind === "file")!;
        if (file.kind !== "file") throw new Error("no fixture file");
        const target =
          part === "bundle"
            ? "repository.bundle"
            : part === "index"
              ? "index"
              : `objects/${file.sha256}`;
        yield* f.fs.writeFileString(f.path.join(artifact.directory, target), "corrupt");
        yield* Effect.flip(importThreadWorkspace(request));
        expect(yield* f.fs.readDirectory(request.destinationRoot)).toEqual(["keep"]);
        expect(yield* f.fs.readFileString(f.path.join(f.source, "README.md"))).toBe("unstaged\n");
      }),
    );
  }
  for (const kind of [
    "escape",
    "absolute",
    "case-collision",
    "nested-repository",
    "submodule",
    "lfs",
    "git-lock",
  ] as const) {
    it.effect(`blocks ${kind} before producing a transferable artifact`, () =>
      Effect.gen(function* () {
        const f = yield* fixture;
        if (kind === "escape" || kind === "absolute")
          yield* f.fs.symlink(
            kind === "escape" ? "../outside" : "/etc/passwd",
            f.path.join(f.source, "bad-link"),
          );
        if (kind === "case-collision") {
          yield* f.fs.writeFileString(f.path.join(f.source, "readme.MD"), "collision");
          // Mac's default filesystem already aliases this spelling; exercise the manifest separately below.
          if (
            (yield* f.fs.readDirectory(f.source)).filter(
              (name) => name.toLowerCase() === "readme.md",
            ).length < 2
          )
            return;
        }
        if (kind === "nested-repository") {
          yield* f.fs.makeDirectory(f.path.join(f.source, "nested"));
          yield* f.git(["init", "nested"]);
        }
        if (kind === "submodule")
          yield* f.git(["update-index", "--add", "--cacheinfo", `160000,${f.head},module`]);
        if (kind === "lfs")
          yield* f.fs.writeFileString(
            f.path.join(f.source, ".gitattributes"),
            "README.md filter=lfs\n",
          );
        if (kind === "git-lock")
          yield* f.fs.writeFileString(f.path.join(f.source, ".git/index.lock"), "lock");
        yield* Effect.flip(
          exportThreadWorkspace({
            ...f.input,
            ...(kind === "nested-repository" || kind === "submodule"
              ? { skipLocalDirectories: true }
              : {}),
          }),
        );
        expect(yield* f.fs.readFileString(f.path.join(f.source, ".git/credentials"))).toBe(
          "never copy git configuration",
        );
      }),
    );
  }
  it.effect(
    "rejects traversal, duplicate paths, case collisions and entries under symlink parents on import",
    () =>
      Effect.gen(function* () {
        const f = yield* fixture;
        const artifact = yield* exportThreadWorkspace(f.input);
        for (const extra of [
          { kind: "directory", path: "../outside" },
          { kind: "directory", path: ".git/hooks" },
          { kind: "directory", path: ".t3" },
          { kind: "directory", path: "README.md" },
          { kind: "directory", path: "readme.MD" },
          {
            kind: "file",
            path: "missing/child",
            sha256: "a".repeat(64),
            size: 1,
            executable: false,
          },
        ]) {
          yield* Effect.flip(
            importThreadWorkspace({
              ...f.request(artifact),
              manifest: { ...artifact.manifest, files: [...artifact.manifest.files, extra] },
            }),
          );
        }
        expect(yield* f.fs.exists(f.request(artifact).destinationRoot)).toBe(false);
      }),
  );
  it.effect(
    "rejects a manifest with another thread's checkpoint even when the bundle hash is valid",
    () =>
      Effect.gen(function* () {
        const f = yield* fixture;
        const artifact = yield* exportThreadWorkspace(f.input);
        yield* Effect.flip(
          importThreadWorkspace({
            ...f.request(artifact),
            manifest: { ...artifact.manifest, checkpoints: [{ ref: f.otherRef, commit: f.head }] },
          }),
        );
        expect(yield* f.fs.exists(f.request(artifact).destinationRoot)).toBe(false);
      }),
  );
  it.effect("rejects a different linked worktree registered at the same path during export", () =>
    Effect.gen(function* () {
      const f = yield* fixture;
      const linked = f.path.join(f.source, "ignored", "linked");
      const retained = f.path.join(f.root, "retained");
      yield* f.git(["worktree", "add", "--detach", linked, f.head]);
      yield* f.fs.writeFileString(f.path.join(linked, "scratch.txt"), "old worktree edits\n");
      const intercept: ProcessRunner["Service"] = {
        run: (input) =>
          f.runner.run(input).pipe(
            Effect.tap(() =>
              input.args.includes("bundle") && input.args.includes("create")
                ? Effect.gen(function* () {
                    yield* f.git(["worktree", "move", linked, retained]);
                    yield* f.git(["worktree", "add", "--detach", linked, f.head]);
                  }).pipe(Effect.orDie)
                : Effect.void,
            ),
          ),
      };

      const error = yield* Effect.flip(
        exportThreadWorkspace({ ...f.input, skipLocalDirectories: true }).pipe(
          Effect.provideService(ProcessRunner, intercept),
        ),
      );
      expect(error.message).toMatch(/changed/i);
      expect(yield* f.fs.readDirectory(f.input.artifactRoot)).toEqual([]);
      expect(yield* f.fs.readFileString(f.path.join(retained, "scratch.txt"))).toBe(
        "old worktree edits\n",
      );
    }),
  );
  it.effect("rechecks a worktree marker after scanning the source checkout", () =>
    Effect.gen(function* () {
      const f = yield* fixture;
      const linked = f.path.join(f.source, "node_modules", "linked");
      yield* f.git(["worktree", "add", "--detach", linked, f.head]);
      const marker = f.path.join(linked, ".git");
      const markerText = yield* f.fs.readFileString(marker);
      const intercept: ProcessRunner["Service"] = {
        run: (input) =>
          f.runner
            .run(input)
            .pipe(
              Effect.tap(() =>
                input.args.includes("ls-files")
                  ? f.fs.writeFileString(marker, `${markerText}\n`).pipe(Effect.orDie)
                  : Effect.void,
              ),
            ),
      };
      const error = yield* Effect.flip(
        scanWorkspaceFiles(f.source, true).pipe(Effect.provideService(ProcessRunner, intercept)),
      );
      expect(error.message).toContain("Linked worktree registrations changed");
    }),
  );
  it.effect(
    "detects a workspace writer during Git bundle creation and removes only the unpublished artifact",
    () =>
      Effect.gen(function* () {
        const f = yield* fixture;
        const intercept: ProcessRunner["Service"] = {
          run: (input) =>
            f.runner
              .run(input)
              .pipe(
                Effect.tap(() =>
                  input.args.includes("bundle") && input.args.includes("create")
                    ? f.fs
                        .writeFileString(f.path.join(f.source, "README.md"), "external edit\n")
                        .pipe(Effect.orDie)
                    : Effect.void,
                ),
              ),
        };
        const error = yield* Effect.flip(
          exportThreadWorkspace(f.input).pipe(Effect.provideService(ProcessRunner, intercept)),
        );
        expect(error._tag).toBe("ThreadWorkspaceTransferError");
        expect(yield* f.fs.readDirectory(f.input.artifactRoot)).toEqual([]);
        expect(yield* f.fs.readFileString(f.path.join(f.source, "README.md"))).toBe(
          "external edit\n",
        );
      }),
  );
  it.effect("imports a bundle that leaves out the history its remote already has", () =>
    Effect.gen(function* () {
      const f = yield* fixture;
      yield* f.fs.writeFileString(f.path.join(f.source, "local.txt"), "not pushed\n");
      yield* f.git(["add", "local.txt"]);
      yield* f.git(["commit", "-m", "local", "--", "local.txt"]);
      const { thin, fetchBase, heads } = yield* withRemoteBase(
        f,
        yield* exportThreadWorkspace(f.input),
      );
      expect(heads).not.toContain(f.ownRef);
      const imported = yield* importThreadWorkspace({ ...f.request(thin), fetchBase });
      const at = imported.workspaceRoot;
      expect(yield* f.git(["rev-parse", "HEAD"], at)).toBe(yield* f.git(["rev-parse", "HEAD"]));
      expect(yield* f.git(["rev-parse", f.ownRef], at)).toBe(f.head);
      const workingChanges = ["status", "--short", "--untracked-files=all"];
      expect(yield* f.git(workingChanges, at)).toBe(yield* f.git(workingChanges));
    }),
  );

  it.effect("refuses a bundle whose left-out history is unavailable or unproven", () =>
    Effect.gen(function* () {
      const f = yield* fixture;
      const { thin, fetchBase, heads } = yield* withRemoteBase(
        f,
        yield* exportThreadWorkspace(f.input),
      );
      expect(heads).not.toContain("refs/t3/transfer/head");
      const request = f.request(thin);
      const refuse = <E = never, R = never>(overrides: {
        readonly fetchBase?: FetchWorkspaceBase<E, R>;
        readonly manifest?: unknown;
      }) => Effect.flip(importThreadWorkspace({ ...request, ...overrides }));
      expect(yield* refuse({})).toMatchObject({
        message:
          "This move needs Git history from the repository's remote, which this environment can't fetch.",
      });
      expect(yield* refuse({ fetchBase: () => Effect.void })).toMatchObject({
        message: "Couldn't get the Git history this move builds on from the repository's remote.",
      });
      const forged = {
        ...thin.manifest,
        checkpoints: [{ ref: f.ownRef, commit: f.unrelatedCommit }],
      };
      expect(yield* refuse({ fetchBase, manifest: forged })).toMatchObject({
        message: "Git bundle does not match the selected thread's references.",
      });
      expect(yield* f.fs.readDirectory(request.destinationRoot)).toEqual([]);
      yield* refuse({
        fetchBase,
        manifest: { ...thin.manifest, format: "launchpad-workspace-v1" },
      });
    }),
  );

  it.effect("bundles only the commits its remote lacks and imports them exactly", () =>
    Effect.gen(function* () {
      const f = yield* fixture;
      const remote = f.path.join(f.root, "remote.git");
      yield* f.git(["init", "--bare", remote], f.root);
      yield* f.git(["remote", "add", "origin", remote]);
      yield* f.fs.writeFile(f.path.join(f.source, "history.bin"), NodeCrypto.randomBytes(200_000));
      yield* f.git(["add", "history.bin"]);
      yield* f.git(["commit", "-m", "history", "--", "history.bin"]);
      yield* f.git(["push", "origin", "HEAD:refs/heads/main"]);
      yield* f.git(["fetch", "origin"]);
      yield* f.git(["remote", "set-head", "origin", "main"]);
      yield* f.git(["remote", "set-url", "origin", "git@github.com:Acme/Project.git"]);
      const base = yield* f.git(["rev-parse", "HEAD"]);
      yield* f.fs.writeFileString(f.path.join(f.source, "local.txt"), "not pushed\n");
      yield* f.git(["add", "local.txt"]);
      yield* f.git(["commit", "-m", "local", "--", "local.txt"]);
      const full = yield* exportThreadWorkspace(f.input);
      const thin = yield* exportThreadWorkspace({
        ...f.input,
        baseRepository: "github.com/acme/project",
      });
      expect(thin.manifest).toMatchObject({ format: "launchpad-workspace-v4", baseCommit: base });
      expect(thin.manifest.bundle.size).toBeLessThan(full.manifest.bundle.size / 10);
      const imported = yield* importThreadWorkspace({
        ...f.request(thin),
        fetchBase: (checkout, commit) =>
          f.git(["fetch", "--no-tags", "--no-write-fetch-head", remote, commit], checkout),
      });
      const at = imported.workspaceRoot;
      expect(yield* f.git(["rev-parse", "HEAD"], at)).toBe(yield* f.git(["rev-parse", "HEAD"]));
      expect(yield* f.git(["rev-parse", f.ownRef], at)).toBe(f.head);
      expect((yield* scanWorkspaceFiles(at)).files).toEqual(full.manifest.files);
      const workingChanges = ["status", "--short", "--untracked-files=all"];
      expect(yield* f.git(workingChanges, at)).toBe(yield* f.git(workingChanges));
    }),
  );

  it.effect("bundles the full history unless the repository's default branch is known", () =>
    Effect.gen(function* () {
      const f = yield* fixture;
      const baseRepository = "github.com/acme/project";
      yield* f.git(["remote", "add", "origin", "https://github.com/acme/project.git"]);
      yield* f.git(["remote", "add", "fork", "https://github.com/someone/project.git"]);
      yield* f.git(["update-ref", "refs/remotes/fork/main", f.head]);
      const unknown = yield* exportThreadWorkspace({ ...f.input, baseRepository });
      expect(unknown.manifest.format).toBe("launchpad-workspace-v1");
      expect(unknown.manifest.baseCommit).toBeUndefined();
      expect((yield* importThreadWorkspace(f.request(unknown))).manifest.head).toBe(f.head);
      yield* f.git(["update-ref", "refs/remotes/origin/main", f.head]);
      const other = yield* exportThreadWorkspace({
        ...f.input,
        baseRepository: "github.com/acme/elsewhere",
      });
      expect(other.manifest.baseCommit).toBeUndefined();
      const known = yield* exportThreadWorkspace({ ...f.input, baseRepository });
      expect(known.manifest).toMatchObject({
        format: "launchpad-workspace-v4",
        baseCommit: f.head,
      });
    }),
  );

  it.effect("binds the copied index to the Git tree even if its transport hash was replaced", () =>
    Effect.gen(function* () {
      const f = yield* fixture;
      const artifact = yield* exportThreadWorkspace(f.input);
      yield* f.git(["add", "README.md"]);
      yield* f.fs.copyFile(
        f.path.join(f.source, ".git/index"),
        f.path.join(artifact.directory, "index"),
      );
      const index = yield* workspaceFileHash(f.path.join(artifact.directory, "index"));
      yield* Effect.flip(
        importThreadWorkspace({
          ...f.request(artifact),
          manifest: { ...artifact.manifest, index },
        }),
      );
      expect(yield* f.fs.readDirectory(f.request(artifact).destinationRoot)).toEqual([]);
    }),
  );
  for (const action of ["export", "import"] as const) {
    it.effect(`cleans an interrupted ${action} without removing the original workspace`, () =>
      Effect.gen(function* () {
        const f = yield* fixture;
        const artifact = action === "import" ? yield* exportThreadWorkspace(f.input) : null;
        const entered = yield* Deferred.make<void>();
        const intercept: ProcessRunner["Service"] = {
          run: (input) =>
            input.args.includes(action === "export" ? "commit-tree" : "fetch")
              ? Deferred.succeed(entered, undefined).pipe(Effect.andThen(Effect.never))
              : f.runner.run(input),
        };
        const operation = Effect.gen(function* () {
          if (artifact) yield* importThreadWorkspace(f.request(artifact));
          else yield* exportThreadWorkspace(f.input);
        });
        const fiber = yield* operation.pipe(
          Effect.provideService(ProcessRunner, intercept),
          Effect.forkChild,
        );
        yield* Deferred.await(entered);
        yield* Fiber.interrupt(fiber);
        expect(
          yield* f.fs.readDirectory(
            artifact ? f.request(artifact).destinationRoot : f.input.artifactRoot,
          ),
        ).toEqual([]);
        expect(yield* f.fs.readFileString(f.path.join(f.source, "README.md"))).toBe("unstaged\n");
        if (artifact)
          expect(yield* f.fs.exists(f.path.join(artifact.directory, "manifest.json"))).toBe(true);
      }),
    );
  }
  it.effect("rejects files beneath a symlink parent before any destination write", () =>
    Effect.gen(function* () {
      const f = yield* fixture;
      const artifact = yield* exportThreadWorkspace(f.input);
      const files = [
        ...artifact.manifest.files,
        { kind: "symlink", path: "alias", target: "ignored" },
        { kind: "directory", path: "alias/subdirectory" },
      ];
      yield* Effect.flip(
        importThreadWorkspace({
          ...f.request(artifact),
          manifest: { ...artifact.manifest, files },
        }),
      );
      expect(yield* f.fs.exists(f.request(artifact).destinationRoot)).toBe(false);
    }),
  );
  it.effect("rejects an artifact root symlinked into the checkout", () =>
    Effect.gen(function* () {
      const f = yield* fixture;
      const link = f.path.join(f.root, "artifact-link");
      yield* f.fs.symlink(f.source, link);
      yield* Effect.flip(exportThreadWorkspace({ ...f.input, artifactRoot: link }));
      expect(
        (yield* f.fs.readDirectory(f.source)).some((name) => name.startsWith("workspace-")),
      ).toBe(false);
    }),
  );
});

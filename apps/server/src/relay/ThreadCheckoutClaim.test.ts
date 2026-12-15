import { physicalFs } from "./ThreadWorkspaceFileSystem.ts";
import { vi } from "vite-plus/test";
import { make as makeCheckoutAccess } from "../workspace/CheckoutAccess.ts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import { SqlitePersistenceMemory } from "../persistence/Layers/Sqlite.ts";
import { makeThreadExecutionFence } from "../persistence/ThreadExecutionFence.ts";
import { ProcessRunner, layer as ProcessRunnerLayer } from "../processRunner.ts";
import { makeThreadCheckoutInstaller, verifyCheckoutEnvironment } from "./ThreadCheckoutInstall.ts";
import { makeThreadCheckoutClaims } from "./ThreadCheckoutClaim.ts";
import { exportThreadWorkspace, importThreadWorkspace } from "./ThreadWorkspaceTransfer.ts";
import { makeThreadExecutionRelay } from "./ThreadExecutionRelay.ts";
import {
  captureThreadTransferSetupOutput,
  decodeThreadTransferSetupOutput,
} from "./ThreadTransferSetupOutput.ts";

const decodeUnknownJson = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown));
const fixture = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`DELETE FROM thread_transfer_readiness`;
  yield* sql`DELETE FROM thread_checkout_claim_projects`;
  yield* sql`DELETE FROM thread_checkout_claims`;
  yield* sql`DELETE FROM thread_execution_work`;
  yield* sql`DELETE FROM thread_execution_fences`;
  yield* sql`DELETE FROM projection_threads`;
  yield* sql`DELETE FROM projection_projects`;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const runner = yield* ProcessRunner;
  const root = yield* fs.realPath(
    yield* fs.makeTempDirectoryScoped({ prefix: "thread-checkout-claim-" }),
  );
  const source = path.join(root, "source"),
    destination = path.join(root, "destination");
  yield* fs.makeDirectory(source);
  const git = Effect.fnUntraced(function* (cwd: string, args: ReadonlyArray<string>) {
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
  yield* git(source, ["init", "-b", "work"]);
  yield* fs.writeFileString(path.join(source, "README.md"), "base\n");
  yield* fs.writeFileString(path.join(source, ".gitignore"), "ignored/\n");
  yield* fs.makeDirectory(path.join(source, "nested"));
  yield* fs.writeFileString(path.join(source, "nested", "keep.txt"), "nested base\n");
  yield* git(source, ["add", "."]);
  yield* git(source, ["commit", "-m", "base"]);
  yield* git(root, ["clone", "--no-local", source, destination]);
  const oldHead = yield* git(destination, ["rev-parse", "HEAD"]);
  yield* fs.writeFileString(path.join(source, "README.md"), "incoming\n");
  yield* git(source, ["commit", "-am", "incoming"]);
  const archive = yield* exportThreadWorkspace({
    threadId: "thread",
    workspaceRoot: source,
    artifactRoot: path.join(root, "artifacts"),
  });
  const staged = yield* importThreadWorkspace({
    threadId: "thread",
    manifest: archive.manifest,
    artifactDirectory: archive.directory,
    destinationRoot: path.join(root, "staging"),
  });
  const addProject = Effect.fnUntraced(function* (id: string, workspaceRoot: string) {
    yield* sql`INSERT INTO projection_projects (project_id, title, workspace_root, scripts_json, created_at, updated_at)
      VALUES (${id}, 'test', ${workspaceRoot}, '[]', '2026-10-05T00:00:00Z', '2026-10-05T00:00:00Z')`;
  });
  const addThread = Effect.fnUntraced(function* (id: string, projectId: string) {
    yield* sql`INSERT INTO projection_threads (thread_id, project_id, title, model_selection_json, created_at, updated_at)
      VALUES (${id}, ${projectId}, 'test', '{}', '2026-10-05T00:00:00Z', '2026-10-05T00:00:00Z')`;
  });
  yield* addProject("project", destination);
  const fence = makeThreadExecutionFence(sql);
  const enrollment = {
    threadId: "thread",
    projectId: "project",
    environmentId: "destination",
    relayUrl: "https://relay.example",
    generation: 2,
    operationId: "move",
  };
  yield* fence.prepare(enrollment);
  const input = {
    ...enrollment,
    manifestSha256: "a".repeat(64),
    workspace: archive.manifest,
    stagedWorkspaceRoot: staged.workspaceRoot,
    worktreesRoot: path.join(root, "worktrees"),
  };
  return {
    sql,
    fs,
    path,
    root,
    source,
    destination,
    git,
    oldHead,
    staged,
    archive,
    input,
    fence,
    runner,
    claims: makeThreadCheckoutClaims(sql),
    addProject,
    addThread,
  };
});
const returnFromVm = Effect.fnUntraced(function* (
  f: Effect.Success<typeof fixture>,
  workspaceRoot: string,
  storage: "raw" | "git",
) {
  const archive = yield* exportThreadWorkspace({
    threadId: "thread",
    artifactRoot: f.path.join(f.root, "artifacts"),
    workspaceRoot,
    returningFromVm: true,
    ...(storage === "git" ? { gitBackedFiles: true } : {}),
  });
  const staged = yield* importThreadWorkspace({
    threadId: "thread",
    manifest: archive.manifest,
    artifactDirectory: archive.directory,
    destinationRoot: f.path.join(f.root, "returning"),
  });
  return {
    ...f.input,
    workspace: archive.manifest,
    stagedWorkspaceRoot: staged.workspaceRoot,
    artifactDirectory: archive.directory,
    recoveryRoot: f.path.join(f.root, "recovery"),
  };
});
const layer = Layer.mergeAll(
  SqlitePersistenceMemory,
  ProcessRunnerLayer.pipe(Layer.provideMerge(NodeServices.layer)),
);
it.layer(layer)("destination checkout claims", (it) => {
  for (const mode of ["main", "worktree"] as const)
    for (const storage of ["raw", "git"] as const)
      it.effect(
        `keeps private files safe if the ${storage} .gitignore cannot be written in ${mode}`,
        () =>
          Effect.gen(function* () {
            const f = yield* fixture;
            if (mode === "worktree") yield* f.addThread("occupied", "project");
            const ignore = storage === "raw" ? ".gitignore" : "nested/.gitignore";
            const file = storage === "raw" ? ".env.local" : "nested/.env.local";
            yield* f.fs.writeFileString(f.path.join(f.source, ignore), "/.env.local\n");
            yield* f.git(f.source, ["add", ignore]);
            yield* f.git(f.source, ["commit", "-m", "ignore"]);
            yield* f.fs.writeFileString(f.path.join(f.source, file), "TOKEN=fixture\n");
            const input = yield* returnFromVm(f, f.source, storage);
            const claim = yield* f.claims.reserve(input);
            expect(claim.mode).toBe(mode);
            expect(input.workspace.environmentFiles).toEqual([file]);
            expect(input.workspace.gitBackedPaths?.includes(ignore) ?? false).toBe(
              storage === "git",
            );
            const target = f.path.join(claim.checkoutPath, ignore);
            const original = physicalFs.promises.copyFile;
            let hit = false;
            const spy = vi
              .spyOn(physicalFs.promises, "copyFile")
              .mockImplementation(async (src, dest, flags) => {
                if (dest !== target) return original(src, dest, flags);
                hit = true;
                throw new Error("failed");
              });
            const installer = makeThreadCheckoutInstaller(f.sql);
            try {
              yield* Effect.flip(installer.install(input)).pipe(
                Effect.provideService(FileSystem.FileSystem, {
                  ...f.fs,
                  open: (path, options) => {
                    if (path !== target || options?.flag !== "wx") return f.fs.open(path, options);
                    hit = true;
                    return f.fs.open(f.destination, options);
                  },
                }),
              );
            } finally {
              spy.mockRestore();
            }
            expect(hit).toBe(true);
            expect(yield* f.fs.exists(f.path.join(claim.checkoutPath, file))).toBe(false);
            yield* f.git(claim.checkoutPath, ["add", "-A"]);
            expect(yield* f.git(claim.checkoutPath, ["ls-files", "--", file])).toBe("");
            expect((yield* f.claims.get(input.operationId))?.phase).toBe("installing");
            yield* installer.rollback(input);
            expect(yield* f.git(f.destination, ["rev-parse", "HEAD"])).toBe(f.oldHead);
            expect(yield* f.git(f.destination, ["status", "--porcelain=v1"])).toBe("");
            if (mode === "worktree") expect(yield* f.fs.exists(claim.checkoutPath)).toBe(false);
          }),
      );
  it.effect(
    "stops before copying private bytes if destination ignore rules change after preflight",
    () =>
      Effect.gen(function* () {
        const f = yield* fixture;
        const excludes = f.path.join(f.destination, ".git/info/exclude");
        for (const root of [f.source, f.destination])
          yield* f.fs.writeFileString(f.path.join(root, ".git/info/exclude"), "/.env.local\n");
        yield* f.fs.writeFileString(f.path.join(f.source, ".env.local"), "TOKEN=fixture\n");
        const input = yield* returnFromVm(f, f.source, "raw");
        const original = physicalFs.promises.copyFile;
        const spy = vi
          .spyOn(physicalFs.promises, "copyFile")
          .mockImplementation(async (src, dest, flags) => {
            await original(src, dest, flags);
            if (dest === f.path.join(f.destination, "README.md"))
              await physicalFs.promises.writeFile(excludes, "");
          });
        const installer = makeThreadCheckoutInstaller(f.sql);
        try {
          expect((yield* Effect.flip(installer.install(input))).message).toContain(".env.local");
        } finally {
          spy.mockRestore();
        }
        expect(yield* f.fs.exists(f.path.join(f.destination, ".env.local"))).toBe(false);
        const claim = (yield* f.claims.get(input.operationId))!;
        expect(claim.phase).toBe("installing");
        expect(yield* f.fs.exists(claim.backupDirectory!)).toBe(true);
        yield* f.fs.writeFileString(excludes, "/.env.local\n");
        yield* f.fs.writeFileString(f.path.join(f.destination, "README.md"), "changed");
        yield* Effect.flip(installer.reconcile(input));
        yield* Effect.flip(installer.install(input));
        yield* Effect.flip(installer.rollback(input));
        expect(yield* f.fs.readFileString(f.path.join(f.destination, "README.md"))).toBe("changed");
        expect(yield* f.fs.exists(f.path.join(f.destination, ".env.local"))).toBe(false);
      }),
  );
  for (const occupied of [false, true])
    it.effect(`protects private files before and after VM return when occupied=${occupied}`, () =>
      Effect.gen(function* () {
        const f = yield* fixture;
        if (occupied) yield* f.addThread("existing-thread", "project");
        const rules = "/.env.local\n";
        const excludes = f.path.join(f.destination, ".git/info/exclude");
        yield* f.fs.writeFileString(f.path.join(f.source, ".git/info/exclude"), rules);
        yield* f.fs.writeFileString(f.path.join(f.source, ".env.local"), "TOKEN=fixture\n");
        const transfer = { threadId: "thread", artifactRoot: f.path.join(f.root, "artifacts") };
        const outbound = yield* exportThreadWorkspace({
          ...transfer,
          workspaceRoot: f.source,
          environmentFiles: [".env.local"],
        });
        const vm = yield* importThreadWorkspace({
          threadId: "thread",
          manifest: outbound.manifest,
          artifactDirectory: outbound.directory,
          destinationRoot: f.path.join(f.root, "vm"),
        });
        const input = yield* returnFromVm(f, vm.workspaceRoot, "git");
        const installer = makeThreadCheckoutInstaller(f.sql);
        const error = yield* Effect.flip(installer.install(input));
        expect(error.message).toContain(".env.local");
        expect(yield* f.git(f.destination, ["rev-parse", "HEAD"])).toBe(f.oldHead);
        expect(yield* f.fs.exists(f.path.join(f.destination, ".env.local"))).toBe(false);
        const reserved = (yield* f.claims.get(input.operationId))!;
        if (occupied) expect(yield* f.fs.exists(reserved.checkoutPath)).toBe(false);
        yield* f.fs.writeFileString(excludes, rules);
        const claim = yield* installer.install(input);
        expect(claim.mode).toBe(occupied ? "worktree" : "main");
        expect(yield* f.fs.readFileString(f.path.join(claim.checkoutPath, ".env.local"))).toBe(
          "TOKEN=fixture\n",
        );
        yield* f.git(claim.checkoutPath, ["add", "-A"]);
        expect(yield* f.git(claim.checkoutPath, ["ls-files", "--", ".env.local"])).toBe("");
        expect(yield* f.fs.readFileString(excludes)).toBe(rules);
        yield* f.fs.writeFileString(excludes, "");
        const installed = (yield* f.claims.get(input.operationId))!;
        expect((yield* Effect.flip(verifyCheckoutEnvironment(installed))).message).toContain(
          ".env.local",
        );
        expect((yield* Effect.flip(installer.reconcile(input))).message).toContain(".env.local");
        expect((yield* Effect.flip(installer.install(input))).message).toContain(".env.local");
        yield* f.fs.writeFileString(excludes, rules);
        yield* f.git(claim.checkoutPath, ["add", "-f", "--", ".env.local"]);
        expect((yield* Effect.flip(verifyCheckoutEnvironment(installed))).message).toContain(
          ".env.local",
        );
      }),
    );
  for (const occupied of [false, true])
    it.effect(`rejects a nested project before checkout mutation when occupied=${occupied}`, () =>
      Effect.gen(function* () {
        const f = yield* fixture;
        const nested = f.path.join(f.destination, "nested");
        yield* f.sql`UPDATE projection_projects SET workspace_root=${nested} WHERE project_id='project'`;
        if (occupied) yield* f.addThread("existing-thread", "project");
        yield* f.fs.writeFileString(f.path.join(f.destination, "README.md"), "local work\n");
        const error = yield* Effect.flip(f.claims.reserve(f.input));
        expect(error.message).toContain("Git checkout root");
        expect(yield* f.claims.get(f.input.operationId)).toBeNull();
        expect(yield* f.fs.exists(f.input.worktreesRoot)).toBe(false);
        expect(yield* f.git(f.destination, ["rev-parse", "HEAD"])).toBe(f.oldHead);
        expect(yield* f.fs.readFileString(f.path.join(f.destination, "README.md"))).toBe(
          "local work\n",
        );
        expect(yield* f.fs.readFileString(f.path.join(nested, "keep.txt"))).toBe("nested base\n");
      }),
    );
  it.effect("waits for previously admitted operations before reserving a checkout", () =>
    Effect.gen(function* () {
      const f = yield* fixture;
      const access = yield* makeCheckoutAccess;
      const operationId = yield* access.begin({ paths: [f.destination], kind: "vcs" });
      expect((yield* Effect.flip(f.claims.reserve(f.input))).message).toContain("operations");
      expect(yield* f.claims.get(f.input.operationId)).toBeNull();
      expect(yield* f.git(f.destination, ["rev-parse", "HEAD"])).toBe(f.oldHead);
      const recovered = makeThreadCheckoutClaims(f.sql);
      yield* Effect.flip(recovered.reserve(f.input));
      yield* access.complete(operationId);
      const claim = yield* recovered.reserve(f.input);
      expect(claim.phase).toBe("reserved");
      yield* Effect.flip(access.begin({ paths: [f.destination], kind: "vcs" }));
    }),
  );
  it.effect("reserves a clean unused main checkout without altering its branch or files", () =>
    Effect.gen(function* () {
      const f = yield* fixture;
      const claim = yield* f.claims.reserve(f.input);
      expect(claim.mode).toBe("main");
      expect(claim.checkoutPath).toBe(f.destination);
      expect(yield* f.git(f.destination, ["rev-parse", "HEAD"])).toBe(f.oldHead);
      expect(yield* f.fs.readFileString(f.path.join(f.destination, "README.md"))).toBe("base\n");
      expect(yield* makeThreadCheckoutClaims(f.sql).reserve(f.input)).toEqual(claim);
      expect((yield* f.claims.beginInstall("move")).phase).toBe("installing");
    }),
  );
  for (const kind of [
    "dirty",
    "untracked",
    "ignored",
    "empty-directory",
    "local-commit",
    "assume-unchanged",
  ] as const) {
    it.effect(`keeps a ${kind} main checkout and reserves a distinct worktree`, () =>
      Effect.gen(function* () {
        const f = yield* fixture;
        if (kind === "dirty" || kind === "local-commit" || kind === "assume-unchanged") {
          yield* f.fs.writeFileString(f.path.join(f.destination, "README.md"), "local work\n");
          if (kind === "assume-unchanged")
            yield* f.git(f.destination, ["update-index", "--assume-unchanged", "README.md"]);
          if (kind === "local-commit") yield* f.git(f.destination, ["commit", "-am", "local"]);
        } else if (kind === "untracked")
          yield* f.fs.writeFileString(f.path.join(f.destination, "mine.txt"), "keep\n");
        else {
          yield* f.fs.makeDirectory(
            f.path.join(f.destination, kind === "ignored" ? "ignored" : "empty"),
          );
          if (kind === "ignored")
            yield* f.fs.writeFileString(
              f.path.join(f.destination, "ignored", "mine.txt"),
              "keep\n",
            );
        }
        const before = yield* f.git(f.destination, ["status", "--porcelain=v1", "--ignored"]);
        const head = yield* f.git(f.destination, ["rev-parse", "HEAD"]);
        const claim = yield* f.claims.reserve(f.input);
        expect(claim.mode).toBe("worktree");
        expect(claim.branch).toMatch(/^t3code\/move-/);
        expect(yield* f.fs.exists(claim.checkoutPath)).toBe(false);
        expect(yield* f.git(f.destination, ["status", "--porcelain=v1", "--ignored"])).toBe(before);
        expect(yield* f.git(f.destination, ["rev-parse", "HEAD"])).toBe(head);
      }),
    );
  }
  it.effect("blocks new main-checkout work through another project's symlink alias", () =>
    Effect.gen(function* () {
      const f = yield* fixture;
      const alias = f.path.join(f.root, "alias");
      yield* f.fs.symlink(f.destination, alias);
      yield* f.addProject("alias-project", alias);
      expect((yield* f.claims.reserve(f.input)).mode).toBe("main");
      yield* f.addThread("other", "alias-project");
      expect((yield* Effect.flip(f.fence.assertMutable("other")))._tag).toBe(
        "ThreadExecutionFenceError",
      );
      expect((yield* Effect.flip(f.fence.assertProjectMutable("alias-project")))._tag).toBe(
        "ThreadExecutionFenceError",
      );
      const execution = makeThreadExecutionRelay(f.sql, {
        admit: () => Effect.die("must not admit"),
        complete: () => Effect.void,
      });
      for (const kind of ["provider", "terminal", "setup", "workspace"] as const) {
        expect(
          (yield* Effect.flip(execution.begin({ threadId: "other", workId: "work", kind })))._tag,
        ).toBe("ThreadExecutionFenceError");
      }
      yield* f.addProject("unrelated-project", f.source);
      yield* f.addThread("unrelated", "unrelated-project");
      expect(
        yield* execution.begin({ threadId: "unrelated", workId: "work", kind: "provider" }),
      ).toBe("ordinary");
      yield* f.claims.cancelReservation("move");
      expect(yield* execution.begin({ threadId: "other", workId: "work", kind: "provider" })).toBe(
        "ordinary",
      );
    }),
  );
  it.effect("holds an empty VM checkout reservation if new files appear before installation", () =>
    Effect.gen(function* () {
      const f = yield* fixture;
      yield* f.fs.remove(f.destination, { recursive: true });
      yield* f.fs.makeDirectory(f.destination);
      const claim = yield* f.claims.reserveFresh(f.input, f.destination);
      expect(claim.mode).toBe("main");
      expect(claim.freshCheckout).toBe(1);
      yield* f.fs.writeFileString(f.path.join(f.destination, "outside-file"), "preserve me");
      expect((yield* Effect.flip(f.claims.beginInstall(f.input.operationId))).message).toContain(
        "changed after reservation",
      );
      expect(yield* f.fs.readFileString(f.path.join(f.destination, "outside-file"))).toBe(
        "preserve me",
      );
      expect((yield* f.claims.get(f.input.operationId))?.phase).toBe("reserved");
    }),
  );
  it.effect("installs a fresh VM checkout from its verified staging copy", () =>
    Effect.gen(function* () {
      const f = yield* fixture;
      yield* f.fs.remove(f.destination, { recursive: true });
      yield* f.fs.makeDirectory(f.destination);
      yield* f.fs.remove(f.path.join(f.archive.directory, "repository.bundle"));
      const installed = yield* makeThreadCheckoutInstaller(f.sql).install({
        ...f.input,
        artifactDirectory: f.archive.directory,
        recoveryRoot: f.path.join(f.root, "recovery"),
        freshCheckoutRoot: f.destination,
      });
      expect(installed.phase).toBe("installed");
      expect(installed.freshCheckout).toBe(1);
      expect(yield* f.git(f.destination, ["rev-parse", "HEAD"])).toBe(f.archive.manifest.head);
      expect(yield* f.fs.readFileString(f.path.join(f.destination, "README.md"))).toBe(
        "incoming\n",
      );
      expect(yield* f.fs.exists(f.staged.workspaceRoot)).toBe(false);
    }),
  );
  it.effect(
    "rejects a changed main checkout immediately before installation without overwriting it",
    () =>
      Effect.gen(function* () {
        const f = yield* fixture;
        yield* f.claims.reserve(f.input);
        yield* f.fs.writeFileString(
          f.path.join(f.destination, "README.md"),
          "edited after reservation\n",
        );
        expect((yield* Effect.flip(f.claims.beginInstall("move"))).message).toContain(
          "changed after reservation",
        );
        expect(yield* f.fs.readFileString(f.path.join(f.destination, "README.md"))).toBe(
          "edited after reservation\n",
        );
        expect((yield* f.claims.get("move"))?.phase).toBe("reserved");
      }),
  );
  it.effect(
    "retains an uncertain installation after service restart and rejects silent cancellation",
    () =>
      Effect.gen(function* () {
        const f = yield* fixture;
        yield* f.claims.reserve(f.input);
        yield* f.claims.beginInstall("move");
        const restarted = makeThreadCheckoutClaims(f.sql);
        expect((yield* restarted.get("move"))?.phase).toBe("installing");
        expect((yield* Effect.flip(restarted.beginInstall("move"))).message).toContain("Reconcile");
        expect((yield* Effect.flip(restarted.cancelReservation("move"))).message).toContain(
          "Confirm installed checkout cleanup",
        );
        expect((yield* Effect.flip(f.fence.assertProjectMutable("new-project")))._tag).toBe(
          "ThreadExecutionFenceError",
        );
      }),
  );
  it.effect("allows exactly one worker to start installing and rejects changed move identity", () =>
    Effect.gen(function* () {
      const f = yield* fixture;
      yield* f.claims.reserve(f.input);
      expect(
        (yield* Effect.flip(f.claims.reserve({ ...f.input, manifestSha256: "b".repeat(64) })))
          .message,
      ).toContain("different move");
      const outcomes = yield* Effect.all(
        [f.claims.beginInstall("move"), f.claims.beginInstall("move")].map(Effect.result),
        { concurrency: "unbounded" },
      );
      expect(outcomes.filter((result) => result._tag === "Success")).toHaveLength(1);
      expect((yield* f.claims.get("move"))?.phase).toBe("installing");
    }),
  );
  it.effect(
    "installs a main checkout with staging, ignored files and links while retaining a restorable original",
    () =>
      Effect.gen(function* () {
        const f = yield* fixture;
        yield* f.fs.writeFileString(f.path.join(f.source, "README.md"), "staged\n");
        yield* f.git(f.source, ["add", "README.md"]);
        yield* f.fs.writeFileString(f.path.join(f.source, "README.md"), "unstaged\n");
        yield* f.fs.makeDirectory(f.path.join(f.source, "ignored"));
        yield* f.fs.writeFileString(f.path.join(f.source, "ignored", "mine.txt"), "ignored data\n");
        yield* f.fs.symlink("README.md", f.path.join(f.source, "readme-link"));
        const archive = yield* exportThreadWorkspace({
          threadId: "thread",
          workspaceRoot: f.source,
          artifactRoot: f.path.join(f.root, "artifacts"),
        });
        const staged = yield* importThreadWorkspace({
          threadId: "thread",
          manifest: archive.manifest,
          artifactDirectory: archive.directory,
          destinationRoot: f.path.join(f.root, "staging"),
        });
        const input = {
          ...f.input,
          workspace: archive.manifest,
          stagedWorkspaceRoot: staged.workspaceRoot,
          artifactDirectory: archive.directory,
          recoveryRoot: f.path.join(f.root, "recovery"),
        };
        const installer = makeThreadCheckoutInstaller(f.sql);
        const installed = yield* installer.install(input);
        expect(installed.mode).toBe("main");
        expect(installed.phase).toBe("installed");
        expect(yield* f.git(f.destination, ["diff", "--cached", "--binary"])).toBe(
          yield* f.git(f.source, ["diff", "--cached", "--binary"]),
        );
        expect(yield* f.git(f.destination, ["diff", "--binary"])).toBe(
          yield* f.git(f.source, ["diff", "--binary"]),
        );
        expect(yield* f.fs.readLink(f.path.join(f.destination, "readme-link"))).toBe("README.md");
        expect(yield* f.fs.readFileString(f.path.join(f.destination, "ignored", "mine.txt"))).toBe(
          "ignored data\n",
        );
        expect(yield* f.git(f.destination, ["remote", "get-url", "origin"])).toBe(f.source);
        expect(installed.backupDirectory).not.toBeNull();
        const manifestText = yield* f.fs.readFileString(
          f.path.join(installed.backupDirectory!, "manifest.json"),
        );
        const original = yield* importThreadWorkspace({
          threadId: "thread",
          manifest: yield* decodeUnknownJson(manifestText),
          artifactDirectory: installed.backupDirectory!,
          destinationRoot: f.path.join(f.root, "recovered"),
        });
        expect(yield* f.git(original.workspaceRoot, ["rev-parse", "HEAD"])).toBe(f.oldHead);
        expect(yield* f.fs.readFileString(f.path.join(original.workspaceRoot, "README.md"))).toBe(
          "base\n",
        );
        expect(yield* installer.install(input)).toEqual(yield* f.claims.get("move"));
      }),
  );
  it.effect("installs into a linked worktree without altering an occupied main checkout", () =>
    Effect.gen(function* () {
      const f = yield* fixture;
      yield* f.addThread("other", "project");
      yield* f.fs.writeFileString(f.path.join(f.destination, "README.md"), "local unsaved work\n");
      const installed = yield* makeThreadCheckoutInstaller(f.sql).install({
        ...f.input,
        artifactDirectory: f.archive.directory,
        recoveryRoot: f.path.join(f.root, "recovery"),
      });
      expect(installed.mode).toBe("worktree");
      expect(yield* f.git(installed.checkoutPath, ["rev-parse", "HEAD"])).toBe(
        f.archive.manifest.head,
      );
      expect(yield* f.git(installed.checkoutPath, ["branch", "--show-current"])).toBe(
        installed.branch,
      );
      expect(yield* f.git(f.destination, ["branch", "--show-current"])).toBe("work");
      expect(yield* f.git(f.destination, ["rev-parse", "HEAD"])).toBe(f.oldHead);
      expect(yield* f.fs.readFileString(f.path.join(f.destination, "README.md"))).toBe(
        "local unsaved work\n",
      );
      yield* f.fence.assertMutable("other");
      expect((yield* f.fence.get("thread"))?.phase).toBe("frozen");
    }),
  );
  it.effect("preserves nested worktrees when returning to the original project", () =>
    Effect.gen(function* () {
      const f = yield* fixture;
      const retained = f.path.join(f.destination, "ignored", "retained");
      yield* f.git(f.destination, ["worktree", "add", "-b", "retained", retained]);
      const retainedFile = f.path.join(retained, "README.md");
      yield* f.fs.writeFileString(retainedFile, "staged worktree edit\n");
      yield* f.git(retained, ["add", "README.md"]);
      yield* f.fs.writeFileString(retainedFile, "unstaged worktree edit\n");

      const installed = yield* makeThreadCheckoutInstaller(f.sql).install({
        ...f.input,
        artifactDirectory: f.archive.directory,
        recoveryRoot: f.path.join(f.root, "recovery"),
      });

      expect(installed.mode).toBe("worktree");
      expect(f.path.dirname(installed.checkoutPath)).toBe(f.input.worktreesRoot);
      expect(yield* f.fs.readFileString(f.path.join(installed.checkoutPath, "README.md"))).toBe(
        "incoming\n",
      );
      expect(yield* f.git(f.destination, ["rev-parse", "HEAD"])).toBe(f.oldHead);
      expect(yield* f.fs.readFileString(f.path.join(f.destination, "README.md"))).toBe("base\n");
      expect(yield* f.git(retained, ["branch", "--show-current"])).toBe("retained");
      expect(yield* f.git(retained, ["rev-parse", "HEAD"])).toBe(f.oldHead);
      expect(yield* f.git(retained, ["show", ":README.md"])).toBe("staged worktree edit");
      expect(yield* f.fs.readFileString(retainedFile)).toBe("unstaged worktree edit\n");
    }),
  );
  it.effect("keeps the original ignored environment file when VM changes return", () =>
    Effect.gen(function* () {
      const f = yield* fixture;
      for (const [checkout, value] of [
        [f.source, "VALUE=vm\n"],
        [f.destination, "VALUE=machine\n"],
      ] as const) {
        yield* f.fs.makeDirectory(f.path.join(checkout, "ignored"));
        yield* f.fs.writeFileString(f.path.join(checkout, "ignored", ".env"), value);
      }
      const archive = yield* exportThreadWorkspace({
        threadId: "thread",
        workspaceRoot: f.source,
        artifactRoot: f.path.join(f.root, "return-artifacts"),
      });
      const staged = yield* importThreadWorkspace({
        threadId: "thread",
        manifest: archive.manifest,
        artifactDirectory: archive.directory,
        destinationRoot: f.path.join(f.root, "return-staging"),
      });
      const installed = yield* makeThreadCheckoutInstaller(f.sql).install({
        ...f.input,
        workspace: archive.manifest,
        stagedWorkspaceRoot: staged.workspaceRoot,
        artifactDirectory: archive.directory,
        recoveryRoot: f.path.join(f.root, "recovery"),
      });

      expect(installed.mode).toBe("worktree");
      expect(
        yield* f.fs.readFileString(f.path.join(installed.checkoutPath, "ignored", ".env")),
      ).toBe("VALUE=vm\n");
      expect(yield* f.fs.readFileString(f.path.join(f.destination, "ignored", ".env"))).toBe(
        "VALUE=machine\n",
      );
    }),
  );
  it.effect("rejects corrupt incoming files before touching the reserved checkout", () =>
    Effect.gen(function* () {
      const f = yield* fixture;
      const file = f.archive.manifest.files.find((file) => file.kind === "file");
      if (!file || file.kind !== "file") throw new Error("missing fixture file");
      yield* f.fs.writeFileString(
        f.path.join(f.archive.directory, "objects", file.sha256),
        "corrupted",
      );
      yield* Effect.flip(
        makeThreadCheckoutInstaller(f.sql).install({
          ...f.input,
          artifactDirectory: f.archive.directory,
          recoveryRoot: f.path.join(f.root, "recovery"),
        }),
      );
      expect(yield* f.fs.readFileString(f.path.join(f.destination, "README.md"))).toBe("base\n");
      expect(yield* f.git(f.destination, ["rev-parse", "HEAD"])).toBe(f.oldHead);
      expect((yield* f.claims.get("move"))?.phase).toBe("reserved");
    }),
  );
  it.effect("recovers a completed checkout after losing the database completion receipt", () =>
    Effect.gen(function* () {
      const f = yield* fixture;
      const input = {
        ...f.input,
        artifactDirectory: f.archive.directory,
        recoveryRoot: f.path.join(f.root, "recovery"),
      };
      yield* f.sql`CREATE TRIGGER lose_checkout_receipt BEFORE UPDATE OF phase ON thread_checkout_claims
      WHEN NEW.phase = 'installed' BEGIN SELECT RAISE(ABORT, 'lost completion'); END`;
      yield* Effect.flip(makeThreadCheckoutInstaller(f.sql).install(input));
      expect((yield* f.claims.get("move"))?.phase).toBe("installing");
      expect(yield* f.fs.readFileString(f.path.join(f.destination, "README.md"))).toBe(
        "incoming\n",
      );
      yield* f.sql`DROP TRIGGER lose_checkout_receipt`;
      const installed = yield* makeThreadCheckoutInstaller(f.sql).reconcile(input);
      expect(installed.phase).toBe("installed");
      expect(yield* verifyCheckoutEnvironment(installed)).toBe(true);
      expect(yield* verifyCheckoutEnvironment({ ...installed, inspectionJson: "null" })).toBe(
        false,
      );
      expect((yield* f.fence.get("thread"))?.phase).toBe("frozen");
    }),
  );
  it.effect("refuses to adopt changed files after an interrupted installation", () =>
    Effect.gen(function* () {
      const f = yield* fixture;
      const input = {
        ...f.input,
        artifactDirectory: f.archive.directory,
        recoveryRoot: f.path.join(f.root, "recovery"),
      };
      yield* f.sql`CREATE TRIGGER lose_checkout_receipt BEFORE UPDATE OF phase ON thread_checkout_claims
      WHEN NEW.phase = 'installed' BEGIN SELECT RAISE(ABORT, 'lost completion'); END`;
      yield* Effect.flip(makeThreadCheckoutInstaller(f.sql).install(input));
      yield* f.sql`DROP TRIGGER lose_checkout_receipt`;
      yield* f.fs.writeFileString(f.path.join(f.destination, "README.md"), "new local edit\n");
      expect(
        (yield* Effect.flip(makeThreadCheckoutInstaller(f.sql).reconcile(input))).message,
      ).toContain("incomplete or changed");
      expect((yield* f.claims.get("move"))?.phase).toBe("installing");
      expect(yield* f.fs.readFileString(f.path.join(f.destination, "README.md"))).toBe(
        "new local edit\n",
      );
    }),
  );
  it.effect("does not overwrite a file created by an external writer during installation", () =>
    Effect.gen(function* () {
      const f = yield* fixture;
      const input = {
        ...f.input,
        artifactDirectory: f.archive.directory,
        recoveryRoot: f.path.join(f.root, "recovery"),
      };
      const process = ProcessRunner.of({
        run: (request) =>
          Effect.gen(function* () {
            if (request.cwd === f.destination && request.args?.includes("hash-object"))
              yield* f.fs
                .writeFileString(f.path.join(f.destination, "README.md"), "external editor\n")
                .pipe(Effect.orDie);
            return yield* f.runner.run(request);
          }),
      });
      const error = yield* Effect.flip(
        makeThreadCheckoutInstaller(f.sql)
          .install(input)
          .pipe(Effect.provideService(ProcessRunner, process)),
      );
      expect(error.message).toContain("not overwritten");
      expect(yield* f.fs.readFileString(f.path.join(f.destination, "README.md"))).toBe(
        "external editor\n",
      );
      expect((yield* f.claims.get("move"))?.phase).toBe("installing");
      expect((yield* f.claims.get("move"))?.backupDirectory).not.toBeNull();
    }),
  );
  it.effect("cancels an installed main checkout by restoring its original files and branch", () =>
    Effect.gen(function* () {
      const f = yield* fixture;
      const input = {
        ...f.input,
        artifactDirectory: f.archive.directory,
        recoveryRoot: f.path.join(f.root, "recovery"),
      };
      const installer = makeThreadCheckoutInstaller(f.sql);
      yield* installer.install(input);
      yield* installer.rollback(input);
      yield* installer.rollback(input);
      expect(yield* f.git(f.destination, ["rev-parse", "HEAD"])).toBe(f.oldHead);
      expect(yield* f.git(f.destination, ["status", "--porcelain=v1"])).toBe("");
      expect(yield* f.fs.readFileString(f.path.join(f.destination, "README.md"))).toBe("base\n");
      expect(yield* f.fs.readFileString(f.path.join(f.destination, "nested", "keep.txt"))).toBe(
        "nested base\n",
      );
      expect((yield* f.claims.get("move"))?.releaseReason).toBe("cancelled");
      expect((yield* f.fence.get("thread"))?.phase).toBe("frozen");
    }),
  );
  for (const setup of [false, true])
    it.effect(
      `restores tracked dependency fixtures on main-checkout cancellation${setup ? " and preserves generated setup entries" : " without setup"}`,
      () =>
        Effect.gen(function* () {
          const f = yield* fixture;
          const fixturePath = "fixtures/node_modules/tracked/example.js";
          yield* f.fs.makeDirectory(f.path.dirname(f.path.join(f.source, fixturePath)), {
            recursive: true,
          });
          yield* f.fs.writeFileString(f.path.join(f.source, fixturePath), "original fixture\n");
          yield* f.git(f.source, ["add", fixturePath]);
          yield* f.git(f.source, ["commit", "-m", "dependency fixture"]);
          yield* f.git(f.destination, ["fetch", "origin"]);
          yield* f.git(f.destination, ["reset", "--hard", "origin/work"]);
          const originalHead = yield* f.git(f.destination, ["rev-parse", "HEAD"]);
          yield* f.fs.writeFileString(f.path.join(f.source, fixturePath), "incoming fixture\n");
          yield* f.git(f.source, ["commit", "-am", "incoming fixture"]);
          const archive = yield* exportThreadWorkspace({
            threadId: "thread",
            workspaceRoot: f.source,
            artifactRoot: f.path.join(f.root, "fixture-artifacts"),
          });
          const staged = yield* importThreadWorkspace({
            threadId: "thread",
            manifest: archive.manifest,
            artifactDirectory: archive.directory,
            destinationRoot: f.path.join(f.root, "fixture-staging"),
          });
          const input = {
            ...f.input,
            workspace: archive.manifest,
            stagedWorkspaceRoot: staged.workspaceRoot,
            artifactDirectory: archive.directory,
            recoveryRoot: f.path.join(f.root, "recovery"),
          };
          const installer = makeThreadCheckoutInstaller(f.sql);
          const installed = yield* installer.install(input);
          expect(installed.mode).toBe("main");
          expect(yield* f.fs.readFileString(f.path.join(f.destination, fixturePath))).toBe(
            "incoming fixture\n",
          );
          const generated = [
            ".t3/runtime.txt",
            "node_modules/runtime/state.json",
            "fixtures/node_modules/generated/local.txt",
            "fixtures/node_modules/tracked/runtime-cache.txt",
          ];
          if (setup) {
            for (const relative of generated) {
              yield* f.fs.makeDirectory(f.path.dirname(f.path.join(f.destination, relative)), {
                recursive: true,
              });
              yield* f.fs.writeFileString(f.path.join(f.destination, relative), relative);
            }
            const output = yield* captureThreadTransferSetupOutput(f.destination);
            const receipt = yield* decodeThreadTransferSetupOutput(output);
            expect(receipt.excludedPaths).toEqual([
              ".t3",
              "fixtures/node_modules/generated",
              "fixtures/node_modules/tracked/runtime-cache.txt",
              "node_modules",
            ]);
            expect(receipt.files.some((file) => file.path === fixturePath)).toBe(true);
            expect(receipt.files.some((file) => generated.includes(file.path))).toBe(false);
            yield* f.sql`INSERT INTO thread_transfer_readiness
              (operation_id,manifest_sha256,native_runtime_json,setup_sha256,phase,setup_started,setup_output_json,setup_succeeded)
              VALUES (${input.operationId},${input.manifestSha256},'{}',${"c".repeat(64)},'ready',1,${output},1)`;
            const unexpected = f.path.join(
              f.destination,
              "fixtures/node_modules/tracked/new-local-file.txt",
            );
            yield* f.fs.writeFileString(unexpected, "new local data");
            expect((yield* Effect.flip(installer.rollback(input))).message).toContain(
              "Additional checkout data",
            );
            expect(yield* f.fs.readFileString(unexpected)).toBe("new local data");
            expect((yield* f.claims.get(input.operationId))?.phase).toBe("installed");
            yield* f.fs.remove(unexpected);
          }
          yield* installer.rollback(input);
          yield* installer.rollback(input);
          expect(yield* f.git(f.destination, ["rev-parse", "HEAD"])).toBe(originalHead);
          expect(yield* f.git(f.destination, ["status", "--porcelain=v1"])).toBe("");
          expect(yield* f.fs.readFileString(f.path.join(f.destination, fixturePath))).toBe(
            "original fixture\n",
          );
          if (setup) {
            const recovery = (yield* f.fs.readDirectory(f.root)).find((name) =>
              name.startsWith(".launchpad-move-recovery-"),
            );
            expect(recovery).toBeDefined();
            for (const relative of generated) {
              expect(yield* f.fs.exists(f.path.join(f.destination, relative))).toBe(false);
              expect(yield* f.fs.readFileString(f.path.join(f.root, recovery!, relative))).toBe(
                relative,
              );
            }
            expect(yield* f.fs.exists(f.path.join(f.root, recovery!, fixturePath))).toBe(false);
          }
          expect((yield* f.claims.get(input.operationId))?.releaseReason).toBe("cancelled");
        }),
    );
  it.effect("cancels the move's linked worktree while preserving an occupied main checkout", () =>
    Effect.gen(function* () {
      const f = yield* fixture;
      yield* f.fs.writeFileString(f.path.join(f.destination, "README.md"), "local unsaved work\n");
      const input = {
        ...f.input,
        artifactDirectory: f.archive.directory,
        recoveryRoot: f.path.join(f.root, "recovery"),
      };
      const installer = makeThreadCheckoutInstaller(f.sql);
      const installed = yield* installer.install(input);
      yield* installer.rollback(input);
      yield* installer.rollback(input);
      expect(yield* f.fs.exists(installed.checkoutPath)).toBe(false);
      expect(yield* f.fs.readFileString(f.path.join(f.destination, "README.md"))).toBe(
        "local unsaved work\n",
      );
      expect((yield* f.claims.get("move"))?.phase).toBe("released");
    }),
  );
  it.effect(
    "keeps both local edits and the recovery copy when cancellation encounters new work",
    () =>
      Effect.gen(function* () {
        const f = yield* fixture;
        const input = {
          ...f.input,
          artifactDirectory: f.archive.directory,
          recoveryRoot: f.path.join(f.root, "recovery"),
        };
        const installer = makeThreadCheckoutInstaller(f.sql);
        const installed = yield* installer.install(input);
        yield* f.fs.writeFileString(
          f.path.join(f.destination, "README.md"),
          "edit after install\n",
        );
        expect((yield* Effect.flip(installer.rollback(input))).message).toContain(
          "new local files or edits",
        );
        expect(yield* f.fs.readFileString(f.path.join(f.destination, "README.md"))).toBe(
          "edit after install\n",
        );
        expect(yield* f.fs.exists(installed.backupDirectory!)).toBe(true);
        expect((yield* f.claims.get("move"))?.phase).toBe("installed");
      }),
  );
  for (const mode of ["main", "worktree"] as const)
    it.effect(`retries a ${mode} rollback after losing its completion receipt`, () =>
      Effect.gen(function* () {
        const f = yield* fixture;
        if (mode === "worktree") yield* f.addThread("other", "project");
        const input = {
          ...f.input,
          artifactDirectory: f.archive.directory,
          recoveryRoot: f.path.join(f.root, "recovery"),
        };
        const installer = makeThreadCheckoutInstaller(f.sql);
        yield* installer.install(input);
        yield* f.sql`CREATE TRIGGER lose_rollback_receipt BEFORE UPDATE OF phase ON thread_checkout_claims
      WHEN NEW.phase = 'released' BEGIN SELECT RAISE(ABORT, 'lost completion'); END`;
        yield* Effect.flip(installer.rollback(input));
        expect((yield* f.claims.get("move"))?.phase).toBe("rolling-back");
        yield* f.sql`DROP TRIGGER lose_rollback_receipt`;
        yield* makeThreadCheckoutInstaller(f.sql).rollback(input);
        expect((yield* f.claims.get("move"))?.releaseReason).toBe("cancelled");
        expect(yield* f.git(f.destination, ["rev-parse", "HEAD"])).toBe(f.oldHead);
      }),
    );
});

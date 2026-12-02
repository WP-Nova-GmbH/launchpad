// @effect-diagnostics nodeBuiltinImport:off - Real git against a temp checkout.
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { RELAY_ENV_FILE_TOTAL_MAX_BYTES } from "@t3tools/contracts/relay";
import { symlinksSupported } from "@t3tools/shared/testing/symlinks";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { ChildProcessSpawner } from "effect/unstable/process";
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { GitVcsDriver } from "../vcs/GitVcsDriver.ts";
import { findProjectEnvFiles } from "./ProjectEnvFiles.ts";
import * as WorkspaceEntries from "./WorkspaceEntries.ts";
import * as WorkspaceFileSystem from "./WorkspaceFileSystem.ts";
import * as WorkspacePaths from "./WorkspacePaths.ts";

const tmpRoot = NodeFS.realpathSync(NodeOS.tmpdir());
// Keep the developer's global Git config, such as a global excludes file, out of the checks,
// and stop repository discovery at the temp directory.
const gitEnv = {
  ...process.env,
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CEILING_DIRECTORIES: tmpRoot,
};
const git = (cwd: string, ...args: string[]) => {
  const result = NodeChildProcess.spawnSync("git", args, { cwd, encoding: "utf8", env: gitEnv });
  if (result.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${result.stderr}`);
  return result.stdout;
};

const testLayer = Layer.mergeAll(
  // Reads never refresh workspace entries.
  Layer.effect(WorkspaceFileSystem.WorkspaceFileSystem, WorkspaceFileSystem.make).pipe(
    Layer.provide(Layer.mock(WorkspaceEntries.WorkspaceEntries)({})),
    Layer.provide(WorkspacePaths.layer),
  ),
  Layer.mock(GitVcsDriver)({
    execute: (input) =>
      Effect.sync(() => {
        const result = NodeChildProcess.spawnSync("git", input.args, {
          cwd: input.cwd,
          encoding: "utf8",
          env: gitEnv,
        });
        return {
          exitCode: ChildProcessSpawner.ExitCode(result.status ?? 1),
          stdout: result.stdout,
          stderr: result.stderr,
          stdoutTruncated: false,
          stderrTruncated: false,
        };
      }),
  }),
).pipe(Layer.provideMerge(NodeServices.layer));

const makeTempDir = Effect.acquireRelease(
  Effect.sync(() => NodeFS.mkdtempSync(NodePath.join(tmpRoot, "t3-find-env-"))),
  (root) => Effect.sync(() => NodeFS.rmSync(root, { recursive: true, force: true })),
);
const makeCheckout = Effect.map(makeTempDir, (checkout) => {
  git(checkout, "init", "--quiet");
  return checkout;
});
const write = (checkout: string, path: string, contents: string) => {
  NodeFS.mkdirSync(NodePath.dirname(NodePath.join(checkout, path)), { recursive: true });
  NodeFS.writeFileSync(NodePath.join(checkout, path), contents);
};
const commit = (checkout: string, ...paths: string[]) => {
  git(checkout, "add", "--", ...paths);
  git(checkout, "-c", "user.name=T3", "-c", "user.email=t3@example.com", "commit", "-qm", "base");
};

it.layer(testLayer, { excludeTestServices: true })("findProjectEnvFiles", (it) => {
  it.effect("offers untracked env files outside ignored directories, sorted by path", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const checkout = yield* makeCheckout;
        // Only the root dependency folder is ignored, so the vendored one is walked.
        write(checkout, ".gitignore", "/node_modules/\ndist/\n.env.local\n");
        write(checkout, ".env.shared", "SHARED=1\n");
        write(checkout, "apps/web/index.ts", "export {};\n");
        commit(checkout, ".gitignore", ".env.shared", "apps/web/index.ts");

        write(checkout, ".env", "ROOT=1\n");
        write(checkout, "apps/web/.env.local", "WEB=1\n");
        write(checkout, "services/api/.env.development", "API=1\n");
        write(checkout, ".env.example", "ROOT=\n");
        write(checkout, "apps/web/.env.Sample", "WEB=\n");
        write(checkout, "node_modules/pkg/.env", "DEPENDENCY=1\n");
        write(checkout, "vendor/node_modules/pkg/.env", "NESTED_DEPENDENCY=1\n");
        write(checkout, "dist/.env", "BUILD=1\n");
        write(checkout, ".env.d/app", "NOT_AN_ENV_FILE=1\n");
        if (symlinksSupported) {
          NodeFS.symlinkSync(".env", NodePath.join(checkout, ".env.link"));
        }

        const expected = {
          files: [
            { path: ".env", contents: "ROOT=1\n" },
            { path: "apps/web/.env.local", contents: "WEB=1\n" },
            { path: "services/api/.env.development", contents: "API=1\n" },
          ],
          truncated: false,
        };
        expect(yield* findProjectEnvFiles({ cwd: checkout })).toEqual(expected);
        // A folder inside the checkout still gets checkout-relative paths.
        expect(yield* findProjectEnvFiles({ cwd: NodePath.join(checkout, "apps/web") })).toEqual(
          expected,
        );
      }),
    ),
  );

  it.effect("stops at the first file that would pass the total env file size", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const checkout = yield* makeCheckout;
        const large = `A=${"a".repeat(RELAY_ENV_FILE_TOTAL_MAX_BYTES - 1024)}\n`;
        write(checkout, ".env.a", large);
        write(checkout, ".env.b", `B=${"b".repeat(2048)}\n`);
        // Small enough to fit, but files after the first that does not fit are left out too.
        write(checkout, ".env.c", "C=1\n");

        expect(yield* findProjectEnvFiles({ cwd: checkout })).toEqual({
          files: [{ path: ".env.a", contents: large }],
          truncated: true,
        });
      }),
    ),
  );

  it.effect("tells the user when the project is not a Git checkout", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const directory = yield* makeTempDir;
        write(directory, ".env", "LOOSE=1\n");

        const error = yield* Effect.flip(findProjectEnvFiles({ cwd: directory }));

        expect(error._tag).toBe("ProjectFindEnvFilesError");
        expect(error.message).toBe("This project is not a Git checkout.");
        expect(error.cwd).toBe(directory);
      }),
    ),
  );
});

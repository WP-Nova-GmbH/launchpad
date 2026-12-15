import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import { ProcessRunner, layer as ProcessRunnerLayer } from "../processRunner.ts";
import {
  findIgnoredPrivateVmEnvironmentFiles,
  listPrivateVmEnvironmentFiles,
  returnedEnvironmentFiles,
  scanWorkspaceFiles,
} from "./ThreadWorkspaceFiles.ts";

const testLayer = ProcessRunnerLayer.pipe(Layer.provideMerge(NodeServices.layer));
const fixture = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const runner = yield* ProcessRunner;
  const root = yield* fs.realPath(
    yield* fs.makeTempDirectoryScoped({ prefix: "thread-workspace-files-" }),
  );
  const checkout = path.join(root, "checkout");
  const ignored = ".env.local";
  const ignoreFile = path.join(checkout, ".gitignore");
  const git = Effect.fnUntraced(function* (args: ReadonlyArray<string>) {
    const result = yield* runner.run({
      command: "git",
      args: ["-c", "core.hooksPath=/dev/null", ...args],
      cwd: checkout,
      env: { GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_COUNT: "0" },
    });
    expect(result.code, result.stderr).toBe(0);
  });
  const prepare = Effect.gen(function* () {
    yield* fs.makeDirectory(checkout);
    yield* git(["init", "-b", "main"]);
    yield* fs.writeFileString(ignoreFile, `${ignored}\n`);
    yield* fs.writeFileString(path.join(checkout, ignored), "LOCAL=1\n");
  });
  yield* prepare;
  return { fs, path, root, checkout, ignored, ignoreFile, runner, git, prepare };
});

it.layer(testLayer)("Private VM workspace selection", (it) => {
  it.effect("checks Git before enforcing outbound path restrictions on VM returns", () =>
    Effect.gen(function* () {
      const f = yield* fixture;
      const directory = f.path.join(f.checkout, ".VENV");
      yield* f.fs.makeDirectory(directory);
      yield* f.fs.writeFileString(f.path.join(directory, ".env.example"), "PORT=8080");
      yield* f.fs.writeFileString(f.path.join(directory, ".env.template"), "PORT=8000");
      yield* f.git(["add", "--", ".VENV/.env.template"]);
      yield* f.fs.writeFileString(f.ignoreFile, ".env.local\n.env.template\n");
      const returning = Effect.gen(function* () {
        return yield* returnedEnvironmentFiles(
          f.checkout,
          (yield* scanWorkspaceFiles(f.checkout)).files,
        );
      });
      expect(yield* returning).toEqual([f.ignored]);
      yield* f.fs.writeFileString(f.ignoreFile, ".env.*\n");
      expect((yield* listPrivateVmEnvironmentFiles(f.checkout)).files).toEqual([f.ignored]);
      expect((yield* Effect.flip(returning)).message).toContain(".VENV/.env.example");
    }),
  );
  it.effect("binds a picker's choices to the exact checkout directory and offered files", () =>
    Effect.gen(function* () {
      const f = yield* fixture;
      const { files, checkoutKey } = yield* listPrivateVmEnvironmentFiles(f.checkout);
      expect(files).toEqual([f.ignored]);
      expect(
        (yield* scanWorkspaceFiles(f.checkout, true, [], checkoutKey)).files.map(
          ({ path }) => path,
        ),
      ).not.toContain(f.ignored);

      yield* f.fs.writeFileString(f.ignoreFile, "");
      expect(
        yield* Effect.flip(scanWorkspaceFiles(f.checkout, true, [], checkoutKey)),
      ).toMatchObject({
        requiresRetry: true,
        message: expect.stringContaining(`Git no longer ignores "${f.ignored}"`),
      });

      yield* f.fs.rename(f.checkout, f.path.join(f.root, "previous"));
      yield* f.prepare;
      const replacement = yield* listPrivateVmEnvironmentFiles(f.checkout);
      expect(replacement.files).toEqual(files);
      expect(replacement.checkoutKey).not.toBe(checkoutKey);
      yield* Effect.flip(scanWorkspaceFiles(f.checkout, true, files, checkoutKey));
    }),
  );
  it.effect("keeps ignored files created or removed after the picker local", () =>
    Effect.gen(function* () {
      const f = yield* fixture;
      const created = ".env.created";
      const { checkoutKey } = yield* listPrivateVmEnvironmentFiles(f.checkout);
      yield* f.fs.writeFileString(f.ignoreFile, `${f.ignored}\n${created}\n`);
      yield* f.fs.writeFileString(f.path.join(f.checkout, created), "CREATED=1\n");
      const paths = (selection: ReadonlyArray<string>) =>
        scanWorkspaceFiles(f.checkout, true, selection, checkoutKey).pipe(
          Effect.map(({ files }) => files.map(({ path }) => path)),
        );
      expect(yield* paths([f.ignored])).toEqual([f.ignored, ".gitignore"]);

      yield* f.fs.remove(f.path.join(f.checkout, f.ignored));
      expect(yield* paths([])).toEqual([".gitignore"]);
    }),
  );
  it.effect(
    "keeps unchecked files local if the ignore rule changes after picker verification",
    () =>
      Effect.gen(function* () {
        const f = yield* fixture;
        const { checkoutKey } = yield* listPrivateVmEnvironmentFiles(f.checkout);
        const scan = yield* scanWorkspaceFiles(f.checkout, true, [], checkoutKey).pipe(
          Effect.provideService(ProcessRunner, {
            run: (input) =>
              input.args.includes("--others") && !input.args.includes("--ignored")
                ? f.fs
                    .writeFileString(f.ignoreFile, "")
                    .pipe(Effect.orDie, Effect.andThen(f.runner.run(input)))
                : f.runner.run(input),
          }),
        );
        expect(scan.files.map(({ path }) => path)).not.toContain(f.ignored);
      }),
  );
  it.effect("honors Git environment ignore settings for present and checkpoint-only files", () =>
    Effect.gen(function* () {
      const f = yield* fixture;
      const excludes = f.path.join(f.root, "global excludes");
      const unrelatedConfig = f.path.join(f.root, "unrelated config");
      const present = ".env.environment";
      const absent = ".env.checkpoint-only";
      const decomposedDirectory = "cafe\u0301";
      const ignoredUnicodeFile = `${decomposedDirectory}/local.secret`;
      yield* f.git(["config", "core.ignoreCase", "false"]);
      yield* f.git(["config", "core.precomposeUnicode", "true"]);
      yield* f.fs.writeFileString(excludes, `${present.toUpperCase()}\n${absent.toUpperCase()}\n`);
      yield* f.fs.writeFileString(unrelatedConfig, "");
      yield* f.fs.writeFileString(f.path.join(f.checkout, present), "LOCAL=1\n");
      yield* f.fs.makeDirectory(f.path.join(f.checkout, decomposedDirectory));
      yield* f.fs.writeFileString(f.path.join(f.checkout, ignoredUnicodeFile), "local data\n");
      yield* f.fs.writeFileString(f.ignoreFile, `${f.ignored}\n/${ignoredUnicodeFile}\n`);
      yield* Effect.gen(function* () {
        expect((yield* listPrivateVmEnvironmentFiles(f.checkout)).files).toContain(present);
        const files = (yield* scanWorkspaceFiles(f.checkout, true, [])).files.map(
          ({ path }) => path,
        );
        expect(files).not.toContain(present);
        expect(files).not.toContain(ignoredUnicodeFile);
        expect(
          yield* findIgnoredPrivateVmEnvironmentFiles(f.checkout, [absent, ".env.unignored"]),
        ).toEqual(new Set([absent]));
      }).pipe(
        Effect.provideService(ProcessRunner, {
          run: (input) => {
            if (!input.args.includes("config")) return f.runner.run(input);
            expect(input.env?.GIT_CONFIG_COUNT).toBe(process.env.GIT_CONFIG_COUNT);
            return f.runner.run({
              ...input,
              env: {
                GIT_CONFIG: unrelatedConfig,
                ...input.env,
                GIT_CONFIG_COUNT: "3",
                GIT_CONFIG_KEY_0: "core.excludesFile",
                GIT_CONFIG_VALUE_0: excludes,
                GIT_CONFIG_KEY_1: "core.ignoreCase",
                GIT_CONFIG_VALUE_1: "true",
                GIT_CONFIG_KEY_2: "core.precomposeUnicode",
                GIT_CONFIG_VALUE_2: "false",
              },
            });
          },
        }),
      );
    }),
  );
  it.effect(
    "does not promote an ignored file under a case-distinct tracked checkout directory",
    () =>
      Effect.gen(function* () {
        const f = yield* fixture;
        const upper = f.path.join(f.checkout, "Upper");
        const lower = f.path.join(f.checkout, "upper");
        yield* f.fs.makeDirectory(upper);
        if (yield* f.fs.exists(lower)) return;
        yield* f.fs.writeFileString(f.path.join(upper, "secret.txt"), "previously tracked\n");
        yield* f.git(["add", "--", "Upper/secret.txt"]);
        yield* f.fs.remove(upper, { recursive: true });
        yield* f.fs.makeDirectory(lower);
        yield* f.fs.writeFileString(f.path.join(lower, "keep.txt"), "unignored\n");
        yield* f.fs.writeFileString(f.path.join(lower, "secret.txt"), "ignored\n");
        yield* f.fs.writeFileString(f.ignoreFile, "/upper/secret.txt\n");
        expect(
          (yield* scanWorkspaceFiles(f.checkout, true, [])).files.map(({ path }) => path),
        ).toEqual([".env.local", ".gitignore", "upper", "upper/keep.txt"]);
      }),
  );
});

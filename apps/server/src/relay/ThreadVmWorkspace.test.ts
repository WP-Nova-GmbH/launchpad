import * as NodeCrypto from "node:crypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import { WorkflowReviewGitDirectory } from "../vcs/WorkflowReviewGitDirectory.ts";
import { VmCoordinatorProcess } from "../vmWorkloadCommand.ts";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as ChildProcessSpawner from "effect/unstable/process/ChildProcessSpawner";
import { SecretStorePersistError, ServerSecretStore } from "../auth/ServerSecretStore.ts";
import { ServerEnvironmentIdentity } from "../environment/ServerEnvironment.ts";
import {
  make,
  ProcessRunner,
  type ProcessRunInput,
  type ProcessRunOutput,
} from "../processRunner.ts";
import { THREAD_VM_IDENTITY_SECRET } from "./ThreadVmEnrollment.ts";
import { downloadThreadVmRepositoryUpload } from "./ThreadVmRepositoryUpload.ts";
import {
  prepareThreadVmWorkspace,
  readThreadVmCheckoutFailure,
  THREAD_VM_WORKSPACE_SECRET,
  type ThreadVmWorkspaceInput,
} from "./ThreadVmWorkspace.ts";

const encode = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const output = (stdout = "", code = 0): ProcessRunOutput => ({
  stdout,
  stderr: "",
  code: ChildProcessSpawner.ExitCode(code),
  timedOut: false,
  stdoutTruncated: false,
  stderrTruncated: false,
  stdoutInvalidUtf8: false,
  stderrInvalidUtf8: false,
});
const scope = {
  allocationId: "allocation",
  threadId: ThreadId.make("thread"),
  repositoryId: "repository",
  generation: 2,
};
const vm = {
  operationId: "operation",
  scope,
  environmentId: "vm",
  relayUrl: "https://relay.test",
  relayIssuer: "https://relay.test",
  environmentCredential: "narrow-credential",
  cloudMintPublicKey: "key",
};
const fixture = Effect.fnUntraced(function* (
  options: { lfs?: boolean; submodule?: boolean; workflow?: boolean } = {},
) {
  const fs = yield* FileSystem.FileSystem;
  const dir = yield* fs.makeTempDirectoryScoped();
  const source = `${dir}/source`,
    workspace = `${dir}/workspace`,
    bundlePath = `${dir}/repository.bundle`;
  const reviewGitDir = `${dir}/review.git`;
  const runner = yield* make();
  yield* fs.makeDirectory(source);
  const git = (args: ReadonlyArray<string>) =>
    runner
      .run({ command: "git", args, cwd: source })
      .pipe(Effect.tap((r) => Effect.sync(() => assert.equal(r.code, 0, r.stderr))));
  yield* git(["init", "-b", "main"]);
  yield* git(["config", "user.name", "VM Test"]);
  yield* git(["config", "user.email", "vm@example.test"]);
  yield* fs.writeFileString(`${source}/README.md`, "uploaded commit\n");
  yield* fs.writeFileString(
    `${source}/t3.json`,
    encode({
      scripts: [
        {
          name: "Setup",
          command: "echo unsafe-early-setup >> setup-count",
          runOnWorktreeCreate: true,
        },
      ],
    }),
  );
  if (options.lfs)
    yield* fs.writeFileString(
      `${source}/.gitattributes`,
      "README.md filter=lfs diff=lfs merge=lfs -text\n",
    );
  yield* git(["add", "."]);
  yield* git(["-c", "commit.gpgsign=false", "commit", "-m", "upload"]);
  if (options.submodule) {
    const commit = (yield* git(["rev-parse", "HEAD"])).stdout.trim();
    yield* git(["update-index", "--add", "--cacheinfo", `160000,${commit},dependency`]);
    yield* git(["-c", "commit.gpgsign=false", "commit", "-m", "gitlink"]);
  }
  const revision = (yield* git(["rev-parse", "HEAD"])).stdout.trim();
  yield* git(["update-ref", "refs/t3/transfer/head", revision]);
  yield* git(["bundle", "create", bundlePath, "refs/t3/transfer/head"]);
  const bytes = yield* fs.readFile(bundlePath),
    sha256 = NodeCrypto.createHash("sha256").update(bytes).digest("hex");
  yield* fs.writeFileString(`${source}/README.md`, "later local changes\n");
  yield* git(["add", "."]);
  yield* git(["-c", "commit.gpgsign=false", "commit", "-m", "later"]);
  const input: ThreadVmWorkspaceInput = {
    operationId: vm.operationId,
    scope: options.workflow ? { ...scope, generation: 1 } : scope,
    canonicalKey: "github.com/acme/project",
    branch: options.workflow ? "t3-job/job-1" : "main",
    revision,
  };
  const values = new Map<string, Uint8Array>([
    [THREAD_VM_IDENTITY_SECRET, new TextEncoder().encode(encode({ ...vm, scope: input.scope }))],
  ]);
  const calls: Array<ProcessRunInput & { trusted: boolean }> = [];
  let loginCode = 0,
    truncateTree = false,
    fetchWait = Effect.void;
  const fetchEntered = yield* Deferred.make<void>();
  const provide = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    effect.pipe(
      Effect.provideService(
        WorkflowReviewGitDirectory,
        options.workflow ? reviewGitDir : undefined,
      ),
      Effect.provideService(ServerSecretStore, {
        get: (name) => Effect.sync(() => Option.fromNullishOr(values.get(name))),
        set: (name, value) =>
          Effect.sync(() => {
            values.set(name, value);
          }),
        create: (name, value) =>
          Effect.suspend(() => {
            if (values.has(name))
              return Effect.fail(
                new SecretStorePersistError({ resource: name, cause: "already exists" }),
              );
            values.set(name, value);
            return Effect.void;
          }),
        remove: () => Effect.die("must not remove setup state"),
        getOrCreateRandom: () => Effect.die("must not create an identity"),
      }),
      Effect.provideService(ServerEnvironmentIdentity, {
        getEnvironmentId: Effect.succeed(EnvironmentId.make("vm")),
      }),
      Effect.provideService(ProcessRunner, {
        run: (request) =>
          Effect.gen(function* () {
            calls.push({ ...request, trusted: yield* VmCoordinatorProcess });
            if (request.command === "/opt/launchpad/bin/launchpad-workload-exec") {
              yield* fs.makeDirectory(workspace);
              return output();
            }
            if (request.command === "codex")
              return output("", request.args[0] === "login" ? loginCode : 0);
            if (request.args.includes("fetch")) {
              yield* Deferred.succeed(fetchEntered, undefined);
              yield* fetchWait;
              if (request.env?.GIT_CONFIG_VALUE_0?.startsWith("Authorization:"))
                return yield* runner.run({
                  ...request,
                  args: request.args.map((argument) =>
                    argument === "https://github.com/acme/project.git" ? source : argument,
                  ),
                });
            }
            if (truncateTree && request.args.includes("ls-tree"))
              return { ...output("100644 blob hidden README.md"), stdoutTruncated: true };
            return yield* runner.run(request);
          }),
      }),
    );
  const repository = { bundlePath, objectFormat: "sha1" as const, sha256 };
  const upload = {
    operationId: NodeCrypto.randomUUID(),
    threadId: scope.threadId,
    sourceEnvironmentId: EnvironmentId.make("source"),
    generation: 1,
    branch: "main",
    revision,
    objectFormat: "sha1" as const,
    bundle: {
      sha256,
      sizeBytes: bytes.length,
      chunks: [{ artifactId: NodeCrypto.randomUUID(), sha256, sizeBytes: bytes.length }],
    },
  };
  const run = (request = input) =>
    prepareThreadVmWorkspace(request, workspace, "reset", repository).pipe(provide);
  return {
    fs,
    dir,
    workspace,
    input,
    values,
    calls,
    provide,
    repository,
    upload,
    bytes,
    run,
    fetchEntered,
    setLoginCode: (value: number) => {
      loginCode = value;
    },
    setTruncateTree: () => {
      truncateTree = true;
    },
    setFetchWait: (value: Effect.Effect<void>) => {
      fetchWait = value;
    },
  };
});
const test = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(Effect.scoped, Effect.provide(NodeServices.layer));
const thinBundle = Effect.fnUntraced(function* (
  f: Effect.Success<ReturnType<typeof fixture>>,
  newCommit: boolean,
) {
  const runner = yield* make();
  const git = (args: ReadonlyArray<string>) =>
    runner
      .run({ command: "git", args, cwd: `${f.dir}/source` })
      .pipe(Effect.map((result) => result.stdout.trim()));
  const base = yield* git(["rev-parse", "HEAD"]);
  if (newCommit) {
    yield* f.fs.writeFileString(`${f.dir}/source/README.md`, "only in the bundle\n");
    yield* git(["-c", "commit.gpgsign=false", "commit", "-am", "unpushed"]);
  }
  const revision = yield* git(["rev-parse", "HEAD"]);
  const index = yield* git(["commit-tree", "HEAD^{tree}", "-p", "HEAD", "-m", "index"]);
  yield* git(["update-ref", "refs/t3/transfer/head", revision]);
  yield* git(["update-ref", "refs/t3/transfer/index", index]);
  const bundlePath = `${f.dir}/thin-${newCommit}.bundle`;
  yield* git([
    "bundle",
    "create",
    bundlePath,
    "refs/t3/transfer/head",
    "refs/t3/transfer/index",
    `^${base}`,
  ]);
  const sha256 = NodeCrypto.createHash("sha256")
    .update(yield* f.fs.readFile(bundlePath))
    .digest("hex");
  return {
    input: { ...f.input, revision },
    repository: { bundlePath, objectFormat: "sha1" as const, sha256 },
    base,
  };
});

it.effect("fetches only the frozen workflow commit and confines the Git credential to fetch", () =>
  test(
    Effect.gen(function* () {
      const f = yield* fixture({ workflow: true });
      const token = "bootstrap-test-token";
      const run = prepareThreadVmWorkspace(
        f.input,
        f.workspace,
        "initial",
        undefined,
        Redacted.make(token),
      ).pipe(f.provide);
      assert.equal((yield* run).state, "ready");
      assert.equal(yield* f.fs.readFileString(`${f.workspace}/README.md`), "uploaded commit\n");
      assert.equal(
        yield* f.fs.readFileString(`${f.workspace}/.git/HEAD`),
        `ref: refs/heads/${f.input.branch}\n`,
      );
      assert.equal(
        (yield* f.fs.readFileString(`${f.workspace}/.git/refs/t3/transfer/head`)).trim(),
        f.input.revision,
      );
      assert.notInclude(yield* f.fs.readFileString(`${f.workspace}/.git/config`), token);
      assert.notInclude(new TextDecoder().decode(f.values.get(THREAD_VM_WORKSPACE_SECRET)), token);
      const authorized = f.calls.filter((call) =>
        call.env?.GIT_CONFIG_VALUE_0?.startsWith("Authorization:"),
      );
      assert.lengthOf(authorized, 1);
      assert.isTrue(authorized[0]?.trusted);
      assert.notInclude(authorized[0]?.args ?? [], f.workspace);
      assert.include(authorized[0]?.args ?? [], f.input.revision);
      assert.isFalse(f.calls.some((call) => call.args.some((arg) => arg.includes(token))));
      yield* run;
      assert.lengthOf(
        f.calls.filter((call) => call.args.includes("fetch")),
        2,
      );
    }),
  ),
);

it.effect("recovers only a definitive failure for the exact saved workflow checkout", () =>
  test(
    Effect.gen(function* () {
      const f = yield* fixture({ workflow: true, submodule: true });
      const paths = {
        secretsDir: `${f.dir}/secrets`,
        environmentIdPath: `${f.dir}/environment-id`,
      };
      const request = { environmentId: EnvironmentId.make("vm"), workspace: f.input };
      const probe = (input = request) => readThreadVmCheckoutFailure(input, paths, f.workspace);
      assert.isNull(yield* probe());
      assert.isFalse(yield* f.fs.exists(paths.secretsDir));
      assert.isFalse(yield* f.fs.exists(paths.environmentIdPath));

      const result = yield* prepareThreadVmWorkspace(
        f.input,
        f.workspace,
        "initial",
        undefined,
        Redacted.make("test-token"),
      ).pipe(f.provide, Effect.flip);
      assert.equal(result.code, "unsupported_git_dependencies");
      const callCount = f.calls.length;
      const workspaceRecord = f.values.get(THREAD_VM_WORKSPACE_SECRET)!;
      const workspaceFile = `${paths.secretsDir}/${THREAD_VM_WORKSPACE_SECRET}.bin`;
      yield* f.fs.makeDirectory(paths.secretsDir);
      yield* f.fs.writeFileString(paths.environmentIdPath, "vm\n");
      yield* f.fs.writeFile(
        `${paths.secretsDir}/${THREAD_VM_IDENTITY_SECRET}.bin`,
        f.values.get(THREAD_VM_IDENTITY_SECRET)!,
      );
      yield* f.fs.writeFile(workspaceFile, workspaceRecord);
      assert.equal(yield* probe(), result.code);
      assert.isNull(yield* probe({ ...request, environmentId: EnvironmentId.make("other") }));
      assert.isNull(
        yield* probe({ ...request, workspace: { ...f.input, revision: "b".repeat(40) } }),
      );
      assert.isNull(yield* readThreadVmCheckoutFailure(request, paths, `${f.workspace}-other`));
      yield* f.fs.writeFileString(paths.environmentIdPath, "other\n");
      assert.isNull(yield* probe());
      yield* f.fs.writeFileString(paths.environmentIdPath, "vm\n");

      const record = new TextDecoder().decode(workspaceRecord);
      for (const invalid of [
        record.replace('"state":"failed"', '"state":"started"'),
        record.replace('"state":"failed"', '"state":"ready"'),
        record.replace('"purpose":"initial"', '"purpose":"reset"'),
        record.replace(
          '"errorCode":"unsupported_git_dependencies"',
          '"errorCode":"setup_unconfirmed"',
        ),
        "{",
      ]) {
        yield* f.fs.writeFileString(workspaceFile, invalid);
        assert.isNull(yield* probe());
      }
      assert.lengthOf(f.calls, callCount);
    }),
  ),
);

describe("uploaded VM reset workspace", () => {
  it.effect(
    "returns to the uploaded commit without cloning, credentials, a remote or early setup",
    () =>
      test(
        Effect.gen(function* () {
          const f = yield* fixture();
          const repository = yield* downloadThreadVmRepositoryUpload({
            repository: f.upload,
            threadId: scope.threadId,
            scratchRoot: f.dir,
            readArtifact: () => Effect.succeed(Stream.fromIterable([f.bytes])),
          });
          const ready = yield* prepareThreadVmWorkspace(
            f.input,
            f.workspace,
            "reset",
            repository,
          ).pipe(f.provide);
          assert.equal(ready.state, "ready");
          assert.equal(yield* f.fs.readFileString(`${f.workspace}/README.md`), "uploaded commit\n");
          assert.equal(yield* f.fs.exists(`${f.workspace}/setup-count`), false);
          assert.equal(
            f.calls.filter((c) => c.command === "bash" || c.args.includes("clone")).length,
            0,
          );
          assert.isFalse(
            f.calls.some(
              (c) => c.args.some((a) => a.includes("https://")) || Boolean(c.env?.GH_TOKEN),
            ),
          );
          assert.notInclude(yield* f.fs.readFileString(`${f.workspace}/.git/config`), "[remote");
          const count = f.calls.length;
          assert.deepEqual(
            yield* prepareThreadVmWorkspace(f.input, f.workspace, "reset", repository).pipe(
              f.provide,
            ),
            ready,
          );
          assert.equal(f.calls.length, count);
        }),
      ),
  );
  it.effect(
    "rejects direct setup and reset without an uploaded bundle before spawning anything",
    () =>
      test(
        Effect.gen(function* () {
          const f = yield* fixture();
          for (const purpose of ["initial", "reset"] as const) {
            const request = {
              ...f.input,
              scope: { ...scope, generation: purpose === "initial" ? 1 : 2 },
            };
            f.values.set(
              THREAD_VM_IDENTITY_SECRET,
              new TextEncoder().encode(encode({ ...vm, scope: request.scope })),
            );
            assert.equal(
              (yield* prepareThreadVmWorkspace(request, f.workspace, purpose).pipe(
                f.provide,
                Effect.flip,
              )).code,
              "repository_unavailable",
            );
          }
          assert.lengthOf(f.calls, 0);
          assert.isFalse(f.values.has(THREAD_VM_WORKSPACE_SECRET));
        }),
      ),
  );
  it.effect("retains a failed partial checkout instead of retrying or overwriting it", () =>
    test(
      Effect.gen(function* () {
        const f = yield* fixture();
        const request = { ...f.input, revision: "a".repeat(40) };
        assert.equal((yield* f.run(request).pipe(Effect.flip)).code, "repository_unavailable");
        yield* f.fs.writeFileString(`${f.workspace}/keep`, "existing work");
        assert.equal((yield* f.run(request).pipe(Effect.flip)).code, "setup_unconfirmed");
        assert.equal(yield* f.fs.readFileString(`${f.workspace}/keep`), "existing work");
      }),
    ),
  );
  it.effect("retains uncertainty after an interrupted local-bundle import", () =>
    test(
      Effect.gen(function* () {
        const f = yield* fixture(),
          release = yield* Deferred.make<void>();
        f.setFetchWait(Deferred.await(release));
        const fiber = yield* f.run().pipe(Effect.forkChild);
        yield* Deferred.await(f.fetchEntered);
        yield* Fiber.interrupt(fiber);
        assert.equal((yield* f.run().pipe(Effect.flip)).code, "setup_unconfirmed");
        assert.lengthOf(
          f.calls.filter((c) => c.args.includes("fetch")),
          1,
        );
      }),
    ),
  );
  it.effect("admits at most one concurrent local-bundle import", () =>
    test(
      Effect.gen(function* () {
        const f = yield* fixture();
        const results = yield* Effect.all(
          Array.from({ length: 4 }, () => f.run().pipe(Effect.exit)),
          { concurrency: "unbounded" },
        );
        assert.isAtLeast(results.filter(Exit.isSuccess).length, 1);
        assert.lengthOf(
          f.calls.filter((c) => c.args.includes("fetch")),
          1,
        );
      }),
    ),
  );
  it.effect("restores the uploaded commit before provider sign-in", () =>
    test(
      Effect.gen(function* () {
        const f = yield* fixture();
        f.setLoginCode(1);
        const ready = yield* f.run();
        assert.equal(ready.state, "ready");
        assert.equal(yield* f.fs.readFileString(`${f.workspace}/README.md`), "uploaded commit\n");
        assert.isFalse(
          f.calls.some((call) => call.command === "codex" && call.args[0] === "login"),
        );
      }),
    ),
  );
  it.effect("rejects stale identity and existing work", () =>
    test(
      Effect.gen(function* () {
        const f = yield* fixture();
        assert.equal(
          (yield* f
            .run({ ...f.input, scope: { ...scope, threadId: ThreadId.make("other") } })
            .pipe(Effect.flip)).code,
          "identity_changed",
        );
        yield* f.fs.makeDirectory(f.workspace);
        yield* f.fs.writeFileString(`${f.workspace}/keep`, "work");
        assert.equal((yield* f.run().pipe(Effect.flip)).code, "workspace_not_empty");
        assert.equal(yield* f.fs.readFileString(`${f.workspace}/keep`), "work");
        assert.isFalse(f.values.has(THREAD_VM_WORKSPACE_SECRET));
      }),
    ),
  );
  it.effect("rejects unsupported submodules, LFS and incomplete Git inspection", () =>
    test(
      Effect.gen(function* () {
        for (const options of [{ submodule: true }, { lfs: true }, {}]) {
          const f = yield* fixture(options);
          if (Object.keys(options).length === 0) f.setTruncateTree();
          assert.equal(
            (yield* f.run().pipe(Effect.flip)).code,
            Object.keys(options).length === 0
              ? "repository_unavailable"
              : "unsupported_git_dependencies",
          );
        }
      }),
    ),
  );
  it.effect("fetches the history a thin bundle left on GitHub before returning to it", () =>
    test(
      Effect.gen(function* () {
        for (const newCommit of [true, false]) {
          const f = yield* fixture();
          const thin = yield* thinBundle(f, newCommit);
          const token = "reset-read-token";
          const ready = yield* prepareThreadVmWorkspace(thin.input, f.workspace, "reset", {
            ...thin.repository,
            base: { commit: thin.base, token: Redacted.make(token) },
          }).pipe(f.provide);
          assert.equal(ready.state, "ready");
          assert.equal(
            yield* f.fs.readFileString(`${f.workspace}/README.md`),
            newCommit ? "only in the bundle\n" : "later local changes\n",
          );
          assert.equal(
            yield* f.fs.readFileString(`${f.workspace}/.git/HEAD`),
            "ref: refs/heads/main\n",
          );
          assert.equal(
            (yield* f.fs.readFileString(`${f.workspace}/.git/refs/heads/main`)).trim(),
            thin.input.revision,
          );
          const authorized = f.calls.filter((call) =>
            call.env?.GIT_CONFIG_VALUE_0?.startsWith("Authorization:"),
          );
          assert.lengthOf(authorized, 1);
          assert.include(authorized[0]?.args ?? [], thin.base);
          assert.notInclude(yield* f.fs.readFileString(`${f.workspace}/.git/config`), token);
          assert.notInclude(
            new TextDecoder().decode(f.values.get(THREAD_VM_WORKSPACE_SECRET)),
            token,
          );
          assert.isFalse(f.calls.some((call) => call.args.some((arg) => arg.includes(token))));
        }
      }),
    ),
  );
  it.effect("refuses a thin reset it cannot complete from GitHub", () =>
    test(
      Effect.gen(function* () {
        const f = yield* fixture();
        const thin = yield* thinBundle(f, true);
        const base = { commit: thin.base, token: Redacted.make("reset-read-token") };
        const reset = (input = thin.input, repository = { ...thin.repository, base }) =>
          prepareThreadVmWorkspace(input, f.workspace, "reset", repository).pipe(
            f.provide,
            Effect.flip,
          );
        assert.equal(
          (yield* reset({ ...thin.input, canonicalKey: "gitlab.com/acme/project" })).code,
          "repository_unavailable",
        );
        assert.lengthOf(f.calls, 0);
        assert.equal(
          (yield* reset(thin.input, {
            ...thin.repository,
            base: { ...base, commit: "c".repeat(40) },
          })).code,
          "repository_unavailable",
        );
        for (const newCommit of [true, false]) {
          const g = yield* fixture();
          const other = yield* thinBundle(g, newCommit);
          assert.equal(
            (yield* prepareThreadVmWorkspace(
              other.input,
              g.workspace,
              "reset",
              other.repository,
            ).pipe(g.provide, Effect.flip)).code,
            "repository_unavailable",
          );
        }
      }),
    ),
  );
  it.effect("rejects corrupt, oversized, duplicated or cross-thread upload chunks", () =>
    test(
      Effect.gen(function* () {
        const f = yield* fixture();
        for (const repository of [
          { ...f.upload, threadId: ThreadId.make("other") },
          { ...f.upload, bundle: { ...f.upload.bundle, sha256: "a".repeat(64) } },
          {
            ...f.upload,
            bundle: {
              ...f.upload.bundle,
              chunks: [...f.upload.bundle.chunks, ...f.upload.bundle.chunks],
            },
          },
          { ...f.upload, bundle: { ...f.upload.bundle, sizeBytes: 64 * 1024 ** 3 + 1 } },
        ]) {
          yield* downloadThreadVmRepositoryUpload({
            repository,
            threadId: scope.threadId,
            scratchRoot: f.dir,
            readArtifact: () => Effect.succeed(Stream.fromIterable([f.bytes])),
          }).pipe(Effect.flip);
        }
        assert.isFalse(yield* f.fs.exists(f.workspace));
      }),
    ),
  );
});

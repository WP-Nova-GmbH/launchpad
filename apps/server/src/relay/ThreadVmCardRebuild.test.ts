import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import { SecretStorePersistError, ServerSecretStore } from "../auth/ServerSecretStore.ts";
import { ServerEnvironmentIdentity } from "../environment/ServerEnvironment.ts";
import { make, ProcessRunner, type ProcessRunInput } from "../processRunner.ts";
import { WorkflowReviewGitDirectory } from "../vcs/WorkflowReviewGitDirectory.ts";
import { CARD_PUBLISHED_HEAD_REF } from "./ThreadVmCardRebuild.ts";
import { THREAD_VM_IDENTITY_SECRET } from "./ThreadVmEnrollment.ts";
import { prepareThreadVmWorkspace, THREAD_VM_WORKSPACE_SECRET } from "./ThreadVmWorkspace.ts";

const encode = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const remote = "https://github.com/acme/project.git";
const scope = {
  allocationId: "allocation",
  threadId: ThreadId.make("workflow:card-1"),
  repositoryId: "repository",
  generation: 1,
};

const gitAt =
  (runner: ProcessRunner["Service"]) =>
  (cwd: string, args: ReadonlyArray<string>, env?: NodeJS.ProcessEnv, stdin?: string) =>
    runner
      .run({ command: "git", args, cwd, ...(env ? { env } : {}), ...(stdin ? { stdin } : {}) })
      .pipe(
        Effect.tap((result) => Effect.sync(() => assert.equal(result.code, 0, result.stderr))),
        Effect.map((result) => result.stdout.trim()),
      );

const sourceRepository = Effect.fnUntraced(function* (
  gitIn: ReturnType<typeof gitAt>,
  source: string,
  options: { readonly published: boolean },
) {
  const fs = yield* FileSystem.FileSystem;
  yield* fs.makeDirectory(source);
  const git = (args: ReadonlyArray<string>) => gitIn(source, args);
  const commit = (message: string) =>
    git(["add", "-A"]).pipe(
      Effect.andThen(git(["-c", "commit.gpgsign=false", "commit", "-q", "-m", message])),
      Effect.andThen(git(["rev-parse", "HEAD"])),
    );
  yield* git(["init", "-q", "-b", "main"]);
  yield* git(["config", "user.name", "VM Test"]);
  yield* git(["config", "user.email", "vm@example.test"]);
  yield* fs.writeFileString(`${source}/README.md`, "base\nshared line\n");
  yield* fs.writeFileString(`${source}/obsolete.txt`, "remove me\n");
  const base = yield* commit("base");
  yield* fs.writeFileString(`${source}/README.md`, "base\nshared line\nresult line\n");
  yield* fs.remove(`${source}/obsolete.txt`);
  yield* fs.makeDirectory(`${source}/src`);
  yield* fs.writeFileString(`${source}/src/feature.ts`, "export const feature = 1;\n");
  const result = yield* commit("result");
  const resultTree = yield* git(["rev-parse", `${result}^{tree}`]);
  const patch = yield* git(["diff", "--no-color", "--no-ext-diff", base, result]);
  if (options.published) yield* git(["branch", "launchpad/card-1", result]);
  yield* git(["checkout", "-q", "--detach", base]);
  return { base, result, resultTree, patch: `${patch}\n` };
});

const vmIdentitySecrets = () =>
  new Map<string, Uint8Array>([
    [
      THREAD_VM_IDENTITY_SECRET,
      new TextEncoder().encode(
        encode({
          operationId: "operation",
          scope,
          environmentId: "vm",
          relayUrl: "https://relay.test",
          relayIssuer: "https://relay.test",
          environmentCredential: "credential",
          cloudMintPublicKey: "key",
        }),
      ),
    ],
  ]);

const vmServices =
  (vm: {
    readonly fs: FileSystem.FileSystem;
    readonly runner: ProcessRunner["Service"];
    readonly values: Map<string, Uint8Array>;
    readonly calls: Array<ProcessRunInput>;
    readonly source: string;
    readonly workspace: string;
    readonly reviewGitDir: string;
  }) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    effect.pipe(
      Effect.provideService(WorkflowReviewGitDirectory, vm.reviewGitDir),
      Effect.provideService(ServerSecretStore, {
        get: (name) => Effect.sync(() => Option.fromNullishOr(vm.values.get(name))),
        set: (name, value) =>
          Effect.sync(() => {
            vm.values.set(name, value);
          }),
        create: (name, value) =>
          vm.values.has(name)
            ? Effect.fail(new SecretStorePersistError({ resource: name, cause: "exists" }))
            : Effect.sync(() => {
                vm.values.set(name, value);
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
            vm.calls.push(request);
            if (request.command === "/opt/launchpad/bin/launchpad-workload-exec") {
              yield* vm.fs.makeDirectory(vm.workspace);
              return yield* vm.runner.run({ command: "true", args: [] });
            }
            return yield* vm.runner.run(
              request.env?.GIT_CONFIG_VALUE_0?.startsWith("Authorization:")
                ? {
                    ...request,
                    args: request.args.map((arg) => (arg === remote ? vm.source : arg)),
                  }
                : request,
            );
          }),
      }),
    );

const fixture = Effect.fnUntraced(function* (options: { readonly published: boolean }) {
  const fs = yield* FileSystem.FileSystem;
  const dir = yield* fs.makeTempDirectoryScoped();
  const source = `${dir}/source`,
    workspace = `${dir}/workspace`,
    reviewGitDir = `${dir}/review.git`;
  const runner = yield* make();
  const gitIn = gitAt(runner);
  const repository = yield* sourceRepository(gitIn, source, options);
  const values = vmIdentitySecrets();
  const calls: Array<ProcessRunInput> = [];
  const provide = vmServices({ fs, runner, values, calls, source, workspace, reviewGitDir });
  const input = {
    operationId: "operation",
    scope,
    canonicalKey: "github.com/acme/project",
    branch: "launchpad/card-1",
    revision: repository.base,
  };
  const prepare = (rebuild: { readonly patch: string | null } | undefined) =>
    prepareThreadVmWorkspace(input, workspace, "initial", undefined, Redacted.make("test-token"), {
      rebuild,
    }).pipe(provide);
  const workingTree = Effect.gen(function* () {
    const env = { ...process.env, GIT_INDEX_FILE: `${dir}/inspect.index` };
    yield* gitIn(workspace, ["add", "-A"], env);
    return yield* gitIn(workspace, ["write-tree"], env);
  });
  return {
    fs,
    ...repository,
    workspace,
    values,
    calls,
    prepare,
    workingTree,
    workspaceGit: (args: ReadonlyArray<string>, stdin?: string) =>
      gitIn(workspace, args, undefined, stdin),
    reviewGit: (args: ReadonlyArray<string>, stdin?: string) =>
      runner.run({
        command: "git",
        args: ["--git-dir", reviewGitDir, ...args],
        ...(stdin ? { stdin } : {}),
      }),
  };
});
const test = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(Effect.scoped, Effect.provide(NodeServices.layer));

describe("card VM rebuild", () => {
  it.effect("restores the latest saved result as uncommitted changes on the card branch", () =>
    test(
      Effect.gen(function* () {
        const f = yield* fixture({ published: true });
        const ready = yield* f.prepare({ patch: f.patch });
        assert.equal(ready.state, "ready");
        assert.equal(yield* f.workingTree, f.resultTree);
        assert.equal(
          yield* f.fs.readFileString(`${f.workspace}/.git/HEAD`),
          "ref: refs/heads/launchpad/card-1\n",
        );
        assert.equal(yield* f.workspaceGit(["rev-parse", "HEAD"]), f.base);
        const published = yield* f.reviewGit(["rev-parse", "--verify", CARD_PUBLISHED_HEAD_REF]);
        assert.equal(published.stdout.trim(), f.result);
        const count = f.calls.length;
        assert.deepEqual(yield* f.prepare({ patch: f.patch }), ready);
        assert.lengthOf(f.calls, count);
        assert.equal(
          (yield* f.prepare({ patch: null }).pipe(Effect.flip)).code,
          "identity_changed",
        );
      }),
    ),
  );

  it.effect("restores a large saved patch once and verifies its contents after replay", () =>
    test(
      Effect.gen(function* () {
        const f = yield* fixture({ published: false });
        const content = "x".repeat(5_000_000);
        const patch = [
          "diff --git a/large.txt b/large.txt",
          "new file mode 100644",
          "--- /dev/null",
          "+++ b/large.txt",
          "@@ -0,0 +1 @@",
          "+" + content,
          "",
        ].join("\n");
        const ready = yield* f.prepare({ patch });
        const count = f.calls.length;
        assert.deepEqual(yield* f.prepare({ patch }), ready);
        assert.lengthOf(f.calls, count);
        assert.isTrue((yield* f.fs.readFileString(`${f.workspace}/large.txt`)) === content + "\n");
        assert.equal(
          (yield* f.prepare({ patch: f.patch }).pipe(Effect.flip)).code,
          "identity_changed",
        );
      }),
    ),
  );

  it.effect("rebuilds from the base commit alone when no saved result is available", () =>
    test(
      Effect.gen(function* () {
        const f = yield* fixture({ published: false });
        assert.equal((yield* f.prepare({ patch: null })).state, "ready");
        assert.equal(yield* f.workspaceGit(["status", "--porcelain"]), "");
        assert.equal(yield* f.workspaceGit(["rev-parse", "HEAD"]), f.base);
        const published = yield* f.reviewGit(["rev-parse", "--verify", CARD_PUBLISHED_HEAD_REF]);
        assert.notEqual(published.code, 0);
      }),
    ),
  );

  it.effect("fails setup when the saved result no longer applies to the base commit", () =>
    test(
      Effect.gen(function* () {
        const f = yield* fixture({ published: false });
        const stale = f.patch.replace(" shared line", " a line that never existed");
        assert.equal((yield* f.prepare({ patch: stale }).pipe(Effect.flip)).code, "setup_failed");
        const record = new TextDecoder().decode(f.values.get(THREAD_VM_WORKSPACE_SECRET));
        assert.include(record, '"state":"failed"');
        assert.include(record, '"errorCode":"setup_failed"');
        assert.equal(
          (yield* f.prepare({ patch: stale }).pipe(Effect.flip)).code,
          "setup_unconfirmed",
        );
      }),
    ),
  );
});

const pushOnPublishedHead = Effect.fnUntraced(function* (
  f: Effect.Success<ReturnType<typeof fixture>>,
) {
  yield* f.fs.writeFileString(`${f.workspace}/next.ts`, "export const next = 2;\n");
  const tree = yield* f.workingTree;
  const identity = "Launchpad <launchpad@users.noreply.github.com> 0 +0000";
  const raw = `tree ${tree}\nparent ${f.result}\nauthor ${identity}\ncommitter ${identity}\n\nNext stage\n`;
  const pushed = (yield* f.reviewGit(["hash-object", "-t", "commit", "--stdin"], raw)).stdout;
  const branch = "refs/heads/launchpad/card-1";
  const stored = yield* f.workspaceGit(["hash-object", "-w", "-t", "commit", "--stdin"], raw);
  assert.equal(stored, pushed.trim());
  yield* f.workspaceGit(["update-ref", "--no-deref", branch, stored, f.base]);
  assert.deepEqual((yield* f.workspaceGit(["log", "--format=%H", branch])).split("\n"), [
    stored,
    f.result,
    f.base,
  ]);
  yield* f.workspaceGit(["fsck", "--full", "--strict", "--no-reflogs"]);
});

describe("card VM with a published branch", () => {
  it.effect("keeps the published head so the next push's catch-up commit has its parent", () =>
    test(
      Effect.gen(function* () {
        const f = yield* fixture({ published: true });
        yield* f.prepare({ patch: f.patch });
        yield* pushOnPublishedHead(f);
      }),
    ),
  );

  it.effect("keeps the published head in a fresh VM after a reset, without the old result", () =>
    test(
      Effect.gen(function* () {
        const f = yield* fixture({ published: true });
        yield* f.prepare(undefined);
        assert.isFalse(yield* f.fs.exists(`${f.workspace}/src/feature.ts`));
        yield* pushOnPublishedHead(f);
      }),
    ),
  );
});

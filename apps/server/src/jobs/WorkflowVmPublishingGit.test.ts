import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import { ProcessRunner, layer as ProcessRunnerLayer } from "../processRunner.ts";
import { workflowGitFailureMessage, workflowVmPublishingGit } from "./WorkflowVmPublishingGit.ts";

it.effect("a failed Git command reports what Git said", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: "publishing-git-" });
    const git = workflowVmPublishingGit(yield* ProcessRunner, directory, "example/repository");
    yield* git.git(["init", "--bare", "--template="]);
    const error = yield* Effect.flip(
      git.git(["rev-parse", "--verify", "--end-of-options", `${"0".repeat(40)}^{tree}`]),
    );
    assert.strictEqual(
      error.message,
      "Git could not verify or publish the saved result. Git said: fatal: Needed a single revision",
    );
  }).pipe(Effect.provide(ProcessRunnerLayer.pipe(Layer.provideMerge(NodeServices.layer)))),
);

it("a refused push names GitHub's reason without the credential", () => {
  const token = "ghs_exampletoken";
  const credential = Buffer.from(`x-access-token:${token}`).toString("base64");
  const message = workflowGitFailureMessage(
    {
      stdout: [
        "To https://github.com/example/repository.git",
        `!\t${"a".repeat(40)}:refs/heads/launchpad/card\t[remote rejected] (refusing to allow a GitHub App to create or update workflow \`.github/workflows/ci.yml\` without \`workflows\` permission)`,
        "Done",
        "",
      ].join("\n"),
      stderr: [
        "remote: ",
        `remote: echoed ${token} and ${credential}`,
        "hint: Updates were rejected",
        "error: failed to push some refs to 'https://github.com/example/repository.git'",
        "",
      ].join("\n"),
    },
    token,
  );
  assert.strictEqual(
    message,
    "Git could not verify or publish the saved result. Git said: [remote rejected] (refusing to allow a GitHub App to create or update workflow `.github/workflows/ci.yml` without `workflows` permission) echoed [redacted] and [redacted] error: failed to push some refs to 'https://github.com/example/repository.git'",
  );
});

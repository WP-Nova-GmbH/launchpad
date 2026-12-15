import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { HostProcessPlatform } from "@t3tools/shared/hostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import {
  canonicalClaudeCwd,
  claudeProjectDirName,
  encodeClaudeProjectDir,
} from "./ClaudeProjectDir.ts";

const work = "/private/tmp/claude-spike/work";
const segment = `L${"x".repeat(60)}`;

describe("encodeClaudeProjectDir", () => {
  it("matches the directories Claude Code 2.1.337 created in the spike", () => {
    const cases: ReadonlyArray<readonly [string, string]> = [
      [`${work}/short`, "-private-tmp-claude-spike-work-short"],
      [`${work}/a.b_c d-e`, "-private-tmp-claude-spike-work-a-b-c-d-e"],
      [`${work}/café-日本-ü`.normalize("NFC"), "-private-tmp-claude-spike-work-caf------"],
      [`${work}/rocket-🚀-x`, "-private-tmp-claude-spike-work-rocket----x"],
    ];
    for (const [cwd, expected] of cases) assert.equal(encodeClaudeProjectDir(cwd), expected);
  });

  it("truncates long paths and appends the hash of the unsanitised path", () => {
    const cwd = `${work}/long/${segment}/${segment}/${segment}/tail_segment.with dots`;
    const encoded = encodeClaudeProjectDir(cwd);
    assert.equal(encoded.length, 207);
    assert.equal(
      encoded,
      `-private-tmp-claude-spike-work-long-${segment}-${segment}-${segment.slice(0, 40)}-a1skn1`,
    );
  });

  it("uses a valid project directory override only with a custom config directory", () => {
    const cwd = `${work}/short`;
    const override = { CLAUDE_CODE_PROJECT_DIR_NAME: "custom_proj-1" };
    assert.equal(claudeProjectDirName(cwd, override), "-private-tmp-claude-spike-work-short");
    assert.equal(
      claudeProjectDirName(cwd, { ...override, CLAUDE_CONFIG_DIR: "/config" }),
      "custom_proj-1",
    );
    assert.equal(
      claudeProjectDirName(cwd, {
        CLAUDE_CONFIG_DIR: "/config",
        CLAUDE_CODE_PROJECT_DIR_NAME: "a/b",
      }),
      "-private-tmp-claude-spike-work-short",
    );
  });
});

describe("canonicalClaudeCwd", () => {
  it.effect("resolves links and normalises to NFC on macOS only", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
      const target = path.join(root, "café".normalize("NFD"));
      yield* fs.makeDirectory(target);
      yield* fs.symlink(target, path.join(root, "link"));
      const canonical = (platform: NodeJS.Platform) =>
        canonicalClaudeCwd(path.join(root, "link")).pipe(
          Effect.provideService(HostProcessPlatform, platform),
        );
      const darwin = yield* canonical("darwin");
      const linux = yield* canonical("linux");
      assert.equal(darwin, darwin.normalize("NFC"));
      assert.equal(darwin.startsWith(root), true);
      assert.equal(linux.normalize("NFC"), darwin);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});

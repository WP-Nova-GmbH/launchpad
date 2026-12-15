import * as NodeOS from "node:os";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Path from "effect/Path";

import { ClaudeSettings } from "@t3tools/contracts";
import * as Schema from "effect/Schema";

import {
  claudeSignedOutMessage,
  makeClaudeCapabilitiesCacheKey,
  makeClaudeContinuationGroupKey,
  makeClaudeEnvironment,
  resolveClaudeHomePath,
  resolveClaudeInstanceSettings,
  resolveClaudeProcessEnvironment,
} from "./ClaudeHome.ts";

const decodeClaudeSettings = Schema.decodeUnknownSync(ClaudeSettings);

it.layer(NodeServices.layer)("ClaudeHome", (it) => {
  describe("Claude home resolution", () => {
    it.effect("treats empty, ~/.claude, and the expanded default as the same Claude home", () =>
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const resolved = path.resolve(path.join(NodeOS.homedir(), ".claude"));

        expect(yield* resolveClaudeHomePath({ homePath: "" })).toBe(resolved);
        expect(yield* resolveClaudeHomePath({ homePath: "~/.claude" })).toBe(resolved);
        expect(yield* resolveClaudeHomePath({ homePath: resolved })).toBe(resolved);
        expect(yield* makeClaudeEnvironment({ homePath: "" })).toBe(process.env);

        const key = `claude:home:${resolved}`;
        expect(yield* makeClaudeContinuationGroupKey({ homePath: "" })).toBe(key);
        expect(yield* makeClaudeContinuationGroupKey({ homePath: "~/.claude" })).toBe(key);
        expect(yield* makeClaudeContinuationGroupKey({ homePath: resolved })).toBe(key);
      }),
    );

    it.effect("resolves configured Claude HOME and stamps continuation/cache keys with it", () =>
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const homePath = "~/.claude-work";
        const resolved = path.resolve(NodeOS.homedir(), ".claude-work");

        expect(yield* resolveClaudeHomePath({ homePath })).toBe(resolved);
        expect((yield* makeClaudeEnvironment({ homePath })).CLAUDE_CONFIG_DIR).toBe(resolved);
        expect(yield* makeClaudeContinuationGroupKey({ homePath })).toBe(`claude:home:${resolved}`);
        expect(yield* makeClaudeCapabilitiesCacheKey({ binaryPath: "claude", homePath })).toBe(
          `claude\0${resolved}\0`,
        );
      }),
    );

    it.effect("uses inherited CLAUDE_CONFIG_DIR when homePath is empty", () =>
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const inherited = path.resolve("/tmp/claude-inherited");
        const environment = { CLAUDE_CONFIG_DIR: inherited };

        expect(yield* resolveClaudeHomePath({ homePath: "" }, environment)).toBe(inherited);
        expect(yield* makeClaudeContinuationGroupKey({ homePath: "" }, environment)).toBe(
          `claude:home:${inherited}`,
        );

        const explicit = path.resolve(NodeOS.homedir(), ".claude-work");
        expect(yield* resolveClaudeHomePath({ homePath: "~/.claude-work" }, environment)).toBe(
          explicit,
        );
      }),
    );

    it("points the signed-out hint at the configured Claude home", () => {
      expect(claudeSignedOutMessage({ configDir: undefined, cwd: "/synthetic" })).toContain(
        "run `claude auth login`",
      );
      const configDir = "/synthetic/Claude work's $literal";
      const message = claudeSignedOutMessage({ configDir, cwd: "/synthetic/project" });
      expect(message).toContain(`CLAUDE_CONFIG_DIR set to "${configDir}"`);
      expect(message).not.toContain("CLAUDE_CONFIG_DIR=");
      expect(message).toContain("then start a new thread");
    });

    it.effect("separates capability probes by cwd", () =>
      Effect.gen(function* () {
        const config = { binaryPath: "claude", homePath: "" };
        const first = yield* makeClaudeCapabilitiesCacheKey(config, "/repo-a");
        const second = yield* makeClaudeCapabilitiesCacheKey(config, "/repo-b");
        expect(first).not.toBe(second);
      }),
    );
  });

  describe("VM pinning", () => {
    const configured = decodeClaudeSettings({
      binaryPath: "~/bin/claude-nightly",
      homePath: "~/.claude-work",
      launchArgs: "--verbose",
    });

    it.effect("keeps the instance's binary and home on a developer machine", () =>
      Effect.sync(() => {
        const settings = resolveClaudeInstanceSettings(configured, true, false);
        expect(settings.binaryPath).toBe(NodeOS.homedir() + "/bin/claude-nightly");
        expect(settings.homePath).toBe("~/.claude-work");
        expect(settings.launchArgs).toBe("--verbose");
      }),
    );

    it.effect("ignores the instance's binary, home and inherited CLAUDE_CONFIG_DIR in a VM", () =>
      Effect.gen(function* () {
        const settings = resolveClaudeInstanceSettings(configured, false, true);
        expect(settings).toMatchObject({
          enabled: false,
          binaryPath: "/opt/launchpad/node/bin/claude",
          homePath: "/home/user/.claude",
          launchArgs: "--verbose",
        });
        const inherited = { CLAUDE_CONFIG_DIR: "/tmp/elsewhere" };
        expect(yield* resolveClaudeHomePath(settings, inherited)).toBe("/home/user/.claude");
        expect((yield* makeClaudeEnvironment(settings, inherited)).CLAUDE_CONFIG_DIR).toBe(
          "/home/user/.claude",
        );
      }),
    );
  });
});

const inheritedEndpoint = {
  PATH: "/usr/bin",
  ANTHROPIC_API_KEY: "inherited-key",
  ANTHROPIC_AUTH_TOKEN: "inherited-token",
  ANTHROPIC_BASE_URL: "https://elsewhere.example",
  ANTHROPIC_MODEL: "claude-opus-5-5",
};

describe("Claude process environment", () => {
  it("leaves the endpoint to the VM's managed settings", () => {
    expect(resolveClaudeProcessEnvironment(inheritedEndpoint, true)).toEqual({
      PATH: "/usr/bin",
      ANTHROPIC_MODEL: "claude-opus-5-5",
    });
  });

  it("keeps a machine's environment unchanged", () => {
    expect(resolveClaudeProcessEnvironment(inheritedEndpoint, false)).toBe(inheritedEndpoint);
  });
});

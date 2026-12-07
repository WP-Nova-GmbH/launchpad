// @effect-diagnostics nodeBuiltinImport:off
import type * as NodeChildProcess from "node:child_process";
import { assert, it } from "@effect/vitest";
import { vi } from "vite-plus/test";
import { claudeSpawnCommand, spawnTrackedClaudeProbe } from "./ClaudeVmProcess.ts";

const input = {
  command: "/opt/launchpad/node/bin/claude",
  args: ["--output-format", "stream-json"],
  cwd: "/workspace",
  env: { CLAUDE_CONFIG_DIR: "/home/user/.claude" },
  signal: new AbortController().signal,
};

it("leaves the Claude command unchanged without VM tracking", () => {
  assert.strictEqual(claudeSpawnCommand(input, false), input);
});

it("spawns the capability probe as a tracked provider workload", () => {
  const spawned = { pid: 7 };
  const spawn = vi.fn(() => spawned);
  assert.strictEqual<unknown>(
    spawnTrackedClaudeProbe(input, spawn as unknown as typeof NodeChildProcess.spawn),
    spawned,
  );
  const [command, args, options] = spawn.mock.calls[0] as unknown as [
    string,
    ReadonlyArray<string>,
    NodeChildProcess.SpawnOptions,
  ];
  assert.equal(command, "/opt/launchpad/bin/launchpad-workload");
  assert.deepEqual(args.slice(2), [
    "provider",
    "--",
    "/opt/launchpad/node/bin/claude",
    "--output-format",
    "stream-json",
  ]);
  assert.deepEqual(
    { cwd: options.cwd, env: options.env, stdio: options.stdio },
    { cwd: "/workspace", env: input.env, stdio: ["pipe", "pipe", "ignore"] },
  );
});

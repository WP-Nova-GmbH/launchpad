// @effect-diagnostics nodeBuiltinImport:off - The SDK requires a synchronous native spawn callback.
import * as NodeChildProcess from "node:child_process";
import type { SpawnOptions, SpawnedProcess } from "@anthropic-ai/claude-agent-sdk";
import { vmWorkloadCommand, workflowVmProcessEnvironment } from "../../vmWorkloadCommand.ts";

export const claudeSpawnCommand = (input: SpawnOptions, vmWorkloads: boolean): SpawnOptions => {
  if (!vmWorkloads) return input;
  const launch = vmWorkloadCommand(input.command, input.args, "provider");
  return { ...input, command: launch.command, args: launch.args };
};

export const claudeWorkflowSpawnCommand = (input: SpawnOptions) => {
  if (!input.cwd) throw new Error("Workflow Claude requires a working directory.");
  const launch = vmWorkloadCommand(input.command, input.args, "provider", input.cwd);
  return {
    workloadId: launch.workloadId,
    options: {
      ...input,
      command: launch.command,
      args: launch.args,
      cwd: "/",
      env: workflowVmProcessEnvironment(input.env),
    } satisfies SpawnOptions,
  };
};

export const spawnTrackedClaudeProbe = (
  input: SpawnOptions,
  spawn: typeof NodeChildProcess.spawn = NodeChildProcess.spawn,
): SpawnedProcess => {
  const launch = claudeSpawnCommand(input, true);
  return spawn(launch.command, launch.args, {
    cwd: launch.cwd,
    env: launch.env,
    signal: launch.signal,
    stdio: ["pipe", "pipe", "ignore"],
    windowsHide: true,
  });
};

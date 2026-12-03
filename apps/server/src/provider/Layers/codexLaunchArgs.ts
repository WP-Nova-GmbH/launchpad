import {
  WORKFLOW_VM_DEFAULT_CODEX_MODEL,
  WORKFLOW_VM_DEFAULT_CODEX_REASONING_EFFORT,
} from "@t3tools/contracts/workflows";
import { tokenizeCliArgs } from "@t3tools/shared/cliArgs";

const T3CODE_CODEX_LAUNCH_ARGS_ENV = "T3CODE_CODEX_LAUNCH_ARGS";
export const MANAGED_CODEX_MODEL_PROVIDER = "launchpad_vm";
export const MANAGED_CODEX_MODELS = new Set([
  WORKFLOW_VM_DEFAULT_CODEX_MODEL,
  "gpt-6-astra",
  "gpt-6-sol",
  "gpt-6-luna",
  "gpt-5.6-sol",
  "gpt-5.6-terra",
  "gpt-5.6-luna",
]);

export const managedCodexModelIssue = (model: string) =>
  MANAGED_CODEX_MODELS.has(model)
    ? undefined
    : `The organization's Codex connection does not support '${model}'. Select a supported model before continuing this conversation.`;

/** Replace the entire provider table so an inherited env_key or bearer cannot become a fallback. */
const managedCodexProviderArgs = (
  baseUrl: string,
  authCommand: string,
  authArgs: ReadonlyArray<string>,
): ReadonlyArray<string> => [
  "-c",
  `model_provider="${MANAGED_CODEX_MODEL_PROVIDER}"`,
  "-c",
  `model="${WORKFLOW_VM_DEFAULT_CODEX_MODEL}"`,
  "-c",
  `model_reasoning_effort="${WORKFLOW_VM_DEFAULT_CODEX_REASONING_EFFORT}"`,
  // OpenAI rejects subagent history on a shared ChatGPT subscription, and Codex resends the
  // whole history every turn, so one spawned subagent would break the thread for good.
  // `agents.enabled` outranks each model's catalog default; an enabled `multi_agent_v2`
  // outranks `agents.enabled`.
  "-c",
  "agents.enabled=false",
  "-c",
  "features.multi_agent_v2=false",
  "-c",
  `model_providers.${MANAGED_CODEX_MODEL_PROVIDER}={name="Organization Codex",base_url=${JSON.stringify(baseUrl)},wire_api="responses",requires_openai_auth=false,supports_websockets=false,auth={command=${JSON.stringify(authCommand)},args=${JSON.stringify(authArgs)},timeout_ms=10000,refresh_interval_ms=300000}}`,
];

const managedCodexArgs = (connectionId?: string): ReadonlyArray<string> =>
  connectionId
    ? managedCodexProviderArgs("https://api.openai.com/v1", "/opt/launchpad/server/t3", [
        "__thread-vm-codex-token",
        "--connection-id",
        connectionId,
      ])
    : [];

/** Workflow commands run inside Launchpad's isolation rather than a nested Codex sandbox. */
export const workflowCodexSandboxPolicy = () => ({
  type: "externalSandbox" as const,
  networkAccess: "enabled" as const,
});

/** This policy is emitted by the packaged guest for the offline runner smoke probe. */
export const managedCodexModelProbePolicy = () => ({
  schemaVersion: 1 as const,
  defaultModel: WORKFLOW_VM_DEFAULT_CODEX_MODEL,
  modelSlugs: [...MANAGED_CODEX_MODELS],
  workflowSandboxPolicy: workflowCodexSandboxPolicy(),
  probeArgs: [
    "app-server",
    ...managedCodexProviderArgs("http://127.0.0.1:1/v1", "/usr/bin/false", []),
  ],
});

export const managedCodexEnvironment = (environment: NodeJS.ProcessEnv): NodeJS.ProcessEnv =>
  Object.fromEntries(
    Object.entries(environment).filter(
      ([key]) =>
        ![
          T3CODE_CODEX_LAUNCH_ARGS_ENV,
          "OPENAI_API_KEY",
          "CODEX_API_KEY",
          "OPENAI_BASE_URL",
        ].includes(key),
    ),
  );

export const resolveCodexLaunchArgs = (
  launchArgs?: string,
  environment: NodeJS.ProcessEnv = process.env,
) => environment[T3CODE_CODEX_LAUNCH_ARGS_ENV]?.trim() || launchArgs?.trim() || "";

const SUBAGENT_FEATURES = new Set(["multi_agent", "multi_agent_v2", "collab"]);

/** Codex applies `--enable` after every `-c`, so on a managed launch a user's subagent toggle
 * would outrank the managed switch; personal launches keep it. */
const codexLaunchArgv = (launchArgs?: string, managed = false): ReadonlyArray<string> => {
  const args = tokenizeCliArgs(launchArgs);
  if (!managed) return args;
  return args.filter(
    (arg, index) =>
      !(arg === "--enable" && SUBAGENT_FEATURES.has(args[index + 1] ?? "")) &&
      !(args[index - 1] === "--enable" && SUBAGENT_FEATURES.has(arg)) &&
      !(arg.startsWith("--enable=") && SUBAGENT_FEATURES.has(arg.slice("--enable=".length))),
  );
};

export const codexAppServerArgs = (launchArgs?: string, managedConnectionId?: string) => [
  "app-server",
  ...codexLaunchArgv(launchArgs, Boolean(managedConnectionId)),
  ...managedCodexArgs(managedConnectionId),
];

export const codexExecLaunchArgs = (launchArgs?: string, managedConnectionId?: string) => {
  const args = codexLaunchArgv(launchArgs, Boolean(managedConnectionId));
  const execArgs: Array<string> = [];

  for (let index = 0; index < args.length; index++) {
    const arg = args[index];
    if (arg === undefined) continue;

    if (arg === "--strict-config" || arg.startsWith("--config=") || arg.startsWith("-c=")) {
      execArgs.push(arg);
    } else if (arg === "--config" || arg === "-c" || arg === "--enable" || arg === "--disable") {
      const value = args[index + 1];
      if (value !== undefined && !value.startsWith("-")) {
        execArgs.push(arg, value);
        index++;
      }
    } else if (arg.startsWith("--enable=") || arg.startsWith("--disable=")) {
      execArgs.push(arg);
    }
  }

  return [...execArgs, ...managedCodexArgs(managedConnectionId)];
};

export const codexSessionAppServerArgs = (
  appServerArgs: ReadonlyArray<string> | undefined,
  launchArgs: string | undefined,
  managedConnectionId?: string,
  workflowProxy?: { readonly baseUrl: string; readonly permitEnv: string },
) => {
  return [
    "app-server",
    ...codexLaunchArgv(launchArgs, Boolean(managedConnectionId) || workflowProxy !== undefined),
    ...(appServerArgs ?? []),
    ...(workflowProxy
      ? managedCodexProviderArgs(workflowProxy.baseUrl, "/usr/bin/printenv", [
          workflowProxy.permitEnv,
        ])
      : managedCodexArgs(managedConnectionId)),
  ];
};

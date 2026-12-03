import * as NodeCrypto from "node:crypto";
import { CheckoutAccess, CheckoutReservedError } from "../workspace/CheckoutAccess.ts";
import * as Redacted from "effect/Redacted";
import { privateThreadVmGitArgs, privateThreadVmSourceControlEnv } from "./threadVmCredentials.ts";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Match from "effect/Match";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import { ChildProcessSpawner } from "effect/unstable/process";

import {
  type VcsError,
  VcsProcessExitError,
  type VcsProcessExitFailureKind,
  VcsProcessMissingExitCodeError,
  VcsProcessOutputLimitError,
  VcsProcessOutputReadError,
  VcsProcessSpawnError,
  VcsProcessStdinWriteError,
  VcsProcessTimeoutError,
} from "@t3tools/contracts";
import * as ProcessRunner from "../processRunner.ts";
import * as OrganizationSourceControlCredentials from "../relay/OrganizationSourceControlCredentialService.ts";
import {
  VmCoordinatorProcess,
  WorkflowVmGuest,
  workflowVmGitEnvironment,
} from "../vmWorkloadCommand.ts";
import { hasRunnerSourceControlCredential, runnerSourceControlEnv } from "./runnerCredentials.ts";

export interface VcsProcessInput {
  readonly operation: string;
  readonly command: string;
  readonly args: ReadonlyArray<string>;
  readonly cwd: string;
  readonly spawnCwd?: string;
  readonly stdin?: string;
  readonly onStdoutChunk?: (chunk: Uint8Array) => void;
  readonly env?: NodeJS.ProcessEnv;
  /** `github` is for a Git network command targeting a validated github.com HTTPS URL. */
  readonly credentials?: "none" | "github";
  readonly credentialUrl?: string;
  readonly allowNonZeroExit?: boolean;
  readonly timeoutMs?: number;
  readonly maxOutputBytes?: number;
  readonly outputMode?: ProcessRunner.ProcessRunInput["outputMode"];
  readonly appendTruncationMarker?: boolean;
}

export interface VcsProcessOutput {
  readonly exitCode: ChildProcessSpawner.ExitCode;
  readonly stdout: string;
  readonly stderr: string;
  readonly stdoutTruncated: boolean;
  readonly stderrTruncated: boolean;
  /** Present on real process output; optional so narrow test doubles remain lightweight. */
  readonly stdoutInvalidUtf8?: boolean;
  readonly stderrInvalidUtf8?: boolean;
}

export class VcsProcess extends Context.Service<
  VcsProcess,
  {
    readonly run: (input: VcsProcessInput) => Effect.Effect<VcsProcessOutput, VcsError>;
  }
>()("t3/vcs/VcsProcess") {}

const DEFAULT_TIMEOUT_MS = 30_000;
const DEFAULT_MAX_OUTPUT_BYTES = 1_000_000;
const OUTPUT_TRUNCATED_MARKER = "\n\n[truncated]";
const VCS_PROCESS_CONCURRENCY = 8;
const GITHUB_PROCESS_CONCURRENCY = 4;
const isCheckoutReservedError = Schema.is(CheckoutReservedError);

function workflowGitHubArgs(
  url: string,
  args: ReadonlyArray<string>,
  useRunnerCredential: boolean,
): ReadonlyArray<string> | null {
  const commandIndex = args.findIndex((arg) => !arg.startsWith("--config-env="));
  const command = args[commandIndex];
  const config: string[] = [];
  let commandArgs = args;
  if (command === "fetch" || command === "push" || command === "ls-remote") {
    const separator = args.indexOf("--");
    if (separator <= commandIndex || args[separator + 1] !== url) return null;
    // Git applies only its longest matching rewrite once. A fresh exact alias
    // pins the URL for this process without consulting the checkout's named remote.
    const alias = `launchpad-workflow://${NodeCrypto.randomUUID()}`;
    config.push("-c", `url.${url}.insteadOf=${alias}`);
    if (command === "push") config.push("-c", `url.${url}.pushInsteadOf=${alias}`);
    commandArgs = [
      ...args.slice(0, commandIndex),
      command,
      ...(command === "ls-remote" ? [] : ["--no-recurse-submodules"]),
      ...args.slice(commandIndex + 1, separator + 1),
      alias,
      ...args.slice(separator + 2),
    ];
  }
  return [
    ...config,
    ...(useRunnerCredential
      ? [
          "-c",
          "credential.helper=",
          "-c",
          "credential.useHttpPath=true",
          "-c",
          `credential.${url}.helper=!gh auth git-credential`,
        ]
      : []),
    "-c",
    "core.hooksPath=/dev/null",
    "-c",
    "http.followRedirects=false",
    "-c",
    `http.${url}.followRedirects=false`,
    ...commandArgs,
  ];
}

export const CHECKPOINT_CAPTURE_OPERATION = "GitVcsDriver.checkpoints.captureCheckpoint";

const classifyNonZeroExit = (command: string, stderr: string): VcsProcessExitFailureKind => {
  const normalized = stderr.toLowerCase();

  if (
    normalized.includes("authentication failed") ||
    normalized.includes("not logged in") ||
    normalized.includes("gh auth login") ||
    normalized.includes("glab auth login") ||
    normalized.includes("az devops login") ||
    normalized.includes("please run az login") ||
    normalized.includes("no oauth token") ||
    normalized.includes("unauthorized")
  ) {
    return "authentication";
  }

  if (
    normalized.includes("api rate limit") ||
    normalized.includes("rate limit exceeded") ||
    normalized.includes("secondary rate limit") ||
    normalized.includes("too many requests") ||
    normalized.includes("http 429")
  ) {
    return "rate-limited";
  }

  if (
    (command === "gh" &&
      (normalized.includes("could not resolve to a pullrequest") ||
        normalized.includes("repository.pullrequest") ||
        normalized.includes("no pull requests found for branch") ||
        normalized.includes("pull request not found"))) ||
    (command === "glab" &&
      (normalized.includes("merge request not found") ||
        normalized.includes("not found") ||
        normalized.includes("404"))) ||
    (command === "az" &&
      normalized.includes("pull request") &&
      (normalized.includes("not found") || normalized.includes("does not exist")))
  ) {
    return "not-found";
  }

  return "command-failed";
};

// Classify before discarding stderr; keep paths and process output out of errors.
const isTransientGitExit = (stderr: string) =>
  /unable to create [^\n]*\.lock['"]?: file exists/i.test(stderr) ||
  /(?:unable to stat|lstat\(|error: open\()[^\n]+: no such file or directory/i.test(stderr);

const makeWithAccess = Effect.fnUntraced(function* (access?: CheckoutAccess["Service"]) {
  const processRunner = yield* ProcessRunner.ProcessRunner;
  // On a managed executor the organization's GitHub installation stands in
  // for a runner token nobody configured by hand (ADR-0015); everywhere else
  // it answers null and ambient logins apply. A hard dependency on purpose:
  // an optional lookup silently missed the per-connection VcsProcess.
  const organizationCredentials =
    yield* OrganizationSourceControlCredentials.OrganizationSourceControlCredentials;
  // Applied on top of whatever environment the caller asks for: a caller
  // setting GIT_TERMINAL_PROMPT for a clone must not lose the credential.
  const resolveRunnerCredentialEnv = (
    requested: NodeJS.ProcessEnv | undefined,
  ): Effect.Effect<NodeJS.ProcessEnv | null> => {
    const baseEnv = requested ?? globalThis.process.env;
    const withCredential = (organizationToken: string | null) =>
      runnerSourceControlEnv(baseEnv, organizationToken);
    return hasRunnerSourceControlCredential()
      ? Effect.sync(() => withCredential(null))
      : Effect.map(organizationCredentials.github, (credential) =>
          withCredential(credential?.token ?? null),
        );
  };
  const vcsProcesses = yield* Semaphore.make(VCS_PROCESS_CONCURRENCY);
  const githubProcesses = yield* Semaphore.make(GITHUB_PROCESS_CONCURRENCY);

  const runUnbounded = Effect.fn("VcsProcess.runUnbounded")(function* (input: VcsProcessInput) {
    const baseError = {
      operation: input.operation,
      command: input.command,
      cwd: input.cwd,
      argumentCount: input.args.length,
    };

    // Workflow commands can run repository hooks or other repository-controlled
    // code. Only explicit coordinator operations may receive VM Git credentials.
    const isolated = (yield* WorkflowVmGuest) && !(yield* VmCoordinatorProcess);
    const privateVm = organizationCredentials.threadVm;
    const beginOwner = yield* ProcessRunner.CurrentWorkflowCommand;
    const needsGithubToken = input.command === "gh" && !input.args.includes("--version");
    const vmAuthUnavailable = () =>
      new VcsProcessExitError({
        ...baseError,
        exitCode: 1,
        detail: "Repository access is unavailable for this thread VM.",
        failureKind: "authentication",
      });
    if (isolated && needsGithubToken) return yield* vmAuthUnavailable();
    const vmToken =
      privateVm && needsGithubToken
        ? yield* privateVm.github.pipe(Effect.mapError(vmAuthUnavailable))
        : null;
    // Local workflow Git can invoke repository filters and commit hooks.
    const localOwnedGit = input.command === "git" && beginOwner !== null;
    const githubUrl =
      !isolated && !privateVm && input.command === "git" && input.credentials === "github"
        ? input.credentialUrl
        : undefined;
    const requestRunnerCredentials =
      input.credentials === "github" ? githubUrl : input.credentials !== "none" && !localOwnedGit;
    const runnerEnv =
      !isolated && !privateVm && requestRunnerCredentials
        ? yield* resolveRunnerCredentialEnv(input.env)
        : null;
    const resolvedEnv = isolated
      ? workflowVmGitEnvironment(input.env)
      : privateVm
        ? privateThreadVmSourceControlEnv(
            input.env ?? globalThis.process.env,
            vmToken ? Redacted.value(vmToken) : null,
          )
        : githubUrl
          ? {
              ...(runnerEnv ?? input.env),
              GCM_INTERACTIVE: "never",
              GH_PROMPT_DISABLED: "1",
              GIT_ALLOW_PROTOCOL: "https",
              GIT_ASKPASS: "",
              GIT_TERMINAL_PROMPT: "0",
              SSH_ASKPASS: "",
              SSH_ASKPASS_REQUIRE: "never",
            }
          : (runnerEnv ?? input.env ?? null);
    const args =
      !isolated && privateVm && input.command === "git"
        ? privateThreadVmGitArgs(input.args)
        : githubUrl
          ? workflowGitHubArgs(githubUrl, input.args, Boolean(runnerEnv?.GH_TOKEN))
          : input.args;
    if (args === null) {
      return yield* new VcsProcessExitError({
        ...baseError,
        exitCode: 1,
        detail: "The Git transfer does not target the approved workflow repository.",
        failureKind: "command-failed",
      });
    }

    const owner = beginOwner
      ? yield* beginOwner.pipe(
          Effect.mapError((cause) => new VcsProcessSpawnError({ ...baseError, cause })),
        )
      : null;
    let operationId: string | null = null;
    const checkoutError = (cause: unknown) =>
      new ProcessRunner.ProcessOwnershipError({
        command: input.command,
        argumentCount: input.args.length,
        cwd: input.cwd,
        cause,
      });
    const result = yield* processRunner
      .run({
        ...(access
          ? {
              beforeSpawn: access
                .begin({
                  paths: input.spawnCwd === undefined ? [input.cwd] : [input.cwd, input.spawnCwd],
                  kind: "vcs",
                })
                .pipe(
                  Effect.tap((id) =>
                    Effect.sync(() => {
                      operationId = id;
                    }),
                  ),
                  Effect.asVoid,
                  Effect.mapError(checkoutError),
                ),
              onExitConfirmed: Effect.suspend(() =>
                operationId === null
                  ? Effect.void
                  : access.complete(operationId).pipe(Effect.mapError(checkoutError)),
              ),
            }
          : {}),
        ...(owner ? { owner } : {}),
        command: input.command,
        args,
        cwd: input.cwd,
        ...(input.spawnCwd !== undefined ? { spawnCwd: input.spawnCwd } : {}),
        ...(input.stdin !== undefined ? { stdin: input.stdin } : {}),
        ...(resolvedEnv !== null ? { env: resolvedEnv } : {}),
        ...(input.onStdoutChunk !== undefined ? { onStdoutChunk: input.onStdoutChunk } : {}),
        timeout: input.timeoutMs ?? DEFAULT_TIMEOUT_MS,
        maxOutputBytes: input.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES,
        outputMode: input.outputMode ?? "truncate",
        truncatedMarker: input.appendTruncationMarker ? OUTPUT_TRUNCATED_MARKER : "",
        timeoutBehavior: "error",
      })
      .pipe(
        Effect.mapError(
          Match.valueTags({
            ProcessSpawnError: (error) =>
              isCheckoutReservedError(error.cause)
                ? new VcsProcessExitError({
                    ...baseError,
                    exitCode: 1,
                    detail: error.cause.message,
                    failureKind: "command-failed",
                  })
                : VcsProcessSpawnError.fromProcessSpawnError(baseError, error),
            ProcessOutputLimitError: (error) =>
              new VcsProcessOutputLimitError({
                ...baseError,
                stream: error.stream,
                maxBytes: error.maxBytes,
                observedBytes: error.observedBytes,
              }),
            ProcessTimeoutError: (error) =>
              VcsProcessTimeoutError.fromProcessTimeoutError(baseError, error),
            ProcessStdinError: (error) =>
              new VcsProcessStdinWriteError({
                ...baseError,
                stdinBytes: error.stdinBytes,
                cause: error.cause,
              }),
            ProcessReadError: (error) =>
              new VcsProcessOutputReadError({
                ...baseError,
                stream: error.stream,
                cause: error.cause,
              }),
          }),
        ),
      );

    if (result.code === null) {
      return yield* new VcsProcessMissingExitCodeError(baseError);
    }

    if (!input.allowNonZeroExit && result.code !== 0) {
      const failureKind = classifyNonZeroExit(input.command, result.stderr);
      return yield* VcsProcessExitError.fromProcessExit(
        baseError,
        {
          exitCode: result.code,
          stderr: result.stderr,
          stderrTruncated: result.stderrTruncated,
        },
        failureKind,
        input.command === "git" &&
          failureKind === "command-failed" &&
          isTransientGitExit(result.stderr),
      );
    }

    return {
      exitCode: result.code,
      stdout: result.stdout,
      stderr: result.stderr,
      stdoutTruncated: result.stdoutTruncated,
      stderrTruncated: result.stderrTruncated,
      stdoutInvalidUtf8: result.stdoutInvalidUtf8 ?? false,
      stderrInvalidUtf8: result.stderrInvalidUtf8 ?? false,
    } satisfies VcsProcessOutput;
  });

  const run = Effect.fn("VcsProcess.run")(function* (input: VcsProcessInput) {
    const bounded = vcsProcesses.withPermits(1)(runUnbounded(input));
    if (
      input.command === "git" &&
      input.operation === CHECKPOINT_CAPTURE_OPERATION &&
      input.onStdoutChunk === undefined
    ) {
      // Retry the failed command, retaining the private index/tree and recovery's outer deadline.
      return yield* bounded.pipe(
        Effect.tapError((error) =>
          Effect.logDebug("checkpoint Git command failed", {
            operation: input.operation,
            errorTag: error._tag,
          }),
        ),
        Effect.retry({
          times: 2,
          while: (error) => error._tag === "VcsProcessExitError" && error.retryable === true,
          schedule: Schedule.spaced(Duration.millis(75)),
        }),
      );
    }
    return yield* input.command === "gh" ? githubProcesses.withPermits(1)(bounded) : bounded;
  });

  return VcsProcess.of({ run });
});
export const make = makeWithAccess();

/** Reserve only at launch; uncertain process cleanup keeps its checkout protected. */
export const guarded = Effect.flatMap(CheckoutAccess, makeWithAccess);
export const layer = Layer.effect(VcsProcess, guarded).pipe(Layer.provide(ProcessRunner.layer));

/** VcsProcess with no organization behind it: tests and non-executor tooling. */
export const layerLocal = Layer.effect(VcsProcess, make).pipe(
  Layer.provide(ProcessRunner.layer),
  Layer.provide(OrganizationSourceControlCredentials.layerNone),
);

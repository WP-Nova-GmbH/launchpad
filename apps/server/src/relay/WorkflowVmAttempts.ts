import {
  isEnvFilePath,
  RELAY_ENV_SECRET_MASK_MIN_LENGTH,
  RelayTenancyNotFoundError,
  type RelayWorkflowVmEnvFiles,
} from "@t3tools/contracts/relay";
import type { WorkflowVmDispatchBinding } from "@t3tools/contracts/workflows";
import type { ThreadPromptHandoff, ThreadPromptQueue } from "@t3tools/contracts";
import { normalizeSecureRelayUrl } from "@t3tools/shared/relayUrl";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import { FetchHttpClient } from "effect/unstable/http";
import { layer as serverSecretStoreLayer } from "../auth/ServerSecretStore.ts";
import { readInstalledThreadVm } from "./ThreadVmEnrollment.ts";
import { makeExecutorRelayApiClient } from "./executorRelayClient.ts";

/** The env files a workflow VM run started with. Nothing here enters a process environment. */
export interface WorkflowVmAttemptEnvironment {
  readonly files: RelayWorkflowVmEnvFiles["files"];
  /** Env secret values, for output masking. */
  readonly secretValues: ReadonlyArray<string>;
  readonly hasSecrets: boolean;
  readonly authorizeInference?: Effect.Effect<boolean>;
}

/** Null when the files cannot all be written side by side in one checkout. */
const fromEnvFiles = ({ files }: RelayWorkflowVmEnvFiles): WorkflowVmAttemptEnvironment | null => {
  const paths = files.map((file) => file.path);
  if (
    new Set(paths).size !== paths.length ||
    paths.some(
      (path) => !isEnvFilePath(path) || paths.some((parent) => path.startsWith(`${parent}/`)),
    ) ||
    files.some((file) => new Set(file.entries.map(({ name }) => name)).size !== file.entries.length)
  )
    return null;
  const secretValues = files.flatMap((file) =>
    file.entries.flatMap((entry) => (entry.kind === "secret" ? [entry.value] : [])),
  );
  return { files, secretValues, hasSecrets: secretValues.length > 0 };
};

/** Each secret value and each of its lines, minus fragments too short to match safely. */
export function workflowSecretFragments(values: ReadonlyArray<string>) {
  return [...new Set(values.flatMap((value) => [value, ...value.split(/\r\n|\r|\n/u)]))].filter(
    (fragment) => fragment.length >= RELAY_ENV_SECRET_MASK_MIN_LENGTH,
  );
}

export function workflowReviewSecretMatcher(values: ReadonlyArray<string>) {
  const fragments = workflowSecretFragments(values);
  return (text: string) => fragments.some((fragment) => text.includes(fragment));
}

export function canContinueWorkflowVmInference(
  queue: ThreadPromptQueue | undefined,
  handoff: ThreadPromptHandoff,
) {
  if (!queue) return false;
  // An uncertain delivery pauses new work while the original native turn can settle.
  const recovering =
    queue.pauseReason?.code === "delivery-unknown" &&
    queue.pauseReason.resumeOnConfirmedAttemptId === handoff.attemptId;
  if (!recovering && (!queue.enabled || queue.revision !== handoff.controlRevision)) return false;
  const admitted = queue.admissions.find(({ attemptId }) => attemptId === handoff.attemptId);
  return admitted
    ? admitted.turnId === queue.awaitingTurnId && admitted.turnId !== queue.finalizedTurnId
    : queue.handoff?.attemptId === handoff.attemptId;
}

export const CurrentWorkflowVmAttemptEnvironment =
  Context.Reference<WorkflowVmAttemptEnvironment | null>(
    "t3/relay/CurrentWorkflowVmAttemptEnvironment",
    { defaultValue: () => null },
  );

export class WorkflowVmAttemptError extends Schema.TaggedError<WorkflowVmAttemptError>()(
  "WorkflowVmAttemptError",
  {},
) {
  override get message() {
    return "This workflow run's env files could not be authorized for the current attempt.";
  }
}

export class WorkflowVmAttempts extends Context.Reference<{
  readonly resolve: (
    binding: WorkflowVmDispatchBinding,
    input: {
      readonly purpose: "setup" | "agent";
      readonly attemptId: string;
      readonly commandId: string;
      readonly stepId: string;
      readonly stepGeneration: number;
    },
  ) => Effect.Effect<WorkflowVmAttemptEnvironment, WorkflowVmAttemptError>;
  readonly resolveFollowUp?: (
    binding: WorkflowVmDispatchBinding,
    userId: string,
  ) => Effect.Effect<WorkflowVmAttemptEnvironment | null, WorkflowVmAttemptError>;
  readonly readReviewSecrets: (
    binding: WorkflowVmDispatchBinding,
  ) => Effect.Effect<Redacted.Redacted<ReadonlyArray<string>>, WorkflowVmAttemptError>;
}>("t3/relay/WorkflowVmAttempts", {
  defaultValue: () => ({
    resolve: () => Effect.fail(new WorkflowVmAttemptError()),
    readReviewSecrets: () => Effect.fail(new WorkflowVmAttemptError()),
  }),
}) {
  static readonly layer = Layer.effect(
    WorkflowVmAttempts,
    Effect.gen(function* () {
      const vm = yield* readInstalledThreadVm();
      const url = vm && normalizeSecureRelayUrl(vm.relayUrl);
      const issuer = vm && normalizeSecureRelayUrl(vm.relayIssuer);
      const client =
        vm && url && issuer
          ? yield* makeExecutorRelayApiClient({
              url,
              issuer,
              environmentCredential: vm.environmentCredential,
            })
          : null;
      const boundClient = (binding: WorkflowVmDispatchBinding) =>
        client &&
        vm &&
        vm.environmentId === binding.environmentId &&
        vm.scope.allocationId === binding.allocationId &&
        vm.scope.threadId === binding.threadId &&
        vm.scope.repositoryId === binding.repositoryId &&
        vm.scope.generation === binding.generation &&
        vm.operationId === binding.operationId
          ? Effect.succeed(client.threadEnvironment)
          : Effect.fail(new WorkflowVmAttemptError());
      return WorkflowVmAttempts.of({
        resolve: Effect.fnUntraced(function* (binding, input) {
          const environment = yield* boundClient(binding);
          const envFiles = yield* environment
            .resolveWorkflowVmAttempt({
              params: { environmentId: binding.environmentId, threadId: binding.threadId },
              payload: { ...input, jobId: binding.jobId, generation: binding.generation },
            })
            .pipe(
              Effect.timeout("5 seconds"),
              Effect.mapError(() => new WorkflowVmAttemptError()),
            );
          const configuration = fromEnvFiles(envFiles);
          if (!configuration) return yield* new WorkflowVmAttemptError();
          return configuration;
        }),
        resolveFollowUp: Effect.fnUntraced(function* (binding, userId) {
          const endpoint = yield* boundClient(binding);
          const params = { environmentId: binding.environmentId, threadId: binding.threadId };
          const payload = { generation: binding.generation, userId };
          const envFiles = yield* endpoint.resolveWorkflowVmFollowUp({ params, payload }).pipe(
            Effect.catchIf(Schema.is(RelayTenancyNotFoundError), () => Effect.succeed(null)),
            Effect.timeout("5 seconds"),
            Effect.mapError(() => new WorkflowVmAttemptError()),
          );
          if (!envFiles) return null;
          const configuration = fromEnvFiles(envFiles);
          if (!configuration) return yield* new WorkflowVmAttemptError();
          return {
            ...configuration,
            authorizeInference: endpoint
              .checkClientAccess({
                params,
                payload: { ...payload, workflowFollowUp: true },
              })
              .pipe(
                Effect.map(
                  (access) =>
                    access.workflowFollowUp?.ready === true &&
                    access.environmentId === binding.environmentId &&
                    access.threadId === binding.threadId &&
                    access.generation === binding.generation &&
                    access.userId === userId &&
                    access.repositoryId === binding.repositoryId &&
                    access.projectId === binding.projectId,
                ),
                Effect.timeout("5 seconds"),
                Effect.orElseSucceed(() => false),
              ),
          };
        }),
        readReviewSecrets: Effect.fnUntraced(function* (binding) {
          const environment = yield* boundClient(binding);
          return yield* environment
            .readWorkflowVmReviewSecrets({
              params: { environmentId: binding.environmentId, threadId: binding.threadId },
              payload: { jobId: binding.jobId, generation: binding.generation },
            })
            .pipe(
              Effect.timeout("5 seconds"),
              Effect.mapError(() => new WorkflowVmAttemptError()),
            );
        }),
      });
    }),
  ).pipe(Layer.provide(FetchHttpClient.layer), Layer.provide(serverSecretStoreLayer));
}

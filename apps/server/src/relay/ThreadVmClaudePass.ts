import {
  RelayAuthInvalidError,
  RelayTenancyConflictError,
  RelayTenancyForbiddenError,
  RelayTenancyNotFoundError,
} from "@t3tools/contracts/relay";
import { HostProcessPlatform } from "@t3tools/shared/hostProcess";
import { normalizeSecureRelayUrl } from "@t3tools/shared/relayUrl";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import { FetchHttpClient, HttpClient } from "effect/unstable/http";
import { ServerSecretStore } from "../auth/ServerSecretStore.ts";
import { ServerEnvironmentIdentity } from "../environment/ServerEnvironment.ts";
import { readInstalledThreadVm } from "./ThreadVmEnrollment.ts";
import { makeExecutorRelayApiClient } from "./executorRelayClient.ts";

export class ThreadVmClaudePassError extends Schema.TaggedError<ThreadVmClaudePassError>()(
  "ThreadVmClaudePassError",
  { reason: Schema.Literals(["not_managed", "refused", "unavailable"]) },
) {
  override get message() {
    switch (this.reason) {
      case "not_managed":
        return "This machine is not a Launchpad private thread VM.";
      case "refused":
        return "Launchpad refused a gateway pass for this VM. The thread may have moved or lost access.";
      case "unavailable":
        return "Could not obtain a Launchpad gateway pass. Check this VM's connection to Launchpad and retry.";
    }
  }
}

const failed = (reason: ThreadVmClaudePassError["reason"]) =>
  new ThreadVmClaudePassError({ reason });
const isPassError = Schema.is(ThreadVmClaudePassError);
const isRefusal = Schema.is(
  Schema.Union([
    RelayAuthInvalidError,
    RelayTenancyForbiddenError,
    RelayTenancyNotFoundError,
    RelayTenancyConflictError,
  ]),
);
const sanitizeError = (error: unknown) =>
  isPassError(error) ? error : failed(isRefusal(error) ? "refused" : "unavailable");
const jwtShape = /^[\w-]+\.[\w-]+\.[\w-]+$/u;

export const mintThreadVmClaudePass = Effect.fnUntraced(
  function* () {
    if ((yield* HostProcessPlatform) !== "linux") return yield* failed("not_managed");
    const vm = yield* readInstalledThreadVm();
    if (!vm) return yield* failed("not_managed");
    const environmentId = yield* (yield* ServerEnvironmentIdentity).getEnvironmentId;
    const url = normalizeSecureRelayUrl(vm.relayUrl),
      issuer = normalizeSecureRelayUrl(vm.relayIssuer);
    if (environmentId !== vm.environmentId || !url || !issuer) return yield* failed("not_managed");
    const client = yield* makeExecutorRelayApiClient({
      url,
      issuer,
      environmentCredential: vm.environmentCredential,
    });
    const minted = yield* client.threadVmClaudeGateway.claudeVmPass({
      params: { environmentId, threadId: vm.scope.threadId },
      payload: { generation: vm.scope.generation },
    });
    if (!jwtShape.test(minted.pass)) return yield* failed("unavailable");
    return Redacted.make(minted.pass);
  },
  (effect) =>
    effect.pipe(
      Effect.timeoutOrElse({
        duration: "10 seconds",
        orElse: () => Effect.fail(failed("unavailable")),
      }),
      Effect.mapError(sanitizeError),
      Effect.withTracerEnabled(false),
    ),
);

export interface WorkflowClaudeGatewayShape {
  readonly relayOrigin: Effect.Effect<string | null>;
  readonly mintPass: Effect.Effect<Redacted.Redacted<string>, ThreadVmClaudePassError>;
}

export const WorkflowClaudeGateway = Context.Reference<WorkflowClaudeGatewayShape | null>(
  "t3/relay/WorkflowClaudeGateway",
  { defaultValue: () => null },
);

export const workflowClaudeGatewayLayer = Layer.effect(
  WorkflowClaudeGateway,
  Effect.gen(function* () {
    const dependencies = Context.make(ServerSecretStore, yield* ServerSecretStore).pipe(
      Context.add(ServerEnvironmentIdentity, yield* ServerEnvironmentIdentity),
      Context.add(HttpClient.HttpClient, yield* HttpClient.HttpClient),
    );
    return {
      relayOrigin: readInstalledThreadVm().pipe(
        Effect.map((vm) => (vm ? normalizeSecureRelayUrl(vm.relayUrl) : null)),
        Effect.orElseSucceed(() => null),
        Effect.provideContext(dependencies),
      ),
      mintPass: mintThreadVmClaudePass().pipe(Effect.provideContext(dependencies)),
    };
  }),
).pipe(Layer.provide(FetchHttpClient.layer));

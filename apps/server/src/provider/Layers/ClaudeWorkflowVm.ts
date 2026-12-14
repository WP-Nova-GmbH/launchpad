import { ProviderDriverKind } from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import type { WorkflowClaudeGatewayShape } from "../../relay/ThreadVmClaudePass.ts";
import {
  openWorkflowClaudeProxy,
  WORKFLOW_CLAUDE_PERMIT_ENV,
} from "../../relay/WorkflowClaudeProxy.ts";
import { CurrentWorkflowVmAttemptEnvironment } from "../../relay/WorkflowVmAttempts.ts";
import { VM_CLAUDE_TEXT_GENERATION_MODEL } from "../../textGeneration/vmTextGenerationSelection.ts";
import {
  readVmHarnessIdentity,
  verifyWorkflowVmHarnessPeer,
  type VmHarnessIdentity,
} from "../../vmWorkload.ts";
import { VmControlSpawner } from "../../vmWorkloadCommand.ts";
import { ProviderAdapterValidationError } from "../Errors.ts";

const passReuseMillis = 4 * 60 * 1000;

export interface ClaudeWorkflowVmSession {
  readonly environment: Record<string, string>;
  readonly process: {
    readonly onLaunch: (launch: { readonly workloadId: string; readonly pid: number }) => void;
    readonly close: () => void;
  };
  readonly activate: () => void;
  readonly revoke: () => void;
}

const unavailable = () =>
  new ProviderAdapterValidationError({
    provider: ProviderDriverKind.make("claudeAgent"),
    operation: "startSession",
    issue: "Workflow Claude authorization is unavailable.",
  });

export const openClaudeWorkflowVmSession = Effect.fn("openClaudeWorkflowVmSession")(function* (
  gateway: WorkflowClaudeGatewayShape | null,
) {
  const workflowEnvironment = yield* CurrentWorkflowVmAttemptEnvironment;
  const control = yield* VmControlSpawner;
  const relayOrigin = gateway ? yield* gateway.relayOrigin : null;
  if (
    !gateway ||
    !control ||
    !relayOrigin ||
    (workflowEnvironment && !workflowEnvironment.authorizeInference)
  )
    return yield* unavailable();
  const authorize = workflowEnvironment?.authorizeInference ?? Effect.succeed(true);
  let cached: { readonly pass: string; readonly until: number } | undefined;
  const pass = Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis;
    if (cached && cached.until > now) return cached.pass;
    const minted = Redacted.value(yield* gateway.mintPass);
    cached = { pass: minted, until: now + passReuseMillis };
    return minted;
  });
  const proxy = yield* openWorkflowClaudeProxy(
    (signal) =>
      Effect.runPromise(
        Effect.gen(function* () {
          if (!(yield* authorize)) return undefined;
          const credential = yield* pass;
          return (yield* authorize) ? credential : undefined;
        }).pipe(Effect.orElseSucceed(() => undefined)),
        { signal },
      ),
    relayOrigin,
  ).pipe(Effect.mapError(unavailable));
  const identity = Deferred.makeUnsafe<VmHarnessIdentity>();
  proxy.bindPeer((listenerPort, clientPort, signal) =>
    Effect.runPromise(
      Deferred.await(identity).pipe(
        Effect.flatMap((leader) => verifyWorkflowVmHarnessPeer(leader, listenerPort, clientPort)),
        Effect.provideService(VmControlSpawner, control),
        Effect.orElseSucceed(() => false),
      ),
      { signal },
    ),
  );
  return {
    environment: {
      [WORKFLOW_CLAUDE_PERMIT_ENV]: proxy.permit,
      ANTHROPIC_DEFAULT_HAIKU_MODEL: VM_CLAUDE_TEXT_GENERATION_MODEL,
      ANTHROPIC_SMALL_FAST_MODEL: VM_CLAUDE_TEXT_GENERATION_MODEL,
      ENABLE_CLAUDEAI_MCP_SERVERS: "false",
      CLAUDE_CODE_AUTO_CONNECT_IDE: "0",
      CLAUDE_CODE_IDE_SKIP_AUTO_INSTALL: "1",
    },
    process: {
      onLaunch: ({ workloadId, pid }) =>
        void Effect.runFork(
          readVmHarnessIdentity(workloadId, pid).pipe(
            Effect.provideService(VmControlSpawner, control),
            Effect.flatMap((leader) => Deferred.succeed(identity, leader)),
            Effect.catchCause(() => Effect.sync(proxy.revoke)),
          ),
        ),
      close: proxy.close,
    },
    activate: proxy.activate,
    revoke: proxy.revoke,
  } satisfies ClaudeWorkflowVmSession;
});

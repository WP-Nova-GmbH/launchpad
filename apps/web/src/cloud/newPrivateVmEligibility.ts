import { useAtomValue } from "@effect/atom-react";
import {
  claudeVmGatewayBlock,
  ManagedRelaySessionError,
  ManagedRelayTenancy,
  managedRelaySessionAtom,
  threadVmRepositoryBlocker,
} from "@t3tools/client-runtime/relay";
import { threadMoveProviderSupported } from "@t3tools/client-runtime/relay/threadMoveSubmission";
import { threadRunOnText } from "@t3tools/client-runtime/relay/threadRunOn";
import type { RepositoryIdentity, ServerConfig } from "@t3tools/contracts";
import { RelayRepositoryCanonicalKey } from "@t3tools/contracts/relay";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { AsyncResult, Atom } from "effect/unstable/reactivity";
import { useMemo } from "react";

import { connectionAtomRuntime } from "../connection/runtime";
import { threadVmControls } from "../state/threads";
import type { Project } from "../types";
import { useClaudeVmGatewayStatus } from "./managedRelayState";
import { hasCloudPublicConfig } from "./publicConfig";

const inactiveHost = Atom.make({ unavailableReason: "Checking VM host…" });
const inactiveRepository = Atom.make(AsyncResult.initial<boolean>());
const isRepositoryKey = Schema.is(RelayRepositoryCanonicalKey);

export function privateVmBranchRepository(
  identity: RepositoryIdentity | null | undefined,
  serverConfig: ServerConfig | null | undefined,
) {
  if (
    !identity ||
    serverConfig?.environment.capabilities.threadVmBranchStart !== true ||
    !isRepositoryKey(identity.canonicalKey)
  )
    return null;
  return { canonicalKey: identity.canonicalKey, remoteName: identity.locator.remoteName };
}

interface NewPrivateVmSource {
  readonly enabled: boolean;
  readonly project: Pick<Project, "repositoryIdentity"> | null;
  readonly provider: { readonly instanceId: string; readonly driver: string } | undefined;
  readonly connected: boolean;
  readonly serverConfig: ServerConfig | null | undefined;
}

function newPrivateVmSourceBlocker(
  { project, provider, connected, serverConfig }: NewPrivateVmSource,
  signedIn: boolean,
): string | null {
  if (!hasCloudPublicConfig()) return "Launchpad Connect is not configured on this host.";
  if (!signedIn) return "Sign in to Launchpad Connect to start in a private VM.";
  if (!project) return "Choose a source project first.";
  if (!connected) return "Reconnect to the source machine before starting in a private VM.";
  if (!serverConfig) return "Checking the source machine…";
  if (!threadMoveProviderSupported(provider, "vm"))
    return threadRunOnText.vmRequiresDefaultProvider;
  const { threadMoves, threadMoveSourceMessageId } = serverConfig.environment.capabilities;
  if (threadMoves === false) return "Connect the source machine to use private VMs.";
  return threadMoves === true && threadMoveSourceMessageId === true
    ? null
    : "Update the source machine’s server to use private VMs.";
}

/** Checks a draft’s source project without creating a thread. The move still validates its checkout. */
export function useNewPrivateVmEligibility(input: NewPrivateVmSource): string | null {
  const { enabled, project, provider } = input;
  const session = useAtomValue(managedRelaySessionAtom);
  const gateway = useClaudeVmGatewayStatus(enabled && provider?.driver === "claudeAgent");
  const sourceBlocker =
    newPrivateVmSourceBlocker(input, session !== null) ??
    claudeVmGatewayBlock(gateway.data, {
      driver: provider?.driver,
      inVm: false,
      canOpenSettings: true,
    })?.message ??
    null;
  const host = useAtomValue<{ readonly unavailableReason: string | null }>(
    enabled && sourceBlocker === null
      ? threadVmControls.draftLaunchConfigurationAtom
      : inactiveHost,
  );
  const canonicalKey = project?.repositoryIdentity?.canonicalKey;
  const canCheckRepository = enabled && sourceBlocker === null && host.unavailableReason === null;
  const repositoryAtom = useMemo(() => {
    if (!canCheckRepository || !session || !canonicalKey) return inactiveRepository;
    return connectionAtomRuntime
      .atom(
        Effect.gen(function* () {
          const clerkToken = yield* session.readClerkToken();
          if (!clerkToken) {
            return yield* new ManagedRelaySessionError({
              message: "The Launchpad Connect session token is unavailable.",
            });
          }
          const relay = yield* ManagedRelayTenancy.ManagedRelayTenancyClient;
          return (yield* relay.lookupRepository({ clerkToken, canonicalKey })).match !== null;
        }),
      )
      .pipe(Atom.setIdleTTL(0));
  }, [canCheckRepository, session, canonicalKey]);
  const repository = useAtomValue(repositoryAtom);
  return (
    sourceBlocker ??
    host.unavailableReason ??
    (canonicalKey
      ? threadVmRepositoryBlocker(repository)
      : "Choose a Git project with a remote to start in a private VM.")
  );
}

import type { RelayClaudeVmGateway, RelayOrgRole } from "@t3tools/contracts/relay";
import * as Effect from "effect/Effect";
import { Atom, type AtomRegistry } from "effect/unstable/reactivity";

import * as ManagedRelayTenancy from "./managedRelayTenancy.ts";
import { requireClerkToken } from "./managedRelayState.ts";

export interface ClaudeVmGatewaySnapshot {
  readonly gateway: RelayClaudeVmGateway;
  readonly organizationId: string;
  readonly role: RelayOrgRole;
}

export interface ClaudeVmGatewayBlock {
  readonly message: string;
  readonly openSettings: boolean;
}

export function createClaudeVmGatewayQuery(
  runtime: Atom.AtomRuntime<ManagedRelayTenancy.ManagedRelayTenancyClient>,
) {
  const gatewayAtom = Atom.family((accountId: string) =>
    runtime
      .atom((get) =>
        Effect.gen(function* () {
          const clerkToken = yield* requireClerkToken(get, accountId);
          const relay = yield* ManagedRelayTenancy.ManagedRelayTenancyClient;
          const { gateway, membership } = yield* Effect.all(
            {
              gateway: relay.getClaudeVmGateway({ clerkToken }),
              membership: relay.getOrganization({ clerkToken }),
            },
            { concurrency: "unbounded" },
          );
          const snapshot: ClaudeVmGatewaySnapshot = {
            gateway,
            organizationId: membership.organization.organizationId,
            role: membership.role,
          };
          return snapshot;
        }),
      )
      .pipe(
        Atom.swr({ staleTime: 15_000, revalidateOnMount: true }),
        Atom.setIdleTTL(5 * 60_000),
        Atom.withLabel(`managed-relay:claude-vm-gateway:${accountId}`),
      ),
  );
  return {
    gatewayAtom,
    refresh(registry: AtomRegistry.AtomRegistry, accountId: string): void {
      registry.refresh(gatewayAtom(accountId));
    },
  };
}

export function claudeVmGatewayBlock(
  snapshot: ClaudeVmGatewaySnapshot | null,
  input: {
    readonly driver: string | undefined;
    readonly inVm: boolean;
    readonly canOpenSettings: boolean;
  },
): ClaudeVmGatewayBlock | null {
  const status = snapshot?.gateway.status;
  if (
    input.driver !== "claudeAgent" ||
    !snapshot ||
    (status !== "disconnected" && !(input.inVm && status === "failing"))
  )
    return null;
  if (snapshot.role !== "admin")
    return { message: "Ask an admin to connect Claude for VMs.", openSettings: false };
  return input.canOpenSettings
    ? { message: "Connect Claude for VMs in Organization settings.", openSettings: true }
    : {
        message: "Connect Claude for VMs in Organization settings on your computer.",
        openSettings: false,
      };
}

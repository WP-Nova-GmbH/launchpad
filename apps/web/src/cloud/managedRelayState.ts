import { useAtomValue } from "@effect/atom-react";
import {
  type ClaudeVmGatewaySnapshot,
  createClaudeVmGatewayQuery,
  createManagedRelayQueryManager,
  createOrganizationSkillSuggestions,
  createManagedRelayOrganizationCatalogQueryManager,
  createThreadVmRepositoryEligibility,
  deregisterManagedRelayEnvironment,
  type ManagedRelayOrganizationCatalogSnapshot,
  ManagedRelay,
  ManagedRelayTenancy,
  managedRelaySessionAtom,
  readManagedRelaySnapshotState,
} from "@t3tools/client-runtime/relay";
import {
  createAtomCommandScheduler,
  createRuntimeCommand,
} from "@t3tools/client-runtime/state/runtime";
import type {
  RelayClientDeviceRecord,
  RelayClientEnvironmentRecord,
} from "@t3tools/contracts/relay";
import type { EnvironmentId } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import { AsyncResult, Atom, AtomRegistry } from "effect/unstable/reactivity";
import { useCallback, useEffect } from "react";

import { runtime } from "../lib/runtime";
import { connectionAtomRuntime } from "../connection/runtime";
import { appAtomRegistry } from "../rpc/atomRegistry";

const managedRelayAtomRuntime = Atom.runtime(
  Layer.effect(
    ManagedRelay.ManagedRelayClient,
    runtime.contextEffect.pipe(
      Effect.map((context) => Context.get(context, ManagedRelay.ManagedRelayClient)),
    ),
  ),
);

const managedRelayTenancyAtomRuntime = Atom.runtime(
  Layer.effect(
    ManagedRelayTenancy.ManagedRelayTenancyClient,
    runtime.contextEffect.pipe(
      Effect.map((context) => Context.get(context, ManagedRelayTenancy.ManagedRelayTenancyClient)),
    ),
  ),
);

const managedRelayQueryManager = createManagedRelayQueryManager(managedRelayAtomRuntime);
export const threadVmRepositoryEligibilityAtom =
  createThreadVmRepositoryEligibility(connectionAtomRuntime);
const managedRelayOrganizationCatalogQueryManager =
  createManagedRelayOrganizationCatalogQueryManager(managedRelayTenancyAtomRuntime);
const workflowOrganizationCatalogQueryManager = createManagedRelayOrganizationCatalogQueryManager(
  managedRelayTenancyAtomRuntime,
  { allowMissingProjects: true },
);

const claudeVmGatewayQuery = createClaudeVmGatewayQuery(managedRelayTenancyAtomRuntime);

const managedRelayMutationScheduler = createAtomCommandScheduler();

export const deregisterManagedRelayEnvironmentCommand = createRuntimeCommand(
  managedRelayAtomRuntime,
  {
    label: "web:managed-relay:deregister-environment",
    scheduler: managedRelayMutationScheduler,
    concurrency: {
      mode: "serial",
      key: (input: { readonly accountId: string; readonly environmentId: EnvironmentId }) =>
        input.accountId,
    },
    execute: (input, registry) => deregisterManagedRelayEnvironment(registry, input),
  },
);

const EMPTY_ENVIRONMENTS_ATOM = Atom.make(
  AsyncResult.success<ReadonlyArray<RelayClientEnvironmentRecord>>([]),
).pipe(Atom.keepAlive, Atom.withLabel("managed-relay:web:environments:null"));

const EMPTY_DEVICES_ATOM = Atom.make(
  AsyncResult.success<ReadonlyArray<RelayClientDeviceRecord>>([]),
).pipe(Atom.keepAlive, Atom.withLabel("managed-relay:web:devices:null"));

const EMPTY_ORGANIZATION_CATALOG_ATOM = Atom.make(
  AsyncResult.initial<ManagedRelayOrganizationCatalogSnapshot, never>(false),
).pipe(Atom.keepAlive, Atom.withLabel("managed-relay:web:organization-catalog:null"));

const EMPTY_CLAUDE_VM_GATEWAY_ATOM = Atom.make(
  AsyncResult.initial<ClaudeVmGatewaySnapshot, never>(false),
).pipe(Atom.keepAlive, Atom.withLabel("managed-relay:web:claude-vm-gateway:null"));

export function useClaudeVmGatewayStatus(enabled = true) {
  const session = useAtomValue(managedRelaySessionAtom);
  const accountId = enabled ? (session?.accountId ?? null) : null;
  const result = useAtomValue(
    accountId ? claudeVmGatewayQuery.gatewayAtom(accountId) : EMPTY_CLAUDE_VM_GATEWAY_ATOM,
  );
  const refresh = useCallback(async () => {
    if (!accountId) return null;
    claudeVmGatewayQuery.refresh(appAtomRegistry, accountId);
    const exit = await Effect.runPromise(
      AtomRegistry.getResult(appAtomRegistry, claudeVmGatewayQuery.gatewayAtom(accountId), {
        suspendOnWaiting: true,
      }).pipe(Effect.exit),
    );
    return Exit.isSuccess(exit) ? exit.value : null;
  }, [accountId]);
  return { ...readManagedRelaySnapshotState(result), refresh };
}

export function useManagedRelayEnvironments() {
  const session = useAtomValue(managedRelaySessionAtom);
  const accountId = session?.accountId ?? null;
  const atom = accountId
    ? managedRelayQueryManager.environmentsAtom(accountId)
    : EMPTY_ENVIRONMENTS_ATOM;
  const result = useAtomValue(atom);
  const snapshot = readManagedRelaySnapshotState(result);
  useEffect(() => {
    if (snapshot.error) {
      console.error("[t3-cloud] Relay environment listing failed", {
        message: snapshot.error,
        traceId: snapshot.errorTraceId,
      });
    }
  }, [snapshot.error, snapshot.errorTraceId]);
  const refresh = useCallback(() => {
    if (accountId) {
      managedRelayQueryManager.refreshEnvironments(appAtomRegistry, accountId);
    }
  }, [accountId]);

  return {
    ...snapshot,
    accountId,
    refresh,
  };
}

export function useManagedRelayDevices() {
  const session = useAtomValue(managedRelaySessionAtom);
  const accountId = session?.accountId ?? null;
  const atom = accountId ? managedRelayQueryManager.devicesAtom(accountId) : EMPTY_DEVICES_ATOM;
  const result = useAtomValue(atom);
  const snapshot = readManagedRelaySnapshotState(result);
  useEffect(() => {
    if (snapshot.error) {
      console.error("[t3-cloud] Relay device listing failed", {
        message: snapshot.error,
        traceId: snapshot.errorTraceId,
      });
    }
  }, [snapshot.error, snapshot.errorTraceId]);
  const refresh = useCallback(() => {
    if (accountId) {
      managedRelayQueryManager.refreshDevices(appAtomRegistry, accountId);
    }
  }, [accountId]);

  return {
    ...snapshot,
    accountId,
    refresh,
  };
}

export function refreshManagedRelayOrganizationCatalog(accountId: string): void {
  managedRelayOrganizationCatalogQueryManager.refresh(appAtomRegistry, accountId);
  workflowOrganizationCatalogQueryManager.refresh(appAtomRegistry, accountId);
}

export function useManagedRelayOrganizationCatalog(options?: {
  readonly allowMissingProjects?: boolean;
  readonly enabled?: boolean;
}) {
  const session = useAtomValue(managedRelaySessionAtom);
  const accountId = options?.enabled === false ? null : (session?.accountId ?? null);
  const manager = options?.allowMissingProjects
    ? workflowOrganizationCatalogQueryManager
    : managedRelayOrganizationCatalogQueryManager;
  const atom = accountId ? manager.catalogAtom(accountId) : EMPTY_ORGANIZATION_CATALOG_ATOM;
  const result = useAtomValue(atom);
  const snapshot = readManagedRelaySnapshotState(result);
  useEffect(() => {
    if (snapshot.error) {
      console.error("[t3-cloud] Relay organization catalog listing failed", {
        message: snapshot.error,
        traceId: snapshot.errorTraceId,
      });
    }
  }, [snapshot.error, snapshot.errorTraceId]);
  const refresh = useCallback(async () => {
    if (!accountId) return;
    manager.refresh(appAtomRegistry, accountId);
    // Consumers that verify access must wait for the new read, including when
    // the atom is still exposing cached repositories during revalidation.
    await Effect.runPromise(
      AtomRegistry.getResult(appAtomRegistry, manager.catalogAtom(accountId), {
        suspendOnWaiting: true,
      }).pipe(Effect.exit),
    );
  }, [accountId, manager]);

  return {
    ...snapshot,
    accountId,
    refresh,
  };
}

const organizationSkillSuggestions = createOrganizationSkillSuggestions(
  managedRelayTenancyAtomRuntime,
);
export function useOrganizationSkillSuggestions(open: boolean, organizationId?: string) {
  const session = useAtomValue(managedRelaySessionAtom);
  const result = useAtomValue(
    organizationSkillSuggestions(open ? (session?.accountId ?? null) : null, organizationId),
  );
  const snapshot = readManagedRelaySnapshotState(result);
  return snapshot.error ? { ...snapshot, data: null } : snapshot;
}

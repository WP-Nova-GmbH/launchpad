import { setManagedRelaySession } from "@t3tools/client-runtime/relay";
import type { ServerConfig } from "@t3tools/contracts";
import {
  RelayOrganizationId,
  RelayRepositoryId,
  type RelayLookupRepositoryResponse,
} from "@t3tools/contracts/relay";
import { act } from "react";
import { create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, expect, it, vi } from "vite-plus/test";

import { AppAtomRegistryProvider, appAtomRegistry } from "../rpc/atomRegistry";
import { privateVmBranchRepository, useNewPrivateVmEligibility } from "./newPrivateVmEligibility";

const fixtures = vi.hoisted(() => ({
  lookupRepository: vi.fn(),
  markHostReady: () => {},
  gatewayStatus: "connected" as "connected" | "disconnected",
}));

vi.mock("./publicConfig", () => ({ hasCloudPublicConfig: () => true }));
vi.mock("./managedRelayState", () => ({
  useClaudeVmGatewayStatus: (enabled: boolean) => ({
    data: enabled
      ? {
          role: "member",
          organizationId: "org",
          gateway: { status: fixtures.gatewayStatus, errorCode: null, epoch: 1 },
        }
      : null,
    error: null,
    isPending: false,
  }),
}));
vi.mock("../state/threads", async () => {
  const { Atom } = await import("effect/unstable/reactivity");
  const { appAtomRegistry } = await import("../rpc/atomRegistry");
  const draftLaunchConfigurationAtom = Atom.make({
    unavailableReason: "VM host not configured" as string | null,
  });
  fixtures.markHostReady = () =>
    appAtomRegistry.set(draftLaunchConfigurationAtom, { unavailableReason: null });
  return { threadVmControls: { draftLaunchConfigurationAtom } };
});
vi.mock("../connection/runtime", async () => {
  const { ManagedRelayTenancy } = await import("@t3tools/client-runtime/relay");
  const { Atom } = await import("effect/unstable/reactivity");
  const Effect = await import("effect/Effect");
  const Layer = await import("effect/Layer");
  return {
    connectionAtomRuntime: Atom.runtime(
      Layer.mock(ManagedRelayTenancy.ManagedRelayTenancyClient)({
        relayUrl: "https://relay.example.test",
        lookupRepository: (args) => Effect.promise(() => fixtures.lookupRepository(args)),
      }),
    ),
  };
});

const source = {
  project: {
    repositoryIdentity: {
      canonicalKey: "github.com/acme/project",
      locator: {
        source: "git-remote",
        remoteName: "origin",
        remoteUrl: "git@github.com:acme/project.git",
      },
    },
  },
  provider: { instanceId: "codex", driver: "codex" },
  connected: true,
  serverConfig: {
    environment: { capabilities: { threadMoves: true, threadMoveSourceMessageId: true } },
  } as ServerConfig,
} as const;

let renderer: ReactTestRenderer | undefined;

it("offers only the project's verified remote without copying the URL into a draft", () => {
  const { repositoryIdentity } = source.project;
  expect(privateVmBranchRepository(repositoryIdentity, source.serverConfig)).toBeNull();
  const serverConfig = {
    ...source.serverConfig,
    environment: {
      ...source.serverConfig.environment,
      capabilities: {
        ...source.serverConfig.environment.capabilities,
        threadVmBranchStart: true as const,
      },
    },
  };
  expect(privateVmBranchRepository(null, serverConfig)).toBeNull();
  expect(
    privateVmBranchRepository(
      { ...repositoryIdentity, canonicalKey: "https://git.example/repo" },
      serverConfig,
    ),
  ).toBeNull();
  expect(privateVmBranchRepository(repositoryIdentity, serverConfig)).toEqual({
    canonicalKey: repositoryIdentity.canonicalKey,
    remoteName: "origin",
  });
});

const claude = { instanceId: "claudeAgent", driver: "claudeAgent" };

function show(
  enabled: boolean,
  serverConfig = source.serverConfig,
  provider: { readonly instanceId: string; readonly driver: string } = source.provider,
) {
  return (
    <AppAtomRegistryProvider>
      <Probe enabled={enabled} serverConfig={serverConfig} provider={provider} />
    </AppAtomRegistryProvider>
  );
}

function Probe({
  enabled,
  serverConfig,
  provider,
}: {
  readonly enabled: boolean;
  readonly serverConfig: ServerConfig;
  readonly provider: { readonly instanceId: string; readonly driver: string };
}) {
  return (
    <p>
      {useNewPrivateVmEligibility({ ...source, enabled, serverConfig, provider }) ??
        "Private VM available"}
    </p>
  );
}

afterEach(async () => {
  await act(async () => renderer?.unmount());
  appAtomRegistry.reset();
  vi.unstubAllGlobals();
  fixtures.lookupRepository.mockReset();
  fixtures.gatewayStatus = "connected";
});

it("only checks repository access after the picker is open and the VM host is ready", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  setManagedRelaySession(appAtomRegistry, {
    accountId: "account",
    readClerkToken: async () => "test-token",
  });
  fixtures.lookupRepository.mockResolvedValue({
    match: null,
  } satisfies RelayLookupRepositoryResponse);

  await act(async () => {
    renderer = create(show(false));
  });
  expect(fixtures.lookupRepository).not.toHaveBeenCalled();
  await act(async () => renderer?.update(show(true)));
  expect(renderer?.root.findByType("p").children).toEqual(["VM host not configured"]);
  expect(fixtures.lookupRepository).not.toHaveBeenCalled();

  await act(async () => fixtures.markHostReady());
  expect(fixtures.lookupRepository).toHaveBeenCalledExactlyOnceWith({
    clerkToken: "test-token",
    canonicalKey: "github.com/acme/project",
  });
  expect(renderer?.root.findByType("p").children).toEqual([
    "Register this repository in Organization settings or ask an admin for access.",
  ]);

  await act(async () => renderer?.update(show(false)));
  fixtures.lookupRepository.mockResolvedValue({
    match: {
      repository: {
        repositoryId: RelayRepositoryId.make("repo"),
        organizationId: RelayOrganizationId.make("org"),
        name: "Project",
        canonicalKeys: [source.project.repositoryIdentity.canonicalKey],
        createdAt: "2026-01-01",
      },
      role: "maintainer",
    },
  } satisfies RelayLookupRepositoryResponse);
  await act(async () => renderer?.update(show(true)));
  await act(async () => fixtures.markHostReady());
  expect(renderer?.root.findByType("p").children).toEqual(["Private VM available"]);
});

it("keeps new private VMs unavailable on sources that cannot identify the queued move", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  setManagedRelaySession(appAtomRegistry, {
    accountId: "account",
    readClerkToken: async () => "test-token",
  });
  const legacySource = { environment: { capabilities: { threadMoves: true } } } as ServerConfig;

  await act(async () => fixtures.markHostReady());
  await act(async () => {
    renderer = create(show(true, legacySource));
  });

  expect(renderer?.root.findByType("p").children).toEqual([
    "Update the source machine’s server to use private VMs.",
  ]);
  expect(fixtures.lookupRepository).not.toHaveBeenCalled();
});

it("holds a new Claude VM thread until Claude for VMs is connected", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  setManagedRelaySession(appAtomRegistry, {
    accountId: "account",
    readClerkToken: async () => "test-token",
  });
  fixtures.gatewayStatus = "disconnected";

  await act(async () => {
    renderer = create(show(true, source.serverConfig, claude));
  });
  expect(renderer?.root.findByType("p").children).toEqual([
    "Ask an admin to connect Claude for VMs.",
  ]);
  await act(async () => renderer?.update(show(true, source.serverConfig, source.provider)));
  expect(renderer?.root.findByType("p").children).toEqual(["VM host not configured"]);

  fixtures.gatewayStatus = "connected";
  await act(async () => renderer?.update(show(true, source.serverConfig, claude)));
  expect(renderer?.root.findByType("p").children).toEqual(["VM host not configured"]);
  expect(fixtures.lookupRepository).not.toHaveBeenCalled();
});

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
import { useNewPrivateVmEligibility } from "./newPrivateVmEligibility";

const fixtures = vi.hoisted(() => ({ lookupRepository: vi.fn(), markHostReady: () => {} }));

vi.mock("./publicConfig", () => ({ hasCloudPublicConfig: () => true }));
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

function show(enabled: boolean, serverConfig = source.serverConfig) {
  return (
    <AppAtomRegistryProvider>
      <Probe enabled={enabled} serverConfig={serverConfig} />
    </AppAtomRegistryProvider>
  );
}

function Probe({
  enabled,
  serverConfig,
}: {
  readonly enabled: boolean;
  readonly serverConfig: ServerConfig;
}) {
  return (
    <p>
      {useNewPrivateVmEligibility({ ...source, enabled, serverConfig }) ?? "Private VM available"}
    </p>
  );
}

afterEach(async () => {
  await act(async () => renderer?.unmount());
  appAtomRegistry.reset();
  vi.unstubAllGlobals();
  fixtures.lookupRepository.mockReset();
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

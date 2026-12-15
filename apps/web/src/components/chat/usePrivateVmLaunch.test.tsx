import {
  CommandId,
  EnvironmentId,
  MessageId,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
  type ThreadMoveQueueEntry,
  type ThreadPromptQueue,
} from "@t3tools/contracts";
import type { RelayPortableThreadPlacement } from "@t3tools/contracts/relay";
import { emptyThreadPromptQueue } from "@t3tools/shared/threadPromptQueue";
import { PortableThreadVmNotReadyError } from "@t3tools/client-runtime/relay/portableThreadLibrary";
import * as Cause from "effect/Cause";
import * as Option from "effect/Option";
import { AsyncResult } from "effect/unstable/reactivity";
import { act, useLayoutEffect } from "react";
import { create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { DraftId, useComposerDraftStore } from "../../composerDraftStore";
import { discardSidebarComposerDraft } from "../../lib/composerDraftUploads";
import {
  type PrivateVmLaunch,
  readPrivateVmLaunch,
  writePrivateVmLaunch,
} from "../../lib/privateVmLaunch";
import { usePrivateVmStartup } from "./usePrivateVmLaunch";

const fixtures = vi.hoisted(() => ({
  account: { accountId: "user" },
  relayUrl: "https://relay.example.test",
  placement: null as RelayPortableThreadPlacement | null,
  sourceSupportsMoves: true,
  sourceSupportsBranchStart: true,
  relayLaunchConfiguration: {
    isPending: false,
    startFromBranch: true,
    unavailableReason: null as string | null,
    moveEnvironmentFiles: true,
  },
  sourceSnapshot: {
    status: "empty",
    sequence: 0,
    queue: undefined as ThreadPromptQueue | undefined,
  },
  connection: { phase: "connected" } as { phase: string; error?: string },
  navigate: vi.fn(),
  prepareAttachments: vi.fn(),
  releaseDraftAttachments: vi.fn(),
  actions: {
    create: vi.fn(),
    enqueueMove: vi.fn(),
    cancelMove: vi.fn(),
    cancelActiveMove: vi.fn(),
    getLocalCommandReceipt: vi.fn(),
    getCommandReceipt: vi.fn(),
    openPortableThreadChat: vi.fn(),
    refreshPlacement: vi.fn(),
    queueReceipt: vi.fn(),
    startTurn: vi.fn(),
    checkLocation: vi.fn(),
    retryNow: vi.fn(),
  },
}));

vi.mock("@effect/atom-react", () => ({
  useAtomValue: (value: unknown, select?: (value: unknown) => unknown) =>
    select ? select(value) : value,
}));
vi.mock("@t3tools/client-runtime/relay", async (original) => {
  const { claudeVmGatewayBlock, threadVmRepositoryBlocker } =
    await original<typeof import("@t3tools/client-runtime/relay")>();
  return {
    claudeVmGatewayBlock,
    threadVmRepositoryBlocker,
    managedRelaySessionAtom: fixtures.account,
  };
});
vi.mock("@tanstack/react-router", () => ({ useNavigate: () => fixtures.navigate }));
vi.mock("../../cloud/managedRelayState", () => {
  const eligible = AsyncResult.success(true);
  return {
    threadVmRepositoryEligibilityAtom: () => eligible,
    useClaudeVmGatewayStatus: () => ({ data: null, error: null, isPending: false }),
  };
});
vi.mock("../../connection/catalog", () => ({ environmentCatalog: { retryNow: "retryNow" } }));
vi.mock("../../lib/attachmentUploadQueue", () => ({
  releaseDraftAttachments: fixtures.releaseDraftAttachments,
}));
vi.mock("../../lib/newPrivateVmAttachments", () => ({
  preparePrivateVmAttachments: fixtures.prepareAttachments,
  PrivateVmAttachmentNeedsReattach: class extends Error {},
}));
vi.mock("../../lib/movedThreadDraft", () => ({ recoverMovedDraftFile: async () => null }));
vi.mock("../../rpc/atomRegistry", () => ({
  appAtomRegistry: {
    get: (atom: unknown) =>
      atom === fixtures.account
        ? fixtures.account
        : {
            session: fixtures.account,
            relayUrl: fixtures.relayUrl,
            placements: new Map(
              fixtures.placement ? [[fixtures.placement.threadId, fixtures.placement]] : [],
            ),
          },
    refresh: vi.fn(),
  },
}));
vi.mock("../../state/thread-move-submissions", () => ({
  threadMoveRelayUrl: () => fixtures.relayUrl,
}));
vi.mock("../../state/environments", () => ({
  useEnvironment: (environmentId: string | null) =>
    environmentId
      ? {
          connection: fixtures.connection,
          serverConfig: {
            environment: {
              capabilities: {
                threadMoveSourceMessageId: fixtures.sourceSupportsMoves,
                threadVmBranchStart: fixtures.sourceSupportsBranchStart,
              },
            },
          },
        }
      : null,
}));
vi.mock("../../state/threads", () => ({
  environmentThreadDetails: {
    stateAtom: () => ({
      status: fixtures.sourceSnapshot.status,
      snapshotSequence: fixtures.sourceSnapshot.sequence,
      data: fixtures.sourceSnapshot.queue
        ? Option.some({ promptQueue: fixtures.sourceSnapshot.queue })
        : Option.none(),
    }),
  },
  openPortableThreadChat: "openPortableThreadChat",
  portableThreadLibrary: {
    cancelActiveMove: "cancelActiveMove",
    refreshPlacement: "refreshPlacement",
    queueReceipt: "queueReceipt",
  },
  threadEnvironment: {
    create: "create",
    enqueueMove: "enqueueMove",
    cancelMove: "cancelMove",
    getLocalCommandReceipt: "getLocalCommandReceipt",
    getCommandReceipt: "getCommandReceipt",
    startTurn: "startTurn",
  },
  threadVmControls: {
    checkLocation: "checkLocation",
    refresh: vi.fn(),
    get draftLaunchConfigurationAtom() {
      return fixtures.relayLaunchConfiguration;
    },
  },
}));
vi.mock("../../state/use-atom-command", () => ({
  useAtomCommand: (action: keyof typeof fixtures.actions) => fixtures.actions[action],
}));
vi.mock("./ThreadVmControls", () => ({
  useThreadMovePlacement: (_source: unknown, _thread: unknown, enabled: boolean) =>
    enabled ? fixtures.placement : undefined,
}));
vi.mock("./ThreadMoveQueueItem", () => ({ ThreadMoveQueueItem: () => null }));

const threadId = ThreadId.make("new-thread");
const source = { environmentId: EnvironmentId.make("mac"), threadId };
const target = { environmentId: EnvironmentId.make("private-vm"), threadId };
const restoredTarget = { environmentId: EnvironmentId.make("restored-vm"), threadId };
const projectId = ProjectId.make("project");
const repository = { canonicalKey: "github.com/test/project", remoteName: "upstream" };
const draftId = DraftId.make("new-vm-draft");
const createdAt = "2026-12-01T10:00:00Z";
const draftText = "Add the requested setting.";
const launch: PrivateVmLaunch = {
  accountId: fixtures.account.accountId,
  relayUrl: fixtures.relayUrl,
  sourceEnvironmentId: source.environmentId,
  projectId,
  branch: "main",
  title: "Add the setting",
  createCommandId: CommandId.make("create-thread"),
  move: {
    type: "thread.move.enqueue",
    threadId,
    commandId: CommandId.make("move-thread"),
    messageId: MessageId.make("move-message"),
    destination: { kind: "vm" },
    position: "next",
    createdAt,
  },
  prompt: {
    type: "thread.turn.start",
    threadId,
    commandId: CommandId.make("first-message"),
    message: {
      messageId: MessageId.make("first-message-body"),
      text: draftText,
      role: "user",
      attachments: [],
    },
    modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-6.1-sol" },
    runtimeMode: "full-access",
    interactionMode: "default",
    createdAt,
  },
  phase: "create",
};

const activeMove = {
  operationId: "vm-move-operation",
  sourceEnvironmentId: source.environmentId,
  sourceGeneration: 1,
  sourceMessageId: launch.move.messageId,
  sourceKind: "environment",
  destinationEnvironmentId: target.environmentId,
  destinationProjectId: "vm-project",
  destinationKind: "vm",
  phase: "preparing",
  cancellationMode: "direct",
} as const satisfies NonNullable<RelayPortableThreadPlacement["activeMove"]>;

const origin: RelayPortableThreadPlacement = {
  threadId,
  organizationId: "org",
  repositoryId: "repo",
  ownerUserId: fixtures.account.accountId,
  environmentId: source.environmentId,
  projectId,
  generation: 1,
  operationId: activeMove.operationId,
  activeMove,
};

const completed: RelayPortableThreadPlacement = {
  ...origin,
  environmentId: target.environmentId,
  projectId: activeMove.destinationProjectId,
  generation: 2,
  operationId: null,
  activeMove: null,
  lastCompletedMove: {
    sourceEnvironmentId: source.environmentId,
    sourceGeneration: 1,
    sourceMessageId: launch.move.messageId,
    destinationEnvironmentId: target.environmentId,
    destinationKind: "vm",
  },
};

const pendingPromptReceipt = {
  relay: { commandId: launch.prompt.commandId, position: 1, receipt: null },
};
const acceptedPromptReceipt = {
  relay: { ...pendingPromptReceipt.relay, receipt: { status: "accepted", sequence: 3 } },
};
const success = <Value,>(value: Value) => ({ _tag: "Success", value }) as const;
const failure = (message: string) =>
  ({ _tag: "Failure", cause: Cause.fail(new Error(message)) }) as const;

let renderer: ReactTestRenderer | undefined;
let startup: ReturnType<typeof usePrivateVmStartup>;

function Probe() {
  const state = usePrivateVmStartup({
    ...source,
    checkoutPath: "/project",
    repository,
    queue: fixtures.sourceSnapshot.queue,
  });
  useLayoutEffect(() => {
    startup = state;
  });
  return null;
}

async function mount() {
  await act(async () => {
    renderer = create(<Probe />);
  });
}

async function unmount() {
  await act(async () => renderer?.unmount());
  renderer = undefined;
}

async function updatePlacement(placement: RelayPortableThreadPlacement) {
  fixtures.placement = placement;
  await act(async () => renderer?.update(<Probe />));
}

async function updateSourceQueue(sequence: number, entries: readonly ThreadMoveQueueEntry[]) {
  fixtures.sourceSnapshot = {
    status: "live",
    sequence,
    queue: { ...emptyThreadPromptQueue(), entries },
  };
  await act(async () => renderer?.update(<Probe />));
}

beforeEach(() => {
  const values = new Map<string, string>();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal(
    "window",
    Object.assign(new EventTarget(), {
      localStorage: {
        getItem: (key: string) => values.get(key) ?? null,
        setItem: (key: string, value: string) => values.set(key, value),
        removeItem: (key: string) => values.delete(key),
      },
    }),
  );
  let lock = Promise.resolve();
  vi.stubGlobal("navigator", {
    locks: {
      request: (_key: string, action: () => Promise<void>) => {
        const next = lock.then(action);
        lock = next.catch(() => {});
        return next;
      },
    },
  });
  fixtures.placement = origin;
  fixtures.sourceSupportsMoves = true;
  fixtures.sourceSupportsBranchStart = true;
  fixtures.relayLaunchConfiguration = {
    isPending: false,
    startFromBranch: true,
    unavailableReason: null,
    moveEnvironmentFiles: true,
  };
  fixtures.sourceSnapshot = { status: "empty", sequence: 0, queue: undefined };
  fixtures.connection = { phase: "connected" };
  fixtures.actions.getLocalCommandReceipt.mockResolvedValue(success({ status: "unknown" }));
  fixtures.actions.getCommandReceipt.mockResolvedValue(success({ status: "unknown" }));
  fixtures.actions.create.mockResolvedValue(success({}));
  fixtures.actions.enqueueMove.mockResolvedValue(success({}));
  fixtures.actions.openPortableThreadChat.mockResolvedValue(success(target));
  fixtures.actions.refreshPlacement.mockImplementation(async () => success(fixtures.placement));
  fixtures.actions.queueReceipt.mockResolvedValue(success(null));
  fixtures.prepareAttachments.mockResolvedValue([]);
  fixtures.actions.startTurn.mockResolvedValue(success(acceptedPromptReceipt));
  useComposerDraftStore
    .getState()
    .setProjectDraftThreadId({ environmentId: source.environmentId, projectId }, draftId, {
      threadId,
    });
  useComposerDraftStore.getState().setPrompt(draftId, draftText);
});

afterEach(async () => {
  await unmount();
  useComposerDraftStore.getState().clearDraftThread(draftId);
  useComposerDraftStore.getState().clearDraftThread(target);
  useComposerDraftStore.getState().clearDraftThread(restoredTarget);
  vi.resetAllMocks();
  vi.unstubAllGlobals();
});

describe("starting a private VM from a draft", () => {
  const startFrom = { repository, remoteBranch: "main", newBranch: "fix/topic" };
  const branchLaunch: PrivateVmLaunch = {
    ...launch,
    phase: "moving",
    move: { ...launch.move, destination: { kind: "vm", startFrom } },
  };
  it("keeps a selected branch off a relay that would drop the selection", async () => {
    fixtures.relayLaunchConfiguration.startFromBranch = false;
    writePrivateVmLaunch(threadId, branchLaunch);
    await mount();
    expect(fixtures.actions.enqueueMove).not.toHaveBeenCalled();
    expect(readPrivateVmLaunch(threadId)?.error).toMatch(/update launchpad connect/i);
    await act(async () => startup.requestCancel());
    await unmount();
    writePrivateVmLaunch(threadId, { ...launch, phase: "moving" });
    await mount();
    expect(fixtures.actions.enqueueMove).toHaveBeenCalledExactlyOnceWith({
      environmentId: source.environmentId,
      input: launch.move,
    });
  });
  it.each([false, true])(
    "gates branch dispatch on the source capability with a prior attempt=%s",
    async (moveDispatched) => {
      fixtures.sourceSupportsBranchStart = false;
      writePrivateVmLaunch(threadId, { ...branchLaunch, moveDispatched });
      await mount();
      expect(fixtures.actions.enqueueMove).not.toHaveBeenCalled();
      expect(readPrivateVmLaunch(threadId)?.error).toMatch(/update the source machine/i);
      fixtures.sourceSupportsBranchStart = true;
      await act(async () => startup.retry());
      expect(fixtures.actions.enqueueMove).toHaveBeenCalledExactlyOnceWith({
        environmentId: source.environmentId,
        input: branchLaunch.move,
      });
    },
  );

  it.each([
    { remoteBranch: "main" },
    { ...startFrom, repository: { ...repository, remoteName: "origin" } },
    { ...startFrom, repository: { ...repository, canonicalKey: "github.com/test/fork" } },
  ])(
    "returns an unbound or outdated branch start to the draft on cancellation %j",
    async (stale) => {
      writePrivateVmLaunch(threadId, {
        ...branchLaunch,
        move: { ...launch.move, destination: { kind: "vm", startFrom: stale } },
      });
      await mount();
      expect(fixtures.actions.enqueueMove).not.toHaveBeenCalled();
      expect(readPrivateVmLaunch(threadId)?.error).toMatch(/choose a branch again/i);
      await act(async () => startup.requestCancel());
      expect(readPrivateVmLaunch(threadId)).toBeNull();
      expect(useComposerDraftStore.getState().getComposerDraft(draftId)?.prompt).toBe(draftText);
    },
  );

  it("reconciles an accepted branch move before checking changed capabilities", async () => {
    fixtures.sourceSupportsBranchStart = false;
    fixtures.actions.getCommandReceipt.mockResolvedValue(
      success({ status: "accepted", sequence: 2 }),
    );
    writePrivateVmLaunch(threadId, { ...branchLaunch, moveDispatched: true });
    await mount();
    expect(readPrivateVmLaunch(threadId)?.moveAccepted).toBe(true);
    expect(fixtures.actions.enqueueMove).not.toHaveBeenCalled();
  });

  it("keeps a saved launch off an older source machine", async () => {
    writePrivateVmLaunch(threadId, { ...launch, phase: "moving", moveDispatched: true });
    fixtures.sourceSupportsMoves = false;
    await mount();
    expect(fixtures.actions.enqueueMove).not.toHaveBeenCalled();
    expect(readPrivateVmLaunch(threadId)?.error).toMatch(/update the source machine/i);
    expect(useComposerDraftStore.getState().getComposerDraft(draftId)?.prompt).toBe(draftText);
  });

  it("keeps an unresolved move from being sent to a relay that lacks draft launch support", async () => {
    writePrivateVmLaunch(threadId, { ...launch, phase: "moving", moveDispatched: true });
    fixtures.relayLaunchConfiguration = {
      isPending: false,
      startFromBranch: false,
      unavailableReason: "Update Launchpad Connect to start new threads in private VMs.",
      moveEnvironmentFiles: false,
    };
    await mount();
    expect(fixtures.actions.enqueueMove).not.toHaveBeenCalled();
    expect(readPrivateVmLaunch(threadId)?.error).toMatch(/update launchpad connect/i);
  });

  it("keeps even an empty file selection off an older relay during direct draft startup", async () => {
    fixtures.placement = null;
    fixtures.relayLaunchConfiguration.moveEnvironmentFiles = false;
    writePrivateVmLaunch(threadId, {
      ...launch,
      phase: "moving",
      move: {
        ...launch.move,
        destination: {
          kind: "vm",
          environmentFiles: [],
          environmentFileSource: {
            environmentId: source.environmentId,
            checkoutKey: "a".repeat(64),
          },
        },
      },
    });
    await mount();
    expect(fixtures.actions.enqueueMove).not.toHaveBeenCalled();
    expect(readPrivateVmLaunch(threadId)?.error).toMatch(/update launchpad connect/i);
  });

  it("retains the relay's immediate rejection instead of waiting for a VM that won't start", async () => {
    fixtures.placement = null;
    writePrivateVmLaunch(threadId, { ...launch, phase: "moving" });
    const detail = "The thread’s source changed. Check its current location before moving it.";
    fixtures.actions.enqueueMove.mockResolvedValueOnce(
      success({
        relay: {
          commandId: launch.move.commandId,
          position: 1,
          receipt: { status: "rejected", detail },
        },
      }),
    );
    await mount();
    const saved = readPrivateVmLaunch(threadId);
    expect(saved).toMatchObject({ phase: "verify", moveAccepted: false, error: detail });
    expect(saved?.move.commandId).not.toBe(launch.move.commandId);
    expect(fixtures.actions.startTurn).not.toHaveBeenCalled();
  });

  it("exposes the existing VM controls after a pause and sends to the same VM once reopened", async () => {
    writePrivateVmLaunch(threadId, {
      ...launch,
      phase: "send",
      destination: { environmentId: target.environmentId, generation: 2 },
    });
    fixtures.placement = completed;
    fixtures.actions.openPortableThreadChat.mockResolvedValueOnce(
      failure("Resume or restore this VM."),
    );
    await mount();
    expect(fixtures.actions.refreshPlacement).toHaveBeenCalledWith({ threadId });
    expect(startup.recoveryEnvironmentId).toBe(target.environmentId);
    expect(fixtures.actions.startTurn).not.toHaveBeenCalled();

    await act(async () => startup.retry());
    expect(fixtures.actions.startTurn).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        input: expect.objectContaining({
          expectedVmPlacement: { environmentId: target.environmentId, generation: 2 },
        }),
      }),
    );
    expect(readPrivateVmLaunch(threadId)).toBeNull();
  });

  it("waits for a VM that is still getting ready instead of reporting a failure", async () => {
    vi.useFakeTimers();
    try {
      writePrivateVmLaunch(threadId, {
        ...launch,
        phase: "send",
        destination: { environmentId: target.environmentId, generation: 2 },
      });
      fixtures.placement = completed;
      fixtures.actions.openPortableThreadChat.mockResolvedValueOnce({
        _tag: "Failure",
        cause: Cause.fail(new PortableThreadVmNotReadyError()),
      } as const);
      await mount();
      expect(readPrivateVmLaunch(threadId)?.error ?? null).toBeNull();
      expect(fixtures.actions.startTurn).not.toHaveBeenCalled();

      await act(async () => {
        await vi.advanceTimersByTimeAsync(2_000);
      });
      expect(fixtures.actions.startTurn).toHaveBeenCalledOnce();
      expect(readPrivateVmLaunch(threadId)).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("stops waiting for a VM that never gets ready until the user retries", async () => {
    vi.useFakeTimers();
    try {
      writePrivateVmLaunch(threadId, {
        ...launch,
        phase: "send",
        destination: { environmentId: target.environmentId, generation: 2 },
      });
      fixtures.placement = completed;
      fixtures.actions.openPortableThreadChat.mockResolvedValue({
        _tag: "Failure",
        cause: Cause.fail(new PortableThreadVmNotReadyError()),
      } as const);
      await mount();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(600_000);
      });
      expect(readPrivateVmLaunch(threadId)?.error ?? null).toBeNull();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(4_000);
      });
      expect(readPrivateVmLaunch(threadId)?.error).toMatch(/taking longer than expected/);
      const attempts = fixtures.actions.openPortableThreadChat.mock.calls.length;
      await act(async () => {
        await vi.advanceTimersByTimeAsync(60_000);
      });
      expect(fixtures.actions.openPortableThreadChat).toHaveBeenCalledTimes(attempts);

      fixtures.actions.openPortableThreadChat.mockResolvedValue(success(target));
      await act(async () => startup.retry());
      expect(fixtures.actions.startTurn).toHaveBeenCalledOnce();
      expect(readPrivateVmLaunch(threadId)).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("shows a setup failure this device could not save and retries it", async () => {
    writePrivateVmLaunch(threadId, launch);
    const { setItem } = window.localStorage;
    window.localStorage.setItem = () => {
      throw new Error("Storage is full.");
    };
    fixtures.actions.getLocalCommandReceipt.mockResolvedValueOnce(failure("Source unavailable"));
    await mount();
    expect(startup.setupError).toBe("Storage is full.");
    expect(fixtures.actions.create).not.toHaveBeenCalled();

    window.localStorage.setItem = setItem;
    await act(async () => startup.retry());
    expect(startup.setupError).toBeNull();
    expect(fixtures.actions.create).toHaveBeenCalledOnce();
    expect(readPrivateVmLaunch(threadId)?.phase).not.toBe("create");
  });

  it("keeps waiting while a booting VM endpoint is still retrying", async () => {
    writePrivateVmLaunch(threadId, {
      ...launch,
      phase: "send",
      destination: { environmentId: target.environmentId, generation: 2 },
    });
    fixtures.placement = completed;
    fixtures.connection = { phase: "reconnecting", error: "Could not connect relay environment." };
    await mount();
    expect(fixtures.actions.startTurn).not.toHaveBeenCalled();
    expect(readPrivateVmLaunch(threadId)?.error ?? null).toBeNull();

    fixtures.connection = { phase: "connected" };
    await updatePlacement(completed);
    expect(fixtures.actions.startTurn).toHaveBeenCalledOnce();
    expect(readPrivateVmLaunch(threadId)).toBeNull();
  });

  it("shows recovery controls once a VM endpoint keeps failing past the grace period", async () => {
    vi.useFakeTimers();
    try {
      writePrivateVmLaunch(threadId, {
        ...launch,
        phase: "send",
        destination: { environmentId: target.environmentId, generation: 2 },
      });
      fixtures.placement = completed;
      fixtures.connection = {
        phase: "reconnecting",
        error: "Could not connect relay environment.",
      };
      await mount();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(110_000);
      });
      expect(readPrivateVmLaunch(threadId)?.error ?? null).toBeNull();

      await act(async () => {
        await vi.advanceTimersByTimeAsync(12_000);
      });
      expect(fixtures.actions.startTurn).not.toHaveBeenCalled();
      expect(readPrivateVmLaunch(threadId)?.error).toMatch(/didn’t respond/);
      expect(startup.recoveryEnvironmentId).toBe(target.environmentId);
    } finally {
      vi.useRealTimers();
    }
  });

  it("shows recovery controls at once when the VM connection is blocked", async () => {
    writePrivateVmLaunch(threadId, {
      ...launch,
      phase: "send",
      destination: { environmentId: target.environmentId, generation: 2 },
    });
    fixtures.placement = completed;
    fixtures.connection = { phase: "error", error: "The VM credential is invalid." };
    await mount();
    expect(fixtures.actions.startTurn).not.toHaveBeenCalled();
    expect(readPrivateVmLaunch(threadId)?.error).toMatch(/credential is invalid/);
    expect(startup.recoveryEnvironmentId).toBe(target.environmentId);
  });

  it("recovers a draft after a cold restore without resending the first message", async () => {
    writePrivateVmLaunch(threadId, {
      ...launch,
      phase: "send",
      destination: { environmentId: target.environmentId, generation: 2 },
    });
    fixtures.placement = {
      ...completed,
      environmentId: restoredTarget.environmentId,
      generation: 3,
    };
    fixtures.actions.openPortableThreadChat.mockResolvedValue(
      failure("The thread’s location changed."),
    );
    await mount();
    expect(startup.hasChangedPlacement).toBe(true);

    fixtures.actions.queueReceipt.mockResolvedValue(success(pendingPromptReceipt));
    await act(async () => startup.recoverDraft());
    expect(fixtures.navigate).not.toHaveBeenCalled();
    expect(readPrivateVmLaunch(threadId)?.error).toMatch(/isn’t confirmed yet/i);

    fixtures.actions.queueReceipt.mockResolvedValue(success(null));
    fixtures.actions.openPortableThreadChat.mockResolvedValue(success(restoredTarget));
    await act(async () => startup.recoverDraft());
    expect(fixtures.actions.startTurn).not.toHaveBeenCalled();
    expect(fixtures.navigate).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ params: restoredTarget }),
    );
    expect(useComposerDraftStore.getState().getComposerDraft(restoredTarget)?.prompt).toBe(
      draftText,
    );
    expect(readPrivateVmLaunch(threadId)).toBeNull();
  });

  it("lets a user edit the first draft in the same VM if the source file is gone", async () => {
    const file = {
      type: "file",
      id: "original-upload",
      name: "notes.txt",
      mimeType: "text/plain",
      sizeBytes: 3,
    } as const;
    writePrivateVmLaunch(threadId, {
      ...launch,
      phase: "send",
      destination: { environmentId: target.environmentId, generation: 2 },
      prompt: { ...launch.prompt, message: { ...launch.prompt.message, attachments: [file] } },
      error: "Could not retrieve notes.txt.",
      reattachId: file.id,
    });
    fixtures.placement = completed;
    await mount();
    await act(async () => startup.recoverDraft());
    expect(fixtures.actions.startTurn).not.toHaveBeenCalled();
    expect(fixtures.navigate).toHaveBeenCalledOnce();
    expect(useComposerDraftStore.getState().getComposerDraft(target)?.prompt).toBe(draftText);
  });

  it("stages fresh VM attachments after a confirmed first-prompt rejection", async () => {
    const sourceFile = {
      type: "file",
      id: "original-upload",
      name: "notes.txt",
      mimeType: "text/plain",
      sizeBytes: 3,
    } as const;
    const prompt = {
      ...launch.prompt,
      message: { ...launch.prompt.message, attachments: [sourceFile] },
    };
    writePrivateVmLaunch(threadId, {
      ...launch,
      prompt,
      phase: "send",
      destination: { environmentId: target.environmentId, generation: 2 },
      preparedPrompt: {
        ...prompt,
        message: { ...prompt.message, attachments: [{ ...sourceFile, id: "expired-upload" }] },
      },
      promptRejected: true,
      error: "Attachment expired.",
    });
    const newUpload = { ...sourceFile, id: "fresh-upload" };
    fixtures.prepareAttachments.mockResolvedValue([newUpload]);
    await mount();
    await act(async () => startup.retry());
    expect(fixtures.prepareAttachments).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ attachments: [sourceFile] }),
    );
    const retryId = fixtures.prepareAttachments.mock.calls[0]![0].commandId;
    expect(retryId).not.toBe(prompt.commandId);
    expect(fixtures.actions.startTurn).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        input: expect.objectContaining({
          commandId: retryId,
          message: { ...prompt.message, attachments: [newUpload] },
        }),
      }),
    );
  });

  it("waits for its move to finish, then sends the first prompt once to the verified VM", async () => {
    const move = {
      ...launch.move,
      destination: {
        kind: "vm",
        environmentFiles: ["app/.env.local"],
        environmentFileSource: { environmentId: source.environmentId, checkoutKey: "a".repeat(64) },
      },
    } as const;
    writePrivateVmLaunch(threadId, { ...launch, move });
    await mount();

    expect(fixtures.actions.create).toHaveBeenCalledOnce();
    expect(fixtures.actions.enqueueMove).toHaveBeenCalledExactlyOnceWith({
      environmentId: source.environmentId,
      input: move,
    });
    expect(fixtures.actions.startTurn).not.toHaveBeenCalled();

    await updatePlacement({
      ...completed,
      lastCompletedMove: {
        ...completed.lastCompletedMove!,
        sourceMessageId: MessageId.make("unrelated-move"),
      },
    });
    expect(fixtures.actions.startTurn).not.toHaveBeenCalled();

    fixtures.connection = { phase: "connecting" };
    await updatePlacement(completed);
    expect(fixtures.actions.startTurn).not.toHaveBeenCalled();

    fixtures.connection = { phase: "connected" };
    await updatePlacement(completed);
    expect(fixtures.actions.startTurn).toHaveBeenCalledExactlyOnceWith({
      environmentId: target.environmentId,
      input: {
        ...launch.prompt,
        expectedAccountId: launch.accountId,
        expectedVmPlacement: { environmentId: target.environmentId, generation: 2 },
      },
    });
    expect(fixtures.navigate).toHaveBeenCalledOnce();
    expect(readPrivateVmLaunch(threadId)).toBeNull();
    expect(useComposerDraftStore.getState().getComposerDraft(target)?.prompt).toBeUndefined();
  });

  it("blocks sidebar discard during VM setup and preserves the draft until cancellation is confirmed", async () => {
    writePrivateVmLaunch(threadId, { ...launch, phase: "moving", moveAccepted: true });
    fixtures.actions.cancelActiveMove.mockResolvedValue(
      success({ ...activeMove, phase: "reopening" }),
    );
    await mount();

    discardSidebarComposerDraft(draftId);
    discardSidebarComposerDraft(source);
    expect(useComposerDraftStore.getState().getComposerDraft(draftId)?.prompt).toBe(draftText);
    expect(readPrivateVmLaunch(threadId)?.moveAccepted).toBe(true);
    expect(fixtures.releaseDraftAttachments).not.toHaveBeenCalled();

    await act(async () => startup.requestCancel());
    expect(fixtures.actions.cancelActiveMove).toHaveBeenCalledOnce();
    expect(readPrivateVmLaunch(threadId)).not.toBeNull();

    await updatePlacement({
      ...origin,
      operationId: null,
      activeMove: { ...activeMove, phase: "aborted" },
    });
    expect(readPrivateVmLaunch(threadId)).toBeNull();
    expect(startup.cancelledNotice).toBe(true);
    expect(useComposerDraftStore.getState().getComposerDraft(draftId)?.prompt).toBe(draftText);
    expect(fixtures.actions.startTurn).not.toHaveBeenCalled();
    expect(fixtures.navigate).not.toHaveBeenCalled();
    discardSidebarComposerDraft(draftId);
    expect(useComposerDraftStore.getState().getDraftSession(draftId)).toBeNull();
    expect(fixtures.releaseDraftAttachments).toHaveBeenCalledOnce();
  });

  it("recovers after another client starts cancellation before the relay creates a move", async () => {
    fixtures.placement = { ...origin, operationId: null, activeMove: null };
    const cancellingEntry: ThreadMoveQueueEntry = {
      kind: "move",
      messageId: launch.move.messageId,
      destination: launch.move.destination,
      state: "cancelling",
      operationId: CommandId.make(activeMove.operationId),
      revision: 3,
      acceptedSequence: 4,
      createdAt,
    };
    await updateSourceQueue(7, [cancellingEntry]);
    writePrivateVmLaunch(threadId, { ...launch, phase: "moving", moveAccepted: true });
    await mount();
    expect(readPrivateVmLaunch(threadId)?.sourceCancellingSequence).toBe(7);
    await updateSourceQueue(8, []);
    expect(readPrivateVmLaunch(threadId)).toBeNull();
    expect(fixtures.actions.cancelMove).not.toHaveBeenCalled();
    expect(fixtures.actions.startTurn).not.toHaveBeenCalled();
  });

  it("keeps the draft locked until withdrawal of an interrupted enqueue is durable", async () => {
    fixtures.placement = null;
    writePrivateVmLaunch(threadId, {
      ...launch,
      phase: "moving",
      moveDispatched: true,
      error: "Connection lost while requesting the VM.",
    });
    let resolveWithdrawal!: (result: unknown) => void;
    fixtures.actions.enqueueMove.mockReturnValueOnce(
      new Promise<unknown>((resolve) => {
        resolveWithdrawal = resolve;
      }),
    );
    await mount();

    await act(async () => startup.requestCancel());
    expect(fixtures.actions.enqueueMove).toHaveBeenCalledExactlyOnceWith({
      environmentId: source.environmentId,
      input: { ...launch.move, withdrawUnadmitted: true },
    });
    expect(readPrivateVmLaunch(threadId)).not.toBeNull();

    await act(async () =>
      resolveWithdrawal(
        success({
          relay: {
            commandId: launch.move.commandId,
            position: 1,
            receipt: { status: "rejected", detail: "The move was withdrawn before it was queued." },
          },
        }),
      ),
    );
    expect(readPrivateVmLaunch(threadId)).toBeNull();
    expect(startup.cancelledNotice).toBe(true);
    expect(useComposerDraftStore.getState().getComposerDraft(draftId)?.prompt).toBe(draftText);
    expect(fixtures.actions.cancelMove).not.toHaveBeenCalled();
    expect(fixtures.actions.startTurn).not.toHaveBeenCalled();
  });

  it("cancels the existing source move when enqueue wins the withdrawal race", async () => {
    fixtures.placement = { ...origin, operationId: null, activeMove: null };
    writePrivateVmLaunch(threadId, {
      ...launch,
      phase: "moving",
      moveDispatched: true,
      error: "Connection lost while requesting the VM.",
    });
    fixtures.actions.enqueueMove.mockResolvedValueOnce(success({ sequence: 4 }));
    fixtures.actions.cancelMove.mockResolvedValue(success({ sequence: 7 }));
    await mount();

    await act(async () => startup.requestCancel());
    expect(fixtures.actions.enqueueMove).toHaveBeenCalledExactlyOnceWith({
      environmentId: source.environmentId,
      input: { ...launch.move, withdrawUnadmitted: true },
    });
    expect(readPrivateVmLaunch(threadId)?.cancelRequested).toBe(true);
    expect(fixtures.actions.cancelMove).not.toHaveBeenCalled();

    const claimedMove: ThreadMoveQueueEntry = {
      kind: "move",
      messageId: launch.move.messageId,
      destination: launch.move.destination,
      operationId: CommandId.make(activeMove.operationId),
      state: "moving",
      revision: 3,
      acceptedSequence: 4,
      createdAt,
    };
    await updateSourceQueue(6, [claimedMove]);
    expect(fixtures.actions.cancelMove).toHaveBeenCalledExactlyOnceWith({
      environmentId: source.environmentId,
      input: {
        threadId,
        commandId: expect.any(String),
        messageId: claimedMove.messageId,
        expectedRevision: claimedMove.revision,
        createdAt,
      },
    });
    expect(readPrivateVmLaunch(threadId)).not.toBeNull();

    await updateSourceQueue(8, []);
    expect(readPrivateVmLaunch(threadId)).toBeNull();
    expect(startup.cancelledNotice).toBe(true);
    expect(useComposerDraftStore.getState().getComposerDraft(draftId)?.prompt).toBe(draftText);
    expect(fixtures.actions.startTurn).not.toHaveBeenCalled();
  });

  it("cancels a source move blocked before relay admission and waits for live source confirmation", async () => {
    const blockedMove = {
      kind: "move",
      messageId: launch.move.messageId,
      destination: launch.move.destination,
      state: "blocked",
      operationId: CommandId.make(activeMove.operationId),
      revision: 3,
      acceptedSequence: 4,
      createdAt,
    } as const satisfies ThreadMoveQueueEntry;
    const observe = async (
      status: "cached" | "live",
      sequence: number,
      entries: readonly ThreadMoveQueueEntry[],
    ) => {
      fixtures.sourceSnapshot = {
        status,
        sequence,
        queue: { ...emptyThreadPromptQueue(), entries },
      };
      await act(async () => renderer?.update(<Probe />));
    };

    await observe("live", 6, [blockedMove]);
    fixtures.placement = { ...origin, operationId: null, activeMove: null };
    fixtures.actions.cancelMove.mockResolvedValue(success({ sequence: 7 }));
    writePrivateVmLaunch(threadId, { ...launch, phase: "moving", moveAccepted: true });
    await mount();

    await act(async () => startup.requestCancel());
    expect(fixtures.actions.cancelMove).toHaveBeenCalledExactlyOnceWith({
      environmentId: source.environmentId,
      input: {
        threadId,
        commandId: expect.any(String),
        messageId: blockedMove.messageId,
        expectedRevision: blockedMove.revision,
        createdAt,
      },
    });
    expect(readPrivateVmLaunch(threadId)?.cancelCommand?.acceptedSequence).toBe(7);

    await observe("live", 6, []);
    expect(readPrivateVmLaunch(threadId)).not.toBeNull();
    await observe("cached", 8, []);
    await unmount();
    await mount();
    expect(readPrivateVmLaunch(threadId)).not.toBeNull();

    await observe("live", 7, [{ ...blockedMove, state: "cancelling", revision: 4 }]);
    expect(readPrivateVmLaunch(threadId)).not.toBeNull();
    await observe("live", 8, []);
    expect(readPrivateVmLaunch(threadId)).toBeNull();
    expect(startup.cancelledNotice).toBe(true);
    expect(useComposerDraftStore.getState().getComposerDraft(draftId)?.prompt).toBe(draftText);
    expect(fixtures.actions.cancelMove).toHaveBeenCalledOnce();
    expect(fixtures.actions.startTurn).not.toHaveBeenCalled();
  });

  it("keeps setup pending when the source rejects the cancellation", async () => {
    fixtures.placement = { ...origin, operationId: null, activeMove: null };
    fixtures.sourceSnapshot = {
      status: "live",
      sequence: 6,
      queue: {
        ...emptyThreadPromptQueue(),
        entries: [
          {
            kind: "move",
            messageId: launch.move.messageId,
            destination: launch.move.destination,
            state: "moving",
            operationId: CommandId.make(activeMove.operationId),
            revision: 3,
            acceptedSequence: 4,
            createdAt,
          },
        ],
      },
    };
    fixtures.actions.cancelMove.mockImplementation(async ({ input: { commandId } }) =>
      success({
        relay: {
          commandId,
          position: 1,
          receipt: { status: "rejected", detail: "The source rejected cancellation." },
        },
      }),
    );
    writePrivateVmLaunch(threadId, { ...launch, phase: "moving", moveAccepted: true });
    await mount();

    await act(async () => startup.requestCancel());
    expect(readPrivateVmLaunch(threadId)?.error).toBe("The source rejected cancellation.");
    expect(startup.cancelledNotice).toBe(false);
    expect(fixtures.actions.startTurn).not.toHaveBeenCalled();
  });

  it("opens an editable VM draft when activation wins the cancellation race", async () => {
    writePrivateVmLaunch(threadId, { ...launch, phase: "moving", moveAccepted: true });
    fixtures.actions.cancelActiveMove.mockResolvedValue(
      success({ ...activeMove, phase: "reopening" }),
    );
    await mount();

    await act(async () => startup.requestCancel());
    await updatePlacement(completed);
    expect(fixtures.actions.startTurn).not.toHaveBeenCalled();
    expect(fixtures.navigate).not.toHaveBeenCalled();

    await act(async () => startup.retry());
    expect(readPrivateVmLaunch(threadId)?.error).toBeUndefined();
    expect(fixtures.actions.startTurn).not.toHaveBeenCalled();
    expect(fixtures.navigate).toHaveBeenCalledOnce();
    expect(useComposerDraftStore.getState().getComposerDraft(target)?.prompt).toBe(draftText);
    expect(readPrivateVmLaunch(threadId)).toBeNull();
  });

  it("checks a staged first-prompt receipt after reload without submitting it again", async () => {
    writePrivateVmLaunch(threadId, {
      ...launch,
      phase: "send",
      destination: { environmentId: target.environmentId, generation: 2 },
    });
    fixtures.actions.startTurn.mockResolvedValue(success(pendingPromptReceipt));
    fixtures.actions.getCommandReceipt
      .mockResolvedValueOnce(success({ status: "unknown" }))
      .mockResolvedValue(success(pendingPromptReceipt));
    await mount();
    expect(fixtures.actions.startTurn).toHaveBeenCalledOnce();
    expect(fixtures.navigate).not.toHaveBeenCalled();
    await unmount();

    await mount();
    expect(fixtures.actions.startTurn).toHaveBeenCalledOnce();
    expect(fixtures.navigate).not.toHaveBeenCalled();
    await unmount();

    fixtures.actions.getCommandReceipt.mockResolvedValue(success(acceptedPromptReceipt));
    await mount();
    expect(fixtures.actions.startTurn).toHaveBeenCalledOnce();
    expect(fixtures.navigate).toHaveBeenCalledOnce();
    expect(readPrivateVmLaunch(threadId)).toBeNull();
  });
});

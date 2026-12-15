import {
  act,
  createContext,
  createElement,
  isValidElement,
  useContext,
  useState,
  type ComponentProps,
  type PropsWithChildren,
  type ReactNode,
} from "react";
import { create, type ReactTestRenderer } from "react-test-renderer";
import { beforeEach, afterEach, afterAll, describe, expect, it, vi } from "vite-plus/test";
import {
  EnvironmentId,
  MessageId,
  ProjectId,
  ProviderInstanceId,
  ProviderDriverKind,
  ThreadId,
  TurnId,
  CheckpointRef,
  type ScopedProjectRef,
  type ServerConfig,
  type ThreadVmStartFrom,
} from "@t3tools/contracts";
import { scopeProjectRef, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { DEFAULT_CLIENT_SETTINGS, DEFAULT_UNIFIED_SETTINGS } from "@t3tools/contracts/settings";
import * as Option from "effect/Option";
import { AsyncResult, Atom } from "effect/unstable/reactivity";
import type { Project, Thread } from "../types";
import type { ChatComposerProps, ChatComposerHandle } from "./chat/ChatComposer";
import type { AnnotatableCodeView } from "./diffs/AnnotatableCodeView";

const mocks = vi.hoisted(() => ({
  thread: null as Thread | null,
  project: null as Project | null,
  environment: null as import("../state/environments").EnvironmentPresentation | null,
  additionalProjects: [] as Project[],
  additionalEnvironments: [] as import("../state/environments").EnvironmentPresentation[],
  separateProjects: false,
  showProjectMenu: false,
  composer: null as { current: ChatComposerHandle } | null,
  navigate: vi.fn(),
  locationState: {} as {
    workflowOrigin?: import("@t3tools/client-runtime/relay/workflow-result").WorkflowResultOrigin;
  },
  checkpointDiff: null as import("@t3tools/contracts").OrchestrationGetTurnDiffResult | null,
  fileMenu: vi.fn(),
}));

// This harness exercises submission callbacks without mounting browser layout effects.
vi.mock("react", async (original) => ({
  ...(await original<typeof import("react")>()),
  useEffect: () => {},
  useLayoutEffect: () => {},
}));
vi.mock("@tanstack/react-router", () => ({
  useNavigate: () => mocks.navigate,
  useLocation: (options?: {
    select?: (location: { href: string; state: typeof mocks.locationState }) => unknown;
  }) => {
    const location = { href: "http://localhost/", state: mocks.locationState };
    return options?.select ? options.select(location) : location;
  },
  useParams: (options: {
    select: (params: { environmentId?: string; threadId?: string }) => unknown;
  }) =>
    options.select(
      mocks.thread ? { environmentId: mocks.thread.environmentId, threadId: mocks.thread.id } : {},
    ),
}));
vi.mock("../hooks/useSettings", async (original) => ({
  ...(await original<typeof import("../hooks/useSettings")>()),
  useEnvironmentSettings: () => ({ ...DEFAULT_UNIFIED_SETTINGS, planModeEnabled: true }),
  useClientSettings: (select?: (settings: typeof DEFAULT_CLIENT_SETTINGS) => unknown) => {
    const settings = {
      ...DEFAULT_CLIENT_SETTINGS,
      planModeEnabled: true,
      ...(mocks.separateProjects ? { sidebarProjectGroupingMode: "separate" as const } : {}),
    };
    return select ? select(settings) : settings;
  },
  useClientSettingsHydrated: () => true,
}));
vi.mock("../hooks/useTheme", () => ({ useTheme: () => ({ resolvedTheme: "light" }) }));
vi.mock("../hooks/useNowMinute", () => ({ useNowMinute: () => 0 }));
vi.mock("./ui/dialog", () => ({
  Dialog: () => null,
  DialogHeader: () => null,
  DialogPopup: () => null,
  DialogTitle: () => null,
  DialogDescription: () => null,
}));
vi.mock("./ui/tooltip", () => {
  const Tooltip = ({ children }: { children: ReactNode }) => <>{children}</>;
  const TooltipTrigger = ({ children, render }: { children: ReactNode; render?: ReactNode }) => (
    <>
      {isValidElement<{ "aria-label"?: string }>(render) &&
      (render.props["aria-label"] === "Copy file path" || render.props["aria-label"] === "Run on")
        ? render
        : children}
    </>
  );
  return { Tooltip, TooltipTrigger, TooltipPopup: () => null };
});
vi.mock("./ui/select", async (original) => {
  const actual = await original<typeof import("./ui/select")>();
  const SelectOpen = createContext<readonly [boolean, (open: boolean) => void]>([false, () => {}]);
  const SelectChange = createContext<((value: string) => void) | undefined>(undefined);
  const SelectCurrentValue = createContext<string | undefined>(undefined);
  return {
    ...actual,
    Select: ({
      children,
      value,
      onValueChange,
    }: PropsWithChildren<{ value?: string; onValueChange?: (value: string) => void }>) => {
      const state = useState(false);
      return (
        <SelectOpen.Provider value={state}>
          <SelectChange.Provider value={onValueChange}>
            <SelectCurrentValue.Provider value={value}>{children}</SelectCurrentValue.Provider>
          </SelectChange.Provider>
        </SelectOpen.Provider>
      );
    },
    SelectTrigger: ({ "aria-label": label }: { "aria-label": string }) => {
      const [open, setOpen] = useContext(SelectOpen);
      return <button type="button" aria-label={label} onClick={() => setOpen(!open)} />;
    },
    SelectPopup: ({ children }: PropsWithChildren) => (useContext(SelectOpen)[0] ? children : null),
    SelectGroup: ({ children }: PropsWithChildren) => children,
    SelectGroupLabel: ({ children }: PropsWithChildren) => children,
    SelectItem: ({ children, disabled, value }: ComponentProps<typeof actual.SelectItem>) => {
      const choose = useContext(SelectChange);
      const currentValue = useContext(SelectCurrentValue);
      return (
        <button
          type="button"
          role="option"
          aria-selected={value === currentValue}
          disabled={disabled}
          onClick={() => {
            if (!disabled && typeof value === "string") choose?.(value);
          }}
        >
          {children}
        </button>
      );
    },
    SelectValue: () => null,
  };
});
vi.mock("./ui/menu", async (original) => {
  const actual = await original<typeof import("./ui/menu")>();
  const Change =
    createContext<ComponentProps<typeof actual.MenuRadioGroup>["onValueChange"]>(undefined);
  const CurrentValue = createContext<string | undefined>(undefined);
  return {
    ...actual,
    MenuPopup: (props: ComponentProps<typeof actual.MenuPopup>) =>
      mocks.showProjectMenu ? props.children : <actual.MenuPopup {...props} />,
    MenuRadioGroup: (props: ComponentProps<typeof actual.MenuRadioGroup>) =>
      mocks.showProjectMenu ? (
        <Change.Provider value={props.onValueChange}>
          <CurrentValue.Provider value={props.value}>{props.children}</CurrentValue.Provider>
        </Change.Provider>
      ) : (
        <actual.MenuRadioGroup {...props} />
      ),
    MenuRadioItem: (props: ComponentProps<typeof actual.MenuRadioItem>) => {
      const choose = useContext(Change);
      const currentValue = useContext(CurrentValue);
      return mocks.showProjectMenu ? (
        <button
          type="button"
          role="menuitemradio"
          aria-checked={props.value === currentValue}
          disabled={props.disabled}
          onClick={() => {
            if (!props.disabled) choose?.(props.value, {} as never);
          }}
        >
          {props.children}
        </button>
      ) : (
        <actual.MenuRadioItem {...props} />
      );
    },
  };
});
vi.mock("../hooks/useHandleNewThread", () => ({ useNewThreadHandler: () => vi.fn() }));
vi.mock("../hooks/useThreadActions", () => ({
  useThreadActions: () => ({
    settleThread: vi.fn(),
    pinThread: vi.fn(),
    confirmAndUnpinThread: vi.fn(),
  }),
}));
vi.mock("../hooks/useRemoveClonedProject", () => ({ useRemoveClonedProject: () => vi.fn() }));
vi.mock("../state/entities", async (original) => ({
  ...(await original<typeof import("../state/entities")>()),
  useThread: () => mocks.thread,
  useThreadShell: () => mocks.thread,
  useProject: (ref: ScopedProjectRef | null) =>
    [mocks.project, ...mocks.additionalProjects].find(
      (project) => project?.environmentId === ref?.environmentId && project?.id === ref?.projectId,
    ) ?? null,
  useProjects: () => [mocks.project, ...mocks.additionalProjects],
  useThreadRefs: () => [],
}));
vi.mock("../state/server", async (original) => {
  const actual = await original<typeof import("../state/server")>();
  return {
    ...actual,
    environmentServerConfigsAtom: Atom.make((get) => {
      const config = get(testServerConfig);
      return config ? new Map([[environmentId, config]]) : new Map<EnvironmentId, ServerConfig>();
    }),
  };
});
vi.mock("../state/environments", () => ({
  useEnvironment: () => null,
  useEnvironments: () => ({ environments: [mocks.environment, ...mocks.additionalEnvironments] }),
  usePrimaryEnvironment: () => mocks.environment,
  usePrimaryEnvironmentId: () => mocks.environment?.environmentId,
}));
vi.mock("../state/query", () => ({
  useEnvironmentQuery: () => ({
    data: null,
    error: null,
    isPending: false,
    isSuccess: false,
    refresh: vi.fn(),
  }),
}));
vi.mock("../state/terminalSessions", () => ({
  useKnownTerminalSessions: () => [],
  useThreadRunningTerminalIds: () => [],
}));
vi.mock("../state/projectClones", () => ({ useProjectClone: () => null }));
vi.mock("../composerHandleContext", () => ({ useComposerHandleContext: () => mocks.composer }));
vi.mock("../hooks/useLoadBalancedEnvironment", () => ({
  useLoadBalancedEnvironment: () => ({
    pending: false,
    failed: false,
    environmentId: null,
    refresh: vi.fn(),
  }),
}));
vi.mock("../assets/assetUrls", async (original) => ({
  ...(await original<typeof import("../assets/assetUrls")>()),
  useAssetUrls: () => new Map(),
}));
vi.mock("./chat/ChatComposer", () => ({
  ChatComposer: (props: ChatComposerProps) =>
    createElement("div", { ...props, "data-submission-composer": true }),
}));
vi.mock("./chat/MessagesTimeline", () => ({
  MessagesTimeline: (props: Record<string, unknown>) =>
    createElement("div", { ...props, "data-submission-timeline": true }),
}));
vi.mock("./chat/ChatHeader", () => ({
  ChatHeader: (props: Record<string, unknown>) =>
    createElement("div", { ...props, "data-submission-header": true }),
}));
vi.mock("../lib/checkpointDiffState", async (original) => ({
  ...(await original<typeof import("../lib/checkpointDiffState")>()),
  useCheckpointDiff: () => ({
    data: mocks.checkpointDiff,
    error: null,
    isPending: false,
    refresh: vi.fn(),
  }),
}));
vi.mock("../fileContextMenu", async (original) => ({
  ...(await original<typeof import("../fileContextMenu")>()),
  useFileContextMenuHandler: () => mocks.fileMenu,
}));
vi.mock("./diffs/AnnotatableCodeView", () => ({
  AnnotatableCodeView: (props: ComponentProps<typeof AnnotatableCodeView>) =>
    createElement(
      "div",
      { ...props, "data-submission-checkpoint-panel": true },
      props.files.map((file) => (
        <div key={file.filePath}>{props.renderHeaderFilenameSuffix(file.fileDiff)}</div>
      )),
    ),
}));
vi.mock("./RightPanelTabs", () => ({
  RightPanelTabs: ({ children, ...props }: Record<string, unknown> & { children: ReactNode }) =>
    createElement("div", { ...props, "data-submission-panel": true }, children),
}));
vi.mock("./chat/ComposerSurface", () => {
  const Surface = ({ children }: { children: ReactNode }) => <>{children}</>;
  return {
    ComposerSurface: { Shell: Surface, Host: Surface, Main: Surface, ContextStrip: Surface },
  };
});
vi.mock("./ChatView.logic", async (original) => ({
  ...(await original<typeof import("./ChatView.logic")>()),
  waitForStartedServerThread: async () => mocks.thread,
}));

import ChatView from "./ChatView";
import { BranchToolbar } from "./BranchToolbar";
import { NewPrivateVmDialog } from "./chat/NewPrivateVmDialog";
import * as newPrivateVmEligibility from "../cloud/newPrivateVmEligibility";
import * as attachmentUploadQueue from "../lib/attachmentUploadQueue";
import { readPrivateVmLaunch, writePrivateVmLaunch } from "../lib/privateVmLaunch";
import * as moveSubmissions from "../state/thread-move-submissions";
import { AppAtomRegistryProvider, appAtomRegistry } from "../rpc/atomRegistry";
import { managedRelaySessionAtom } from "@t3tools/client-runtime/relay";
import * as Effect from "effect/Effect";
import { PrimaryConnectionTarget, RelayConnectionTarget } from "@t3tools/client-runtime/connection";
import { portableThreadCommands, threadEnvironment } from "../state/threads";
import { makeSubmissionRuntime, preparationBarrier } from "./chat/submissionTestUtils";
import { DraftId, useComposerDraftStore } from "../composerDraftStore";
import { useQueuedMessageStore } from "../queuedMessageStore";
import { useRightPanelStore } from "../rightPanelStore";
import { serverEnvironment } from "../state/server";
import { RelayRepositoryId } from "@t3tools/contracts/relay";

const environmentId = EnvironmentId.make("submission-environment");
const threadId = ThreadId.make("plan-thread");
const projectId = ProjectId.make("plan-project");
const createdAt = "2026-10-07T00:00:00.000Z";
const testServerConfig = Atom.make<ServerConfig | null>(null);
let renderer: ReactTestRenderer | undefined;
let transport: ReturnType<typeof makeSubmissionRuntime>;

beforeEach(() => {
  vi.clearAllMocks();
  appAtomRegistry.set(testServerConfig, null);
  mocks.locationState = {};
  mocks.checkpointDiff = null;
  mocks.additionalProjects = [];
  mocks.additionalEnvironments = [];
  mocks.separateProjects = false;
  mocks.showProjectMenu = false;
  useQueuedMessageStore.setState({ queuesByThreadKey: {}, drainGeneration: 0 });
  useRightPanelStore.setState({ byThreadKey: {} });
  useComposerDraftStore.setState({ draftsByThreadKey: {} });
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
    callback(0);
    return 1;
  });
  vi.stubGlobal(
    "window",
    Object.assign(new EventTarget(), {
      matchMedia: () => ({
        matches: false,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      }),
      localStorage: { getItem: () => null, setItem: vi.fn(), removeItem: vi.fn() },
    }),
  );
  vi.stubGlobal(
    "document",
    Object.assign(new EventTarget(), {
      visibilityState: "visible",
      documentElement: { classList: { contains: () => false } },
    }),
  );
  mocks.project = {
    environmentId,
    id: projectId,
    title: "Project",
    workspaceRoot: "/workspace",
    defaultModelSelection: null,
    scripts: [],
    createdAt,
    updatedAt: createdAt,
  };
  mocks.thread = {
    environmentId,
    id: threadId,
    projectId,
    title: "Plan",
    modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
    runtimeMode: "full-access",
    interactionMode: "plan",
    branch: null,
    worktreePath: null,
    session: null,
    messages: [],
    activities: [],
    checkpoints: [],
    pullRequests: [],
    proposedPlans: [
      {
        id: "plan",
        turnId: TurnId.make("plan-turn"),
        planMarkdown: "# Plan\nRead WP-218 and implement it.",
        implementedAt: null,
        implementationThreadId: null,
        createdAt,
        updatedAt: createdAt,
      },
    ],
    latestTurn: {
      turnId: TurnId.make("plan-turn"),
      state: "completed",
      requestedAt: createdAt,
      startedAt: createdAt,
      completedAt: createdAt,
      assistantMessageId: null,
    },
    createdAt,
    updatedAt: createdAt,
    archivedAt: null,
    deletedAt: null,
    settledAt: null,
    settledOverride: null,
  };
  mocks.environment = {
    environmentId,
    label: "Local",
    displayUrl: null,
    relayManaged: false,
    organizationMachine: false,
    entry: {
      target: new PrimaryConnectionTarget({
        environmentId,
        label: "Local",
        httpBaseUrl: "http://localhost",
        wsBaseUrl: "ws://localhost",
      }),
      profile: Option.none(),
      enabled: true,
    },
    connection: { phase: "connected", error: null, traceId: null },
    serverConfig: {
      providers: [
        {
          driver: ProviderDriverKind.make("codex"),
          instanceId: ProviderInstanceId.make("codex"),
          enabled: true,
          installed: true,
          status: "ready",
          auth: { status: "authenticated" },
          version: null,
          checkedAt: createdAt,
          models: [],
          slashCommands: [{ name: "compact", description: "Compact context" }],
          skills: [],
          showInteractionModeToggle: true,
        },
      ],
      environment: { capabilities: {}, platform: { machine: "desktop" } },
      version: "0.1.7",
    } as unknown as ServerConfig,
  };
  const context: ReturnType<ChatComposerHandle["getSendContext"]> = {
    prompt: "Implement the plan",
    images: [],
    files: [],
    terminalContexts: [],
    previewAnnotations: [],
    reviewComments: [],
    selectedProvider: ProviderDriverKind.make("codex"),
    selectedModel: "gpt-5.4",
    selectedProviderModels: [],
    selectedModelSelection: mocks.thread.modelSelection,
    selectedPromptEffort: null,
    selectedModelOptionsForDispatch: undefined,
    multipleModelSelections: null,
    providerAvailable: true,
    interactionMode: "plan",
    interactionModeEnabled: true,
  };
  mocks.composer = {
    current: {
      getSendContext: () => context,
      validateProviderInput: () => true,
      resetCursorState: vi.fn(),
    } as unknown as ChatComposerHandle,
  };
  appAtomRegistry.set(managedRelaySessionAtom, {
    accountId: "alice",
    readClerkToken: () => Effect.succeed("alice-token"),
  });
  transport = makeSubmissionRuntime(appAtomRegistry, environmentId);
  vi.spyOn(threadEnvironment.startTurn, "run").mockImplementation((_registry, { input }) =>
    transport.start(input),
  );
});
afterAll(() => appAtomRegistry.dispose());

function chatView(id: ThreadId, workflowFollowUp = false) {
  return (
    <AppAtomRegistryProvider>
      <ChatView
        routeKind="server"
        environmentId={environmentId}
        threadId={id}
        workflowFollowUp={workflowFollowUp}
      />
    </AppAtomRegistryProvider>
  );
}

async function render(id = threadId, workflowFollowUp = false) {
  await act(async () => {
    renderer = create(chatView(id, workflowFollowUp));
  });
}

function DraftChatView({ draftId }: { draftId: DraftId }) {
  const draft = useComposerDraftStore((store) => store.getDraftSession(draftId));
  if (!draft) return null;
  return (
    <ChatView
      routeKind="draft"
      draftId={draftId}
      environmentId={draft.environmentId}
      threadId={draft.threadId}
    />
  );
}

async function renderDraft(draftId: DraftId) {
  await act(async () => {
    renderer = create(
      <AppAtomRegistryProvider>
        <DraftChatView draftId={draftId} />
      </AppAtomRegistryProvider>,
    );
  });
}

function workflowVmProject() {
  const local = mocks.environment!;
  const config = local.serverConfig!;
  const vmEnvironmentId = EnvironmentId.make("workflow-environment");
  const vmThreadId = ThreadId.make("workflow:previous-run");
  const vmProjectId = ProjectId.make(`vm:${vmThreadId}`);
  mocks.additionalProjects.push({
    ...mocks.project!,
    environmentId: vmEnvironmentId,
    id: vmProjectId,
    title: "Workflow checkout",
  });
  mocks.additionalEnvironments.push({
    ...local,
    environmentId: vmEnvironmentId,
    label: "Implement Linear Issue",
    relayManaged: true,
    entry: {
      ...local.entry,
      target: new RelayConnectionTarget({
        environmentId: vmEnvironmentId,
        label: "Implement Linear Issue",
      }),
    },
    serverConfig: {
      ...config,
      environment: {
        ...config.environment,
        threadVm: { threadId: vmThreadId },
        capabilities: { ...config.environment.capabilities, workflowVmResultReader: true },
      },
    },
  });
  return scopeProjectRef(vmEnvironmentId, vmProjectId);
}

function selectPrivateVmSkill() {
  const config = mocks.environment!.serverConfig!;
  const vmConfig = {
    ...config,
    environment: {
      ...config.environment,
      threadVm: { threadId },
      capabilities: { ...config.environment.capabilities, organizationSkillPrompts: true as const },
    },
  };
  mocks.environment = { ...mocks.environment!, serverConfig: vmConfig };
  appAtomRegistry.set(testServerConfig, vmConfig);
  const prompt = "Follow up using $org:review";
  useComposerDraftStore
    .getState()
    .setPrompt(scopeThreadRef(environmentId, threadId), prompt, ["review"]);
  return prompt;
}

function composerProps() {
  return renderer!.root.findByProps({ "data-submission-composer": true })
    .props as ChatComposerProps;
}

function switchAccount(accountId: string | null) {
  appAtomRegistry.set(
    managedRelaySessionAtom,
    accountId === null
      ? null
      : { accountId, readClerkToken: () => Effect.succeed(`${accountId}-token`) },
  );
}

function renderedText() {
  const text = (node: ReturnType<ReactTestRenderer["toJSON"]> | string): string => {
    if (node === null) return "";
    if (typeof node === "string") return node;
    if (Array.isArray(node)) return node.map(text).join("");
    return node.children?.map(text).join("") ?? "";
  };
  return text(renderer!.toJSON());
}

function observeQueuedCommands(error: string | null = "This thread is unavailable.") {
  const state = Atom.make({
    relayCommands: [],
    environmentCommands: error === null ? [{ commandId: "queued-change" }] : [],
    waitingForRelay: 0,
    waitingForEnvironment: error === null ? 1 : 0,
    hasMore: false,
    rejections: [],
    error,
  });
  return vi.spyOn(portableThreadCommands, "viewAtom").mockReturnValue(state);
}

afterEach(async () => {
  await act(() => renderer?.unmount());
  renderer = undefined;
  appAtomRegistry.set(managedRelaySessionAtom, null);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("offers only machines that can start a new thread in Run on", async ({ onTestFinished }) => {
  const project = {
    ...mocks.project!,
    repositoryIdentity: {
      canonicalKey: "github.com/example/project",
      locator: {
        source: "git-remote" as const,
        remoteName: "origin",
        remoteUrl: "https://github.com/example/project.git",
      },
    },
  };
  mocks.project = project;
  mocks.thread = null;
  const local = mocks.environment!;
  const config = local.serverConfig!;
  const workflowThreadId = ThreadId.make("workflow:earlier-run");
  const targets = [
    { id: "remote", project: "remote-project", label: "Shared machine", config },
    {
      id: "workflow-vm",
      project: `vm:${workflowThreadId}`,
      label: "Implement Linear Issue",
      config: {
        ...config,
        environment: { ...config.environment, threadVm: { threadId: workflowThreadId } },
      },
    },
    {
      id: "reconnecting-workflow-vm",
      project: "vm:workflow:another-run",
      label: "Implement Linear Issue",
      config: null,
    },
  ];
  for (const target of targets) {
    const id = EnvironmentId.make(target.id);
    mocks.additionalProjects.push({
      ...project,
      environmentId: id,
      id: ProjectId.make(target.project),
    });
    mocks.additionalEnvironments.push({
      ...local,
      environmentId: id,
      label: target.label,
      relayManaged: true,
      entry: {
        ...local.entry,
        target: new RelayConnectionTarget({ environmentId: id, label: target.label }),
      },
      serverConfig: target.config,
    });
  }
  const draftId = DraftId.make("run-on-test-draft");
  const store = useComposerDraftStore.getState();
  store.setProjectDraftThreadId(scopeProjectRef(environmentId, projectId), draftId, { threadId });
  onTestFinished(() => store.clearDraftThread(draftId));

  await renderDraft(draftId);
  const picker = renderer!.root
    .findAllByType("button")
    .find((button) => button.props["aria-label"] === "Run on")!;
  await act(() => picker.props.onClick());

  expect(renderedText()).toContain("Local");
  expect(renderedText()).toContain("Shared machine");
  expect(renderedText()).not.toContain("Implement Linear Issue");
});

it("keeps a reopened draft selected for its private VM until a machine is chosen", async ({
  onTestFinished,
}) => {
  mocks.thread = null;
  const draftId = DraftId.make("reopened-private-vm-draft");
  const store = useComposerDraftStore.getState();
  store.setProjectDraftThreadId(scopeProjectRef(environmentId, projectId), draftId, { threadId });
  store.setDraftThreadContext(draftId, {
    environmentSelection: "manual",
    startInPrivateVm: true,
  });
  store.setPrompt(draftId, "Keep my first prompt");
  onTestFinished(() => store.clearDraftThread(draftId));

  await renderDraft(draftId);
  const picker = renderer!.root
    .findAllByType("button")
    .find((button) => button.props["aria-label"] === "Run on")!;
  await act(() => picker.props.onClick());

  const options = () => renderer!.root.findAllByProps({ role: "option" });
  expect(options().map((option) => option.props["aria-selected"])).toEqual([false, true]);

  await act(() => options()[0]!.props.onClick());
  expect(options().map((option) => option.props["aria-selected"])).toEqual([true, false]);
  expect(store.getDraftThread(draftId)?.startInPrivateVm).toBeUndefined();
  expect(store.getComposerDraft(draftId)?.prompt).toBe("Keep my first prompt");
});

for (const change of [
  "source machine",
  "different files",
  "file picker still open",
  "file picker reopened and cancelled",
  "unchanged",
] as const) {
  it(`checks the latest private VM choices after its first attachment uploads (${change})`, async ({
    onTestFinished,
  }) => {
    mocks.thread = null;
    vi.spyOn(newPrivateVmEligibility, "useNewPrivateVmEligibility").mockReturnValue(null);
    vi.spyOn(moveSubmissions, "threadMoveRelayUrl").mockReturnValue("https://relay.example.test");
    vi.stubGlobal("navigator", {
      locks: { request: async (_key: string, action: () => Promise<unknown>) => action() },
    });
    const saved = new Map<string, string>();
    vi.mocked(window.localStorage.setItem).mockImplementation((key, value) =>
      saved.set(key, value),
    );
    vi.spyOn(window.localStorage, "getItem").mockImplementation((key) => saved.get(key) ?? null);
    const upload = preparationBarrier();
    vi.spyOn(attachmentUploadQueue, "startAttachmentUpload").mockImplementation(() => {});
    const waitForUpload = vi
      .spyOn(attachmentUploadQueue, "awaitAttachmentUploads")
      .mockImplementation(() => upload.wait());
    const attachment = {
      type: "image",
      id: "photo",
      name: "photo.png",
      mimeType: "image/png",
      sizeBytes: 1,
    } as const;
    vi.spyOn(attachmentUploadQueue, "getUploadedAttachments").mockReturnValue([attachment]);
    mocks.composer!.current.getSendContext().images = [
      { ...attachment, file: new File(["x"], "photo.png"), previewUrl: "blob:photo" },
    ];

    const draftId = DraftId.make("private-vm-during-upload");
    const store = useComposerDraftStore.getState();
    const prompt = "Keep this draft";
    store.setProjectDraftThreadId(scopeProjectRef(environmentId, projectId), draftId, { threadId });
    store.setPrompt(draftId, prompt);
    onTestFinished(() => store.clearDraftThread(draftId));
    await renderDraft(draftId);

    const picker = renderer!.root.findByProps({ "aria-label": "Run on", type: "button" });
    await act(() => picker.props.onClick());
    const options = () => renderer!.root.findAllByProps({ role: "option" });
    await act(() => options()[1]!.props.onClick());
    const fileDialog = () => renderer!.root.findByType(NewPrivateVmDialog);
    const confirmFiles = (files: readonly string[]) =>
      act(() =>
        fileDialog().props.onConfirm({
          checkoutKey: "a".repeat(64),
          files,
        }),
      );
    await confirmFiles([".env.local"]);
    expect(store.getDraftThread(draftId)?.startInPrivateVm).toBe(true);

    composerProps().promptRef.current = prompt;
    let sending!: Promise<void>;
    await act(() => {
      sending = Promise.resolve(composerProps().onSend());
    });
    expect(waitForUpload).toHaveBeenCalledExactlyOnceWith([attachment.id]);
    if (change === "source machine") await act(() => options()[0]!.props.onClick());
    if (change === "different files") {
      await act(() => options()[1]!.props.onClick());
      await confirmFiles([]);
    }
    if (change === "file picker still open" || change === "file picker reopened and cancelled") {
      await act(() => options()[1]!.props.onClick());
      expect(fileDialog().props.initialSelection.files).toEqual([".env.local"]);
      if (change === "file picker reopened and cancelled") {
        await act(() => fileDialog().props.onCancel());
      }
    }
    await act(async () => {
      upload.release();
      await sending;
    });

    const launch = readPrivateVmLaunch(threadId);
    if (change === "unchanged") {
      expect(launch?.move.destination).toMatchObject({
        kind: "vm",
        environmentFiles: [".env.local"],
      });
    } else {
      expect(launch).toBeNull();
      expect(store.getComposerDraft(draftId)?.prompt).toBe(prompt);
    }
    if (change === "file picker still open") {
      expect(fileDialog().props.initialSelection.files).toEqual([".env.local"]);
    }
  });
}

const branchRepository = { canonicalKey: "github.com/example/project", remoteName: "upstream" };
function configurePrivateVmSource() {
  const config = mocks.environment!.serverConfig!;
  mocks.environment = {
    ...mocks.environment!,
    serverConfig: {
      ...config,
      environment: {
        ...config.environment,
        capabilities: { ...config.environment.capabilities, threadVmBranchStart: true },
      },
    },
  };
  const identity = {
    canonicalKey: branchRepository.canonicalKey,
    locator: {
      source: "git-remote" as const,
      remoteName: branchRepository.remoteName,
      remoteUrl: "https://github.com/example/project.git",
    },
  };
  mocks.project = { ...mocks.project!, repositoryIdentity: identity };
  vi.spyOn(newPrivateVmEligibility, "useNewPrivateVmEligibility").mockReturnValue(null);
  vi.spyOn(moveSubmissions, "threadMoveRelayUrl").mockReturnValue("https://relay.example.test");
  vi.stubGlobal("navigator", {
    locks: { request: async (_key: string, action: () => Promise<unknown>) => action() },
  });
  const saved = new Map<string, string>();
  vi.mocked(window.localStorage.setItem).mockImplementation((key, value) => saved.set(key, value));
  vi.spyOn(window.localStorage, "getItem").mockImplementation((key) => saved.get(key) ?? null);
  vi.spyOn(window.localStorage, "removeItem").mockImplementation((key) => {
    saved.delete(key);
  });
  return identity;
}

for (const [start, startFrom, label] of [
  ["the local checkout", undefined, "New private VM"],
  [
    "a new branch",
    { remoteBranch: "main", newBranch: "fix/relay-timeout", repository: branchRepository },
    "New private VM · fix/relay-timeout",
  ],
  [
    "a pushed branch",
    { remoteBranch: "fix/existing", repository: branchRepository },
    "New private VM · fix/existing",
  ],
] satisfies ReadonlyArray<[string, ThreadVmStartFrom | undefined, string]>) {
  it(`starts a private VM from ${start} and keeps that choice after setup is cancelled`, async ({
    onTestFinished,
  }) => {
    const placeholder = mocks.thread!;
    mocks.thread = null;
    const identity = configurePrivateVmSource();
    const draftId = DraftId.make(`private-vm-start-${start}`);
    const store = useComposerDraftStore.getState();
    store.setProjectDraftThreadId(scopeProjectRef(environmentId, projectId), draftId, {
      threadId,
      branch: "feature/local",
    });
    onTestFinished(() => store.clearDraftThread(draftId));
    await renderDraft(draftId);

    const picker = renderer!.root.findByProps({ "aria-label": "Run on", type: "button" });
    await act(() => picker.props.onClick());
    await act(() => renderer!.root.findAllByProps({ role: "option" })[1]!.props.onClick());
    const checkoutKey = "a".repeat(64);
    await act(() =>
      renderer!.root
        .findByType(NewPrivateVmDialog)
        .props.onConfirm({ checkoutKey, files: [".env.local"] }, startFrom),
    );
    expect(renderedText()).toContain(label);

    composerProps().promptRef.current = "Fix the relay timeout";
    await act(async () => {
      await composerProps().onSend();
    });
    const launch = readPrivateVmLaunch(threadId);
    expect(launch?.move.destination).toEqual({
      kind: "vm",
      ...(startFrom ? { startFrom } : {}),
      environmentFiles: [".env.local"],
      environmentFileSource: { environmentId, checkoutKey },
    });
    expect(launch?.branch).toBe(startFrom ? null : "feature/local");

    mocks.thread = {
      ...placeholder,
      branch: launch!.branch,
      interactionMode: "default",
      proposedPlans: [],
      latestTurn: null,
    };
    expect(renderedText()).toContain("Cancel setup");
    await act(() => writePrivateVmLaunch(threadId, null));
    expect(renderedText()).not.toContain("Cancel setup");
    expect(renderedText()).toContain(label);

    composerProps().promptRef.current = "Fix the relay timeout";
    await act(async () => {
      await composerProps().onSend();
    });
    expect(readPrivateVmLaunch(threadId)?.move.destination).toEqual(launch?.move.destination);
    if (startFrom) {
      mocks.project = {
        ...mocks.project!,
        repositoryIdentity: {
          ...identity,
          locator: { ...identity.locator, remoteName: "origin" },
        },
      };
      await act(() => writePrivateVmLaunch(threadId, null));
      composerProps().promptRef.current = "Fix the relay timeout";
      await act(async () => {
        await composerProps().onSend();
      });
      expect(readPrivateVmLaunch(threadId)).toBeNull();
      expect(renderedText()).not.toContain(label);
      expect(renderer!.root.findAllByType(NewPrivateVmDialog)).toHaveLength(1);
    }
  });
}

for (const layout of ["wide", "narrow"] as const) {
  it(`offers New private VM in the ${layout} Run on picker with only one machine`, async ({
    onTestFinished,
  }) => {
    mocks.thread = null;
    mocks.showProjectMenu = layout === "narrow";
    const draftId = DraftId.make(`new-private-vm-${layout}`);
    const store = useComposerDraftStore.getState();
    store.setProjectDraftThreadId(scopeProjectRef(environmentId, projectId), draftId, { threadId });
    onTestFinished(() => store.clearDraftThread(draftId));

    function Toolbar({ disabledReason }: { disabledReason: string | null }) {
      const [selected, setSelected] = useState(false);
      return (
        <BranchToolbar
          environmentId={environmentId}
          threadId={threadId}
          draftId={draftId}
          showGitControls={layout === "narrow"}
          envMode="local"
          envLocked={false}
          onEnvModeChange={() => {}}
          startFromOrigin={false}
          onStartFromOriginChange={() => {}}
          availableEnvironments={[
            { environmentId, projectId, label: "Akina", isPrimary: true, machine: "desktop" },
          ]}
          onEnvironmentChange={() => setSelected(false)}
          privateVmOption={{
            selected,
            sourceLabel: "Akina",
            disabledReason,
            onSelect: () => setSelected(true),
          }}
        />
      );
    }
    const view = (reason: string | null) => (
      <AppAtomRegistryProvider>
        <Toolbar disabledReason={reason} />
      </AppAtomRegistryProvider>
    );
    await act(() => {
      renderer = create(view("Connect this machine to use private VMs"));
    });
    if (layout === "wide") {
      const picker = renderer!.root
        .findAllByType("button")
        .find((button) => button.props["aria-label"] === "Run on")!;
      await act(() => picker.props.onClick());
    }
    const choices = () =>
      renderer!.root.findAllByProps({ role: layout === "wide" ? "option" : "menuitemradio" });
    const selected = layout === "wide" ? "aria-selected" : "aria-checked";
    expect(renderedText()).toContain("Connect this machine to use private VMs");
    expect(choices()[1]?.props.disabled).toBe(true);

    await act(() => renderer!.update(view(null)));
    expect(renderedText()).toContain("Its own VM, with a copy of Akina’s checkout");
    await act(() => choices()[1]!.props.onClick());
    expect(choices()[1]?.props[selected]).toBe(true);
    await act(() => choices()[0]!.props.onClick());
    expect(choices()[0]?.props[selected]).toBe(true);
  });
}

it("keeps workflow VM checkouts out of the draft project picker", async ({ onTestFinished }) => {
  mocks.separateProjects = true;
  mocks.showProjectMenu = true;
  mocks.thread = null;
  workflowVmProject();
  const draftId = DraftId.make("project-picker-test-draft");
  const store = useComposerDraftStore.getState();
  store.setProjectDraftThreadId(scopeProjectRef(environmentId, projectId), draftId, { threadId });
  onTestFinished(() => store.clearDraftThread(draftId));

  await renderDraft(draftId);

  const headline = renderer!.root.findByType("h1");
  expect(headline.findAllByProps({ role: "menuitemradio" })).toHaveLength(1);
  expect(renderedText()).toContain("Project");
  expect(renderedText()).not.toContain("Workflow checkout");
});

it("recovers a draft saved on a workflow VM without losing its text", async ({
  onTestFinished,
}) => {
  mocks.showProjectMenu = true;
  mocks.thread = null;
  const vmProjectRef = workflowVmProject();
  const draftId = DraftId.make("workflow-vm-test-draft");
  const store = useComposerDraftStore.getState();
  store.setProjectDraftThreadId(vmProjectRef, draftId, { threadId });
  store.setPrompt(draftId, "Keep these instructions for the new thread");
  onTestFinished(() => store.clearDraftThread(draftId));

  await renderDraft(draftId);

  expect(renderedText()).toContain("Choose another project to continue this draft.");
  expect(renderer!.root.findAllByProps({ "data-submission-composer": true })).toHaveLength(0);
  const choices = renderer!.root.findByType("h1").findAllByProps({ role: "menuitemradio" });
  expect(choices).toHaveLength(1);
  await act(() => choices[0]!.props.onClick());

  expect(store.getDraftSession(draftId)).toMatchObject({ environmentId, projectId, threadId });
  expect(store.getComposerDraft(draftId)?.prompt).toBe(
    "Keep these instructions for the new thread",
  );
  expect(composerProps().activeThreadEnvironmentId).toBe(environmentId);
});

it.each(["workflow-link", "direct"] as const)(
  "opens a finished read-only VM result via %s",
  async (entry) => {
    await import("./DiffPanel");
    const resultThreadId = ThreadId.make("workflow:finished");
    const ref = scopeThreadRef(environmentId, resultThreadId);
    const completedTurn = TurnId.make("completed-turn");
    mocks.thread = {
      ...mocks.thread!,
      id: resultThreadId,
      branch: "t3-job/finished",
      workflowJob: null,
      checkpoints: [
        {
          turnId: completedTurn,
          checkpointTurnCount: 1,
          checkpointRef: CheckpointRef.make("refs/t3/checkpoints/result/1"),
          status: "ready",
          files: [],
          completedAt: createdAt,
          assistantMessageId: MessageId.make("result-reply"),
        },
      ],
    };
    const config = mocks.environment!.serverConfig!;
    const queuedCommands = observeQueuedCommands();
    await render(resultThreadId);
    expect(queuedCommands).toHaveBeenCalledWith(environmentId, resultThreadId);
    expect(renderedText()).toContain("Queued changes could not be refreshed.");
    queuedCommands.mockClear();
    const previous = composerProps();
    vi.spyOn(serverEnvironment, "configValueAtom").mockReturnValue(testServerConfig);
    mocks.checkpointDiff = {
      threadId: resultThreadId,
      fromTurnCount: 0,
      toTurnCount: 1,
      diff: "diff --git a/src/result.ts b/src/result.ts\n--- a/src/result.ts\n+++ b/src/result.ts\n@@ -1 +1 @@\n-before\n+after\n",
    };
    if (entry === "workflow-link") {
      mocks.locationState = {
        workflowOrigin: {
          accountId: "alice",
          organizationId: "org",
          repositoryId: RelayRepositoryId.make("repo"),
          jobId: "finished",
          threadId: resultThreadId,
          workflowVmResultReader: true,
        },
      };
      mocks.environment = { ...mocks.environment!, serverConfig: null };
    } else {
      mocks.environment = {
        ...mocks.environment!,
        serverConfig: {
          ...config,
          environment: {
            ...config.environment,
            capabilities: { ...config.environment.capabilities, workflowVmResultReader: true },
          },
        },
      };
    }

    await act(async () => {
      appAtomRegistry.set(testServerConfig, mocks.environment!.serverConfig);
      const panel = useRightPanelStore.getState();
      panel.open(ref, "diff");
      panel.openFile(ref, "src/result.ts");
      panel.openTerminal(ref, "stale-terminal");
      renderer!.update(chatView(resultThreadId));
    });
    await act(async () => vi.dynamicImportSettled());
    const root = renderer!.root;
    expect(queuedCommands).not.toHaveBeenCalled();
    expect(renderedText()).not.toContain("Queued changes could not be refreshed.");
    expect(root.findAllByProps({ "data-submission-composer": true })).toHaveLength(0);
    const checkpoint = root.findByProps({ "data-submission-checkpoint-panel": true });
    expect(checkpoint.props.readOnly).toBe(true);
    expect(checkpoint.props.files).toMatchObject([{ filePath: "src/result.ts" }]);
    class FileTitle {
      textContent = "src/result.ts";
      hasAttribute(name: string) {
        return name === "data-title";
      }
    }
    vi.stubGlobal("HTMLElement", FileTitle);
    vi.stubGlobal("HTMLButtonElement", class extends FileTitle {});
    vi.stubGlobal("HTMLAnchorElement", class extends FileTitle {});
    const diff = root.findAll(
      (node) =>
        typeof node.props.onContextMenuCapture === "function" &&
        typeof node.props.onClickCapture === "function",
    )[0]!;
    const event = {
      nativeEvent: { composedPath: () => [new FileTitle()] },
      preventDefault: vi.fn(),
    };
    expect(root.findByProps({ "data-submission-header": true }).props).toMatchObject({
      readOnly: true,
      openInCwd: null,
      gitCwd: null,
    });
    const controls = root.findByProps({ "data-submission-panel": true }).props;
    expect(controls).toMatchObject({
      activeSurfaceId: "diff",
      surfaces: [{ kind: "diff", id: "diff" }],
      diffAvailable: true,
      filesAvailable: false,
      terminalAvailable: false,
      browserAvailable: false,
    });
    const timeline = root.findByProps({ "data-submission-timeline": true }).props;
    expect(timeline.supportsConversationRollback).toBe(false);
    expect(timeline.onCiteAssistantText).toBeUndefined();
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    const copyPath = root
      .findAllByType("button")
      .find((button) => button.props["aria-label"] === "Copy file path");
    expect(copyPath).toBeDefined();
    await act(async () => {
      diff.props.onClickCapture(event);
      diff.props.onContextMenuCapture(event);
      copyPath!.props.onClick();
      controls.onAddTerminal();
      controls.onAddFiles();
      controls.onAddBrowser();
      await previous.onSend();
      await previous.onCompactContext();
      await previous.onImplementPlanInNewThread();
    });
    expect(root.findByProps({ "data-submission-panel": true }).props.activeSurfaceId).toBe("diff");
    expect(writeText).toHaveBeenCalledExactlyOnceWith("src/result.ts");
    expect(mocks.fileMenu).not.toHaveBeenCalled();
    expect(transport.requests).toHaveLength(0);
    expect(transport.dispatched).toHaveLength(0);

    mocks.thread = { ...mocks.thread!, id: threadId };
    mocks.environment = { ...mocks.environment!, serverConfig: config };
    mocks.locationState = {};
    await act(async () => {
      appAtomRegistry.set(testServerConfig, config);
      renderer!.update(chatView(threadId));
    });
    expect(queuedCommands).toHaveBeenCalledWith(environmentId, threadId);
    expect(renderedText()).toContain("Queued changes could not be refreshed.");
  },
);

it.each(["direct", "workflow-link", "cold", "personal", "machine-workflow"] as const)(
  "shows current provider health only for writable conversations: %s",
  async (entry) => {
    const resultReader = entry !== "personal" && entry !== "machine-workflow";
    const id = ThreadId.make(entry === "personal" ? "personal" : `workflow:${entry}`);
    const message =
      "Could not verify this VM's Codex account with Launchpad Connect. Check the connection and retry.";
    const config = mocks.environment!.serverConfig!;
    mocks.thread = { ...mocks.thread!, id, workflowJob: null };
    mocks.environment = {
      ...mocks.environment!,
      serverConfig:
        entry === "cold"
          ? null
          : {
              ...config,
              providers: config.providers.map((provider) => ({
                ...provider,
                status: "warning",
                auth: { status: "unknown" },
                message,
              })),
              environment: {
                ...config.environment,
                capabilities:
                  entry === "workflow-link"
                    ? { ...config.environment.capabilities }
                    : { ...config.environment.capabilities, workflowVmResultReader: resultReader },
              },
            },
    };
    if (entry === "workflow-link" || entry === "machine-workflow") {
      mocks.locationState = {
        workflowOrigin: {
          accountId: "alice",
          organizationId: "org",
          repositoryId: RelayRepositoryId.make("repo"),
          jobId: entry,
          threadId: id,
          workflowVmResultReader: true,
        },
      };
    }

    await render(id);

    if (resultReader) {
      expect(renderedText()).toContain("This workflow result is read-only.");
      expect(renderedText()).not.toContain(message);
    } else expect(renderedText()).toContain(message);
  },
);

it("does not read personal queued commands when opening a direct VM result before config arrives", async () => {
  const resultThreadId = ThreadId.make("workflow:cold-result");
  const config = mocks.environment!.serverConfig!;
  mocks.thread = { ...mocks.thread!, id: resultThreadId, workflowJob: null };
  mocks.environment = { ...mocks.environment!, serverConfig: null };
  const queuedCommands = observeQueuedCommands();

  await render(resultThreadId);
  expect(renderedText()).toContain("This workflow result is read-only.");
  expect(queuedCommands).not.toHaveBeenCalled();
  expect(renderedText()).not.toContain("Queued changes could not be refreshed.");

  mocks.environment = {
    ...mocks.environment!,
    serverConfig: {
      ...config,
      environment: {
        ...config.environment,
        capabilities: { ...config.environment.capabilities, workflowVmResultReader: true },
      },
    },
  };
  await act(async () => renderer!.update(chatView(resultThreadId)));
  expect(queuedCommands).not.toHaveBeenCalled();
  expect(renderedText()).not.toContain("Queued changes could not be refreshed.");
});

it("keeps a follow-up draft with a file and explains why it cannot be sent", async () => {
  const id = ThreadId.make("workflow:attachment-draft");
  const config = mocks.environment!.serverConfig!;
  mocks.thread = { ...mocks.thread!, id };
  mocks.environment = {
    ...mocks.environment!,
    serverConfig: {
      ...config,
      environment: {
        ...config.environment,
        capabilities: {
          ...config.environment.capabilities,
          workflowVmResultReader: true,
          workflowVmFollowUp: { threadId: id, generation: 1 },
        },
      },
    },
  };
  mocks.locationState = {
    workflowOrigin: {
      accountId: "alice",
      organizationId: "org",
      repositoryId: RelayRepositoryId.make("repo"),
      jobId: "attachment-draft",
      threadId: id,
      workflowVmFollowUpGeneration: 1,
    },
  };
  const context = mocks.composer!.current.getSendContext();
  const file = new File(["details"], "details.txt", { type: "text/plain" });
  mocks.composer!.current.getSendContext = () => ({
    ...context,
    files: [
      {
        type: "file",
        id: "kept-file",
        name: file.name,
        mimeType: file.type,
        sizeBytes: file.size,
        file,
      },
    ],
  });
  await render(id, true);
  composerProps().promptRef.current = "Read my notes";

  await act(async () => {
    await composerProps().onSend();
  });

  expect(transport.dispatched).toEqual([]);
  expect(composerProps().promptRef.current).toBe("Read my notes");
  expect(renderedText()).toContain("Workflow VM follow-ups can’t include attachments.");
});

it.each(["personal", "machine-workflow"] as const)(
  "keeps queued changes visible in an offline writable %s thread",
  async (kind) => {
    const writableThreadId = ThreadId.make(kind === "personal" ? "personal" : "workflow:machine");
    const config = mocks.environment!.serverConfig!;
    mocks.thread = { ...mocks.thread!, id: writableThreadId };
    mocks.environment = {
      ...mocks.environment!,
      connection: { phase: "offline", error: null, traceId: null },
      serverConfig: {
        ...config,
        environment: {
          ...config.environment,
          capabilities: { ...config.environment.capabilities, workflowVmResultReader: false },
        },
      },
    };
    const queuedCommands = observeQueuedCommands(null);

    await render(writableThreadId);

    expect(queuedCommands).toHaveBeenCalledWith(environmentId, writableThreadId);
    expect(renderedText()).toContain("waiting for this");
    expect(renderedText()).not.toContain("This workflow result is read-only.");
  },
);

it("sends the first prompt on an empty finished workflow's existing checkout", async () => {
  const finishedThreadId = ThreadId.make("workflow:cancelled");
  const generation = 1;
  const config = mocks.environment!.serverConfig!;
  mocks.thread = {
    ...mocks.thread!,
    id: finishedThreadId,
    latestTurn: null,
    proposedPlans: [],
    interactionMode: "default",
  };
  mocks.environment = {
    ...mocks.environment!,
    serverConfig: {
      ...config,
      environment: {
        ...config.environment,
        capabilities: {
          ...config.environment.capabilities,
          sharedPromptQueue: true,
          workflowVmResultReader: true,
          workflowVmFollowUp: { threadId: finishedThreadId, generation },
        },
      },
    },
  };
  mocks.locationState = {
    workflowOrigin: {
      accountId: "alice",
      organizationId: "org",
      repositoryId: RelayRepositoryId.make("repo"),
      jobId: "cancelled",
      threadId: finishedThreadId,
      workflowVmFollowUpGeneration: generation,
    },
  };
  transport = makeSubmissionRuntime(appAtomRegistry, environmentId, true);
  const updateMetadata = vi
    .spyOn(threadEnvironment.updateMetadata, "run")
    .mockImplementation(() => {
      throw new Error("The follow-up relay does not allow modifying the workflow title.");
    });
  observeQueuedCommands(null);
  await render(finishedThreadId, true);

  composerProps().promptRef.current = "Continue the existing work";
  await act(async () => {
    await composerProps().onSend();
  });

  expect(updateMetadata).not.toHaveBeenCalled();
  expect(transport.dispatched).toMatchObject([
    {
      type: "thread.prompt.enqueue",
      threadId: finishedThreadId,
      message: { text: "Continue the existing work" },
    },
  ]);
  expect(transport.dispatched[0]).not.toHaveProperty("bootstrap");
});

describe("plan submission ownership", () => {
  it.each([
    { from: "alice", to: "bob" },
    { from: "alice", to: null },
    { from: null, to: "bob" },
  ])(
    "rejects a new-thread implementation after an account transition during creation: %j",
    async ({ from, to }) => {
      switchAccount(from);
      const creating = preparationBarrier();
      const createThread = vi
        .spyOn(threadEnvironment.create, "run")
        .mockImplementation(async () => {
          await creating.wait();
          return AsyncResult.success({ sequence: 1 });
        });
      const deleteThread = vi
        .spyOn(threadEnvironment.delete, "run")
        .mockResolvedValue(AsyncResult.success({ sequence: 2 }));
      await render();
      let submitting!: Promise<void>;
      await act(() => {
        submitting = Promise.resolve(composerProps().onImplementPlanInNewThread());
      });
      await creating.entered;
      expect(createThread).toHaveBeenCalledOnce();
      switchAccount(to);
      await act(async () => {
        creating.release();
        await submitting;
      });
      expect(transport.requests).toHaveLength(0);
      expect(transport.dispatched).toHaveLength(0);
      expect(deleteThread).toHaveBeenCalledOnce();
      expect(deleteThread.mock.calls[0]?.[1].input.threadId).toBe(
        createThread.mock.calls[0]?.[1].input.threadId,
      );
      expect(mocks.navigate).not.toHaveBeenCalled();
      expect(composerProps().isSendBusy).toBe(false);
    },
  );

  it("starts implementation with the captured account when it remains signed in", async () => {
    const creating = preparationBarrier();
    vi.spyOn(threadEnvironment.create, "run").mockImplementation(async () => {
      await creating.wait();
      return AsyncResult.success({ sequence: 1 });
    });
    const deleteThread = vi
      .spyOn(threadEnvironment.delete, "run")
      .mockResolvedValue(AsyncResult.success({ sequence: 2 }));
    await render();
    let submitting!: Promise<void>;
    await act(() => {
      submitting = Promise.resolve(composerProps().onImplementPlanInNewThread());
    });
    await creating.entered;
    await act(async () => {
      creating.release();
      await submitting;
    });
    expect(transport.requests[0]?.headers.get("authorization")).toBe("Bearer alice-token");
    expect(transport.dispatched).toMatchObject([
      {
        type: "thread.turn.start",
        issueTrackerAuthorization: "personal-grant",
        sourceProposedPlan: { threadId, planId: "plan" },
      },
    ]);
    expect(transport.dispatched[0]).not.toHaveProperty("expectedAccountId");
    expect(deleteThread).not.toHaveBeenCalled();
    expect(mocks.navigate).toHaveBeenCalledOnce();
    expect(composerProps().isSendBusy).toBe(false);
  });

  it("restores a plan follow-up and its review context after an account change during settings persistence", async () => {
    const persisting = preparationBarrier();
    const updateMetadata = vi
      .spyOn(threadEnvironment.updateMetadata, "run")
      .mockImplementation(async () => {
        await persisting.wait();
        return AsyncResult.success({ sequence: 1 });
      });
    const context = mocks.composer!.current.getSendContext();
    context.selectedModelSelection = { ...context.selectedModelSelection, model: "gpt-5.4-mini" };
    context.selectedModel = "gpt-5.4-mini";
    context.reviewComments = [
      {
        id: "review-1",
        sectionId: "file:a.ts",
        sectionTitle: "File comment",
        filePath: "a.ts",
        startIndex: 0,
        endIndex: 0,
        rangeLabel: "L1",
        text: "Keep this check",
        diff: "",
      },
    ];
    const threadRef = scopeThreadRef(environmentId, threadId);
    selectPrivateVmSkill();
    useComposerDraftStore.getState().setReviewComments(threadRef, context.reviewComments);
    await render();
    expect(composerProps().showPlanFollowUpPrompt).toBe(true);
    const original = useComposerDraftStore.getState().getComposerDraft(threadRef)!;
    composerProps().promptRef.current = original.prompt;
    let submitting!: Promise<void>;
    await act(() => {
      submitting = Promise.resolve(composerProps().onSend());
    });
    expect(updateMetadata).toHaveBeenCalledOnce();
    await persisting.entered;
    expect(composerProps().promptRef.current).toBe("");
    switchAccount("bob");
    await act(async () => {
      persisting.release();
      await submitting;
    });
    expect(transport.requests).toHaveLength(0);
    expect(transport.dispatched).toHaveLength(0);
    const restored = useComposerDraftStore.getState().getComposerDraft(threadRef)!;
    expect(restored.prompt).toBe(original.prompt);
    expect(restored.organizationSkills).toEqual(["review"]);
    expect(restored.reviewComments).toEqual(original.reviewComments);
    expect(composerProps().promptRef.current).toBe(original.prompt);
    expect(composerProps().isSendBusy).toBe(false);
  });

  it.each([true, false])(
    "preserves a newer draft after a failed plan send (original had a skill: %s)",
    async (hadSkill) => {
      const pending = preparationBarrier();
      vi.spyOn(threadEnvironment.updateMetadata, "run").mockImplementation(async () => {
        await pending.wait();
        return AsyncResult.success({ sequence: 1 });
      });
      const context = mocks.composer!.current.getSendContext();
      context.selectedModel = "gpt-5.4-mini";
      context.selectedModelSelection = {
        ...context.selectedModelSelection,
        model: context.selectedModel,
      };
      const original = hadSkill ? selectPrivateVmSkill() : "";
      const ref = scopeThreadRef(environmentId, threadId);
      await render();
      composerProps().promptRef.current = original;
      let sending!: Promise<void>;
      await act(() => {
        sending = Promise.resolve(composerProps().onSend());
      });
      await pending.entered;
      await act(() => {
        useComposerDraftStore.getState().setPrompt(ref, "A new idea");
      });
      switchAccount("bob");
      await act(async () => {
        pending.release();
        await sending;
      });
      expect(useComposerDraftStore.getState().getComposerDraft(ref)?.prompt).toBe("A new idea");
      const held = Object.values(useQueuedMessageStore.getState().queuesByThreadKey).flat();
      if (hadSkill)
        expect(held).toEqual([
          expect.objectContaining({
            prompt: original,
            organizationSkills: ["review"],
            holdUntilUserAction: true,
          }),
        ]);
      else expect(held).toEqual([]);
      expect(composerProps().showPlanFollowUpPrompt).toBe(true);
    },
  );

  it("sends a plan follow-up with the captured account when it stays the same", async () => {
    vi.spyOn(threadEnvironment.updateMetadata, "run").mockResolvedValue(
      AsyncResult.success({ sequence: 1 }),
    );
    const prompt = selectPrivateVmSkill();
    await render();
    expect(composerProps().showPlanFollowUpPrompt).toBe(true);
    composerProps().promptRef.current = prompt;
    await act(async () => {
      await composerProps().onSend();
    });
    expect(transport.requests[0]?.headers.get("authorization")).toBe("Bearer alice-token");
    expect(transport.dispatched).toMatchObject([
      {
        type: "thread.turn.start",
        threadId,
        interactionMode: "plan",
        message: { text: prompt, organizationSkills: ["review"] },
        issueTrackerAuthorization: "personal-grant",
      },
    ]);
    expect(transport.dispatched[0]).not.toHaveProperty("expectedAccountId");
  });

  it("keeps the draft and rejects compaction after an account change during settings persistence", async () => {
    mocks.thread = {
      ...mocks.thread!,
      interactionMode: "default",
      messages: [
        {
          id: MessageId.make("earlier-message"),
          role: "user",
          text: "Explain WP-218",
          turnId: null,
          createdAt,
          updatedAt: createdAt,
          streaming: false,
        },
      ],
    };
    const context = mocks.composer!.current.getSendContext();
    context.interactionMode = "default";
    context.selectedModelSelection = { ...context.selectedModelSelection, model: "gpt-5.4-mini" };
    const persisting = preparationBarrier();
    const updateMetadata = vi
      .spyOn(threadEnvironment.updateMetadata, "run")
      .mockImplementation(async () => {
        await persisting.wait();
        return AsyncResult.success({ sequence: 1 });
      });
    const threadRef = scopeThreadRef(environmentId, threadId);
    useComposerDraftStore.getState().setPrompt(threadRef, "Keep this unsent draft");
    await render();
    expect(composerProps().compactDisabled).toBe(false);
    const original = useComposerDraftStore.getState().getComposerDraft(threadRef);
    let submitting!: Promise<void>;
    await act(() => {
      submitting = Promise.resolve(composerProps().onCompactContext());
    });
    expect(updateMetadata).toHaveBeenCalledOnce();
    await persisting.entered;
    switchAccount("bob");
    await act(async () => {
      persisting.release();
      await submitting;
    });
    expect(transport.requests).toHaveLength(0);
    expect(transport.dispatched).toHaveLength(0);
    expect(useComposerDraftStore.getState().getComposerDraft(threadRef)).toEqual(original);
    expect(composerProps().isSendBusy).toBe(false);
  });
});

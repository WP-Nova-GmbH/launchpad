import {
  act,
  createElement,
  useLayoutEffect,
  type ComponentType,
  type PropsWithChildren,
  type ReactNode,
} from "react";
import { create, type ReactTestRenderer, type ReactTestRendererJSON } from "react-test-renderer";
import { afterEach, beforeEach, expect, vi } from "vite-plus/test";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Layer from "effect/Layer";
import type * as Exit from "effect/Exit";
import { it as effectIt } from "@effect/vitest";
import * as Data from "effect/Data";
import { ManagedRelayTenancy, managedRelaySessionAtom } from "@t3tools/client-runtime/relay";
import {
  setWorkflowSessionAccount,
  workflowDraftAtom,
  workflowSessionKey,
  updateWorkflowDrafts,
  beginWorkflowReview,
} from "@t3tools/client-runtime/relay/workflow-session";
import { appAtomRegistry, AppAtomRegistryProvider } from "../../rpc/atomRegistry";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts";
import { RelayRepositoryId, RelayTenancyForbiddenError } from "@t3tools/contracts/relay";
import type {
  RepositoryWorkflowJob,
  RespondToWorkflowJob,
  RepositoryWorkflowJobSummary,
  WorkflowJobPage,
  WorkflowJobPageQuery,
} from "@t3tools/contracts/workflows";

const fixture = vi.hoisted(() => ({
  accountId: "account",
  focused: true,
  currentTarget: true,
  appState: "active",
  appStateListeners: new Set<(state: string) => void>(),
  projectsAvailable: true,
  getToken: vi.fn().mockResolvedValue("fixture-token"),
  list: vi.fn<(repositoryId: string) => Promise<ReadonlyArray<RepositoryWorkflowJobSummary>>>(),
  page: vi.fn<(repositoryId: string, query: WorkflowJobPageQuery) => Promise<WorkflowJobPage>>(),
  navigate: vi.fn(),
  openResult: vi.fn(),
  alert: vi.fn(),
  review: vi.fn(),
  job: vi.fn<(jobId: string) => RepositoryWorkflowJob>(),
  respond: vi.fn<(payload: typeof RespondToWorkflowJob.Type) => RepositoryWorkflowJob>(),
}));
const host = (name: string) => (props: PropsWithChildren<Record<string, unknown>>) =>
  createElement(
    name,
    props,
    props.children ?? [
      typeof props.label === "string" ? props.label : null,
      typeof props.value === "string" ? props.value : null,
      typeof props.subtitle === "string" ? props.subtitle : null,
    ],
  );
class FixtureReadError extends Data.TaggedError("FixtureReadError")<{ readonly message: string }> {}
type Request = {
  effect: Effect.Effect<unknown, FixtureReadError, ManagedRelayTenancy.ManagedRelayTenancyClient>;
  resolve: (result: Exit.Exit<unknown, FixtureReadError>) => void;
};
let requests: Queue.Queue<Request> | null = null;
let deliveries: Array<Promise<Exit.Exit<unknown, FixtureReadError>>> = [];

// The web test harness already owns the renderer. Mock only the native platform edges;
// execute the actual mobile screen so repository selection and its effects stay integrated.
vi.mock(
  "../../../../mobile/node_modules/react/index.js",
  async () => await vi.importActual("react"),
);
vi.mock(
  "../../../../mobile/node_modules/@effect/atom-react",
  async () => await vi.importActual("@effect/atom-react"),
);
vi.mock("../../../../mobile/src/features/settings/SavedWorkflowResults", () => ({
  SavedWorkflowResults: ({
    onCurrentTargetChange,
  }: {
    onCurrentTargetChange: (current: boolean) => void;
  }) => {
    const current = fixture.currentTarget;
    useLayoutEffect(() => onCurrentTargetChange(current), [onCurrentTargetChange, current]);
    return null;
  },
}));
vi.mock("../../../../mobile/node_modules/react-native/index.js", () => ({
  View: host("view"),
  ScrollView: host("scroll-view"),
  Text: host("text"),
  TextInput: host("input"),
  Pressable: host("button"),
  Linking: { openURL: vi.fn() },
  Platform: { OS: "ios" },
  Alert: { alert: fixture.alert },
  AppState: {
    get currentState() {
      return fixture.appState;
    },
    addEventListener: (_event: string, listener: (state: string) => void) => {
      fixture.appStateListeners.add(listener);
      return { remove: () => fixture.appStateListeners.delete(listener) };
    },
  },
}));
vi.mock("../../../../mobile/node_modules/@clerk/expo/dist/index.js", () => ({
  useAuth: () => ({ isSignedIn: true, userId: fixture.accountId, getToken: fixture.getToken }),
}));
vi.mock("../../../../mobile/node_modules/@react-navigation/native/lib/module/index.js", () => ({
  useNavigation: () => ({ navigate: fixture.navigate }),
  useIsFocused: () => fixture.focused,
}));
vi.mock("../../../../mobile/src/state/atom-registry", () => ({ appAtomRegistry }));
vi.mock("../../../../mobile/src/features/cloud/publicConfig", () => ({
  hasCloudPublicConfig: () => true,
  resolveRelayClerkTokenOptions: () => ({}),
}));
vi.mock("../../../../mobile/src/lib/uuid", () => ({ uuidv4: () => "fixture-control-id" }));
vi.mock("../../../../mobile/src/state/threads", () => ({ openPortableThreadChat: "open-result" }));
vi.mock("../../../../mobile/src/state/use-atom-command", () => ({
  useAtomCommand: () => fixture.openResult,
}));
vi.mock("../../../../mobile/src/features/review/reviewState", () => ({
  setReviewSelectedSectionId: fixture.review,
}));
vi.mock("../../../../mobile/src/features/settings/components/SettingsScreen", () => ({
  SettingsScreen: host("screen"),
}));
vi.mock("../../../../mobile/src/features/settings/components/SettingsSection", () => ({
  SettingsSection: (props: PropsWithChildren<{ trailing?: ReactNode }>) =>
    createElement("section", props, props.trailing, props.children),
}));
vi.mock("../../../../mobile/src/features/settings/components/SettingsActionRow", () => ({
  SettingsActionRow: host("action"),
}));
vi.mock("../../../../mobile/src/components/AppSymbol", () => ({ SymbolView: host("symbol") }));
vi.mock("../../../../mobile/src/features/settings/components/SettingsRow", () => ({
  SettingsRow: host("row"),
}));
vi.mock("../../../../mobile/src/components/SegmentedControl", () => ({
  SegmentedControl: ({
    options,
    onSelect,
  }: {
    options: ReadonlyArray<{ value: string; label: string }>;
    onSelect: (value: string) => void;
  }) =>
    createElement(
      "segmented",
      null,
      options.map((option) =>
        createElement("action", {
          key: option.value,
          label: option.label,
          onPress: () => onSelect(option.value),
        }),
      ),
    ),
}));
vi.mock("../../../../mobile/src/lib/runtime", () => ({
  get runtimeContextLayer() {
    return testRelayLayer;
  },
  runtime: {
    runPromiseExit: (effect: Request["effect"]) => {
      const delivery = new Promise<Exit.Exit<unknown, FixtureReadError>>((resolve) => {
        if (!requests)
          throw new FixtureReadError({ message: "Native test service is not running" });
        Queue.offerUnsafe(requests, { effect, resolve });
      });
      deliveries.push(delivery);
      return delivery;
    },
  },
}));

const repository = (id: string) => ({
  repository: {
    repositoryId: RelayRepositoryId.make(id),
    organizationId: "organization",
    name: id,
    canonicalKeys: [],
  },
  role: "maintainer",
});
const summary = (id: string): RepositoryWorkflowJobSummary => ({
  jobId: id,
  repositoryId: RelayRepositoryId.make("A"),
  workflowId: "workflow",
  runtime: {
    kind: "machine",
    environmentId: EnvironmentId.make("environment"),
    projectId: ProjectId.make("project"),
  },
  instruction: id,
  status: "done",
  detail: null,
  createdAt: "2026-10-13",
  updatedAt: "2026-10-13",
});
const detail: RepositoryWorkflowJob = {
  ...summary("Older direct job"),
  workflow: null,
  progress: null,
};
const client = {
  listRepositories: () => Effect.succeed([repository("A"), repository("B")]),
  getOrganization: () => Effect.succeed({ role: "admin" }),
  listOrganizationProjects: () =>
    fixture.projectsAvailable
      ? Effect.succeed([])
      : Effect.fail(new FixtureReadError({ message: "Machine checkout catalog unavailable" })),
  pageWorkflowJobs: ({
    repositoryId,
    query,
  }: {
    repositoryId: string;
    query: WorkflowJobPageQuery;
  }) =>
    Effect.tryPromise({
      try: () => fixture.page(repositoryId, query),
      catch: (cause) =>
        new FixtureReadError({
          message: cause instanceof Error ? cause.message : "Recent list failed",
        }),
    }),
  getWorkflowJob: ({ jobId }: { jobId: string }) => Effect.sync(() => fixture.job(jobId)),
  respondToWorkflowJob: ({ payload }: { payload: typeof RespondToWorkflowJob.Type }) =>
    Effect.sync(() => fixture.respond(payload)),
};
const testRelayLayer = Layer.succeed(
  ManagedRelayTenancy.ManagedRelayTenancyClient,
  client as unknown as ManagedRelayTenancy.ManagedRelayTenancyClient["Service"],
);
type Params = { repositoryId?: string; jobId?: string };
type Props = { route: { params: Params | undefined } };
const { workflowJobsDestination } = await vi.importActual<{
  workflowJobsDestination: (repositoryId: string, jobId: string) => unknown;
}>("../../../../mobile/src/lib/adaptive-navigation");
const { WorkflowJobsScreen } = await vi.importActual<{ WorkflowJobsScreen: ComponentType<Props> }>(
  "../../../../mobile/src/features/settings/WorkflowJobsScreen",
);
let renderer: ReactTestRenderer | undefined;
function deferred<A>() {
  let resolve!: (value: A) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<A>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}
function text(node: ReactTestRendererJSON | ReactTestRendererJSON[] | string | null): string {
  if (!node) return "";
  if (typeof node === "string") return node;
  if (Array.isArray(node)) return node.map(text).join(" ");
  return (node.children ?? []).map(text).join(" ");
}
const content = () => text(renderer!.toJSON());
const jobsRoute = (params: Params | undefined) => (
  <AppAtomRegistryProvider>
    <WorkflowJobsScreen route={{ params }} />
  </AppAtomRegistryProvider>
);
async function mount(params: Params | undefined, waitForList = true) {
  const start = deliveries.length;
  await act(async () => {
    renderer = create(jobsRoute(params));
  });
  // The catalog owns three receipts; selected-job reads stay independent of a delayed list.
  await act(async () => {
    await Promise.all(deliveries.slice(start, start + 3));
  });
  await act(async () => {
    if (waitForList) await deliveries[start + 3];
    if (params?.jobId) await deliveries[start + 4];
  });
}
async function finishReadsSince(start: number) {
  while (start < deliveries.length) {
    const pending = deliveries.slice(start);
    start += pending.length;
    await act(async () => {
      await Promise.all(pending);
    });
  }
}
async function press(label: string, waitForRead = true) {
  const before = deliveries.length;
  await act(async () => {
    const button = renderer!.root.findAll((node) => {
      if (typeof node.props.onPress !== "function") return false;
      if (node.props.label === label) return true;
      return (
        node.props.accessibilityRole === "button" &&
        node.findAll((child) => String(child.type) === "text" && child.children.join("") === label)
          .length > 0
      );
    })[0];
    expect(button, `Button "${label}"`).toBeDefined();
    button!.props.onPress();
  });
  if (waitForRead) await finishReadsSince(before);
}
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  fixture.accountId = "account";
  fixture.focused = true;
  fixture.currentTarget = true;
  fixture.appState = "active";
  fixture.appStateListeners.clear();
  fixture.projectsAvailable = true;
  fixture.navigate.mockReset().mockImplementation((screen, destination) => {
    if (
      screen === "SettingsSheet" &&
      destination?.screen === "SettingsContent" &&
      destination.params?.screen === "SettingsWorkflowJobs"
    ) {
      renderer!.update(jobsRoute(destination.params.params));
    }
  });
  fixture.alert.mockReset();
  fixture.review.mockReset();
  fixture.openResult.mockReset().mockResolvedValue({
    _tag: "Success",
    value: {
      environmentId: EnvironmentId.make("moved-vm"),
      threadId: ThreadId.make("thread"),
      workflowVmGeneration: 1,
    },
  });
  fixture.job.mockReset().mockReturnValue(detail);
  fixture.respond.mockReset();
  fixture.list.mockReset().mockResolvedValue([]);
  fixture.page.mockReset().mockImplementation(async (repositoryId) => ({
    jobs: await fixture.list(repositoryId),
    nextCursor: null,
  }));
  appAtomRegistry.set(managedRelaySessionAtom, null);
  setWorkflowSessionAccount(appAtomRegistry, null);
  setWorkflowSessionAccount(appAtomRegistry, fixture.accountId);
});
afterEach(async () => {
  await act(() => renderer?.unmount());
  renderer = undefined;
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const nativeSuite = effectIt.layer(testRelayLayer);
nativeSuite("native recent runs through repository and result-return routes", (it) => {
  const screenTest = (name: string, body: () => Promise<void>) =>
    it.effect(name, () =>
      Effect.gen(function* () {
        const queue = yield* Queue.unbounded<Request>();
        requests = queue;
        deliveries = [];
        yield* Effect.forever(
          Effect.gen(function* () {
            const request = yield* Queue.take(queue);
            yield* Effect.gen(function* () {
              request.resolve(yield* Effect.exit(request.effect));
            }).pipe(Effect.forkScoped);
          }),
        ).pipe(Effect.forkScoped);
        yield* Effect.promise(body);
      }),
    );
  const resultJob: RepositoryWorkflowJob = {
    ...detail,
    progress: {
      revision: 5,
      status: "done",
      threadId: ThreadId.make("thread"),
      detail: null,
      checkpoint: {
        checkpointId: "checkpoint",
        turnId: "turn",
        checkpointRef: "ref",
        checkpointTurnCount: 3,
      },
    },
  };
  const vmReview = {
    ...resultJob,
    runtime: { kind: "vm", threadId: ThreadId.make("thread") },
    status: "awaiting_review",
    progress: { ...resultJob.progress!, status: "awaiting_review" },
    viewerControls: { canApprove: true, canRespond: false, canCancel: true },
  } satisfies RepositoryWorkflowJob;

  const workingAgent = {
    ...vmReview,
    status: "running",
    workflow: {
      workflowId: "workflow",
      repositoryId: "A",
      organizationId: "organization",
      revision: 1,
      archived: false,
      createdAt: vmReview.createdAt,
      updatedAt: vmReview.updatedAt,
      definition: {
        name: "Implement issue",
        target: { kind: "vm", baseBranch: null },
        steps: [
          {
            id: "agent",
            kind: "agent",
            title: "Implement",
            instruction: "Implement the issue.",
            modelSelection: null,
          },
          { id: "review", kind: "review", title: "Review", role: "member" },
        ],
      },
    },
    progress: {
      ...vmReview.progress,
      status: "running",
      stepId: "agent",
      generation: 0,
      hasThread: true,
      steps: [{ stepId: "agent", generation: 0, status: "running" }],
      checkpoint: null,
    },
    agentActivity: {
      message: "I found the dependency that causes this.",
      tool: "Running a command",
      updatedAt: "2026-11-27T09:04:00.000Z",
    },
  } satisfies RepositoryWorkflowJob;

  screenTest(
    "shows current Agent activity and opens its VM conversation read-only on request",
    async () => {
      fixture.job.mockReturnValue(workingAgent);
      await mount({ repositoryId: "A", jobId: workingAgent.jobId });
      expect(content()).toContain(workingAgent.agentActivity.message);
      expect(content()).toContain(workingAgent.agentActivity.tool);
      expect(content()).toContain("Last activity");
      expect(fixture.openResult).not.toHaveBeenCalled();
      await press("Open conversation");
      expect(fixture.openResult).toHaveBeenCalledExactlyOnceWith({
        threadId: workingAgent.progress.threadId,
        title: "Implement issue",
        workflowResult: {
          accountId: fixture.accountId,
          repositoryId: "A",
          organizationId: "organization",
          jobId: workingAgent.jobId,
        },
      });
      expect(fixture.navigate).toHaveBeenCalledWith(
        "Thread",
        expect.objectContaining({
          environmentId: "moved-vm",
          threadId: workingAgent.progress.threadId,
          workflowOrigin: expect.objectContaining({ workflowVmResultReader: true }),
        }),
      );
    },
  );

  screenTest("opens the live VM conversation when the first result cannot be saved", async () => {
    fixture.job.mockReturnValue({
      ...vmReview,
      workflow: workingAgent.workflow,
      progress: {
        ...workingAgent.progress,
        status: "awaiting_review",
        checkpoint: vmReview.progress.checkpoint,
        resultSaving: {
          publicationId: "84cb8223-35eb-4105-88d6-6a19f293e311",
          resultId: null,
          stepId: "agent",
          state: "failed",
          retryable: true,
          detail: "The result store could not confirm the write.",
        },
      },
    });
    await mount({ repositoryId: "A", jobId: workingAgent.jobId });
    expect(content()).toContain("Couldn’t save result");
    expect(content()).not.toContain(workingAgent.agentActivity.message);

    await press("Open conversation");
    expect(fixture.navigate).toHaveBeenCalledExactlyOnceWith(
      "Thread",
      expect.objectContaining({
        environmentId: "moved-vm",
        threadId: workingAgent.progress.threadId,
        workflowOrigin: expect.objectContaining({ workflowVmResultReader: true }),
      }),
    );
  });

  screenTest("discards an open from the previous Agent attempt when rework begins", async () => {
    fixture.job.mockReturnValue(workingAgent);
    const opening = deferred<unknown>();
    fixture.openResult.mockReturnValueOnce(opening.promise);
    await mount({ repositoryId: "A", jobId: workingAgent.jobId });
    await press("Open conversation");
    fixture.job.mockReturnValue({
      ...workingAgent,
      progress: {
        ...workingAgent.progress,
        revision: 6,
        generation: 1,
        steps: [{ stepId: "agent", generation: 1, status: "running" }],
      },
      agentActivity: { message: null, tool: null, updatedAt: null },
    });
    const before = deliveries.length;
    await act(() => {
      for (const notify of fixture.appStateListeners) notify("active");
    });
    await act(async () => {
      await Promise.all(deliveries.slice(before));
    });
    expect(content()).toContain("Waiting for the Agent’s first update.");
    expect(content()).not.toContain(workingAgent.agentActivity.message);
    const openButton = () =>
      renderer!.root.findAll((node) => node.props.label === "Open conversation")[0]!;
    expect(openButton().props.disabled).toBe(false);
    const secondOpening = deferred<unknown>();
    fixture.openResult.mockReturnValueOnce(secondOpening.promise);
    await press("Open conversation");
    expect(fixture.openResult).toHaveBeenCalledTimes(2);
    await act(async () => {
      opening.resolve({
        _tag: "Success",
        value: {
          environmentId: "moved-vm",
          threadId: workingAgent.progress.threadId,
          workflowVmGeneration: 1,
        },
      });
      await opening.promise;
    });
    expect(fixture.navigate).not.toHaveBeenCalled();
    expect(openButton().props.disabled).toBe(true);
    await act(async () => {
      secondOpening.resolve({
        _tag: "Success",
        value: {
          environmentId: "current-vm",
          threadId: workingAgent.progress.threadId,
          workflowVmGeneration: 2,
        },
      });
      await secondOpening.promise;
    });
    expect(fixture.navigate).toHaveBeenCalledExactlyOnceWith(
      "Thread",
      expect.objectContaining({
        environmentId: "current-vm",
        workflowOrigin: expect.objectContaining({ workflowVmResultReader: true }),
      }),
    );
  });

  screenTest(
    "removes visible Agent activity and discards an open when repository access is revoked",
    async () => {
      fixture.job.mockReturnValue(workingAgent);
      const opening = deferred<unknown>();
      fixture.openResult.mockReturnValueOnce(opening.promise);
      await mount({ repositoryId: "A", jobId: workingAgent.jobId });
      await press("Open conversation");
      fixture.job.mockImplementation(() => {
        throw new Error("Repository access removed.", {
          cause: new RelayTenancyForbiddenError({
            code: "tenancy_forbidden",
            reason: "no_repository_access",
            traceId: "trace",
          }),
        });
      });
      const before = deliveries.length;
      await act(() => {
        for (const notify of fixture.appStateListeners) notify("active");
      });
      await act(async () => {
        await Promise.all(deliveries.slice(before));
      });
      expect(content()).toContain("Repository access removed.");
      expect(content()).not.toContain(workingAgent.agentActivity.message);
      expect(content()).not.toContain("Open conversation");
      await act(async () => {
        opening.resolve({
          _tag: "Success",
          value: {
            environmentId: "moved-vm",
            threadId: workingAgent.progress.threadId,
            workflowVmGeneration: 1,
          },
        });
        await opening.promise;
      });
      expect(fixture.navigate).not.toHaveBeenCalled();
    },
  );

  screenTest(
    "opens the exact VM Review and blocks approval after returning from a stale checkpoint",
    async () => {
      fixture.job.mockReturnValue(vmReview);
      beginWorkflowReview(
        appAtomRegistry,
        {
          accountId: fixture.accountId,
          organizationId: "organization",
          repositoryId: RelayRepositoryId.make("A"),
        },
        vmReview.jobId,
        "old-visit",
        { checkpointId: "old-checkpoint", turnId: "old-turn", checkpointTurnCount: 2 },
      );
      await mount({
        repositoryId: "A",
        jobId: vmReview.jobId,
      });
      expect(content()).not.toContain("Review changed");
      await press("Run actions");
      expect(content()).toContain("Cancel run");
      await press("Inspect saved diff");
      expect(content()).not.toContain("Request changes");
      const approval = renderer!.root
        .findAll((node) => String(node.type) === "action")
        .find((node) => node.props.label === "Approve result")!;
      expect(approval.props.disabled).toBe(true);
      await press("Approve result");
      expect(fixture.respond).not.toHaveBeenCalled();
      expect(content()).not.toContain("Inspect agent result");
      expect(content()).not.toContain("Inspect live diff");
      expect(fixture.openResult).not.toHaveBeenCalled();
      await act(() => renderer!.unmount());
      await mount({ repositoryId: "A", jobId: vmReview.jobId });
      expect(content()).not.toContain("Review changed");
      await press("Inspect saved diff");
      const returnedApproval = renderer!.root
        .findAll((node) => String(node.type) === "action")
        .find((node) => node.props.label === "Approve result")!;
      expect(returnedApproval.props.disabled).toBe(true);
      await press("Approve result");
      expect(fixture.respond).not.toHaveBeenCalled();
      expect(fixture.openResult).not.toHaveBeenCalled();
    },
  );

  screenTest("explains the pending checkpoint check on a Machine review", async () => {
    const review = {
      ...resultJob,
      status: "awaiting_review",
      progress: { ...resultJob.progress!, status: "awaiting_review" },
    } satisfies RepositoryWorkflowJob;
    fixture.job.mockReturnValue(review);
    await mount({ repositoryId: "A", jobId: review.jobId });
    await act(() => {
      beginWorkflowReview(
        appAtomRegistry,
        {
          accountId: fixture.accountId,
          organizationId: "organization",
          repositoryId: RelayRepositoryId.make(review.repositoryId),
        },
        review.jobId,
        "review-visit",
        { checkpointId: "checkpoint", turnId: "turn", checkpointTurnCount: 3 },
      );
    });
    expect(content()).toContain("Checking the current review");
    expect(renderer!.root.findAllByProps({ label: "Approve result" })[0]?.props.disabled).toBe(
      true,
    );

    const before = deliveries.length;
    await act(() => {
      for (const notify of fixture.appStateListeners) notify("active");
    });
    await finishReadsSince(before);
    expect(content()).not.toContain("Checking the current review");
  });

  screenTest("shows a durable offline approval as pending on mobile", async () => {
    fixture.projectsAvailable = false;
    fixture.job.mockReturnValue({
      ...vmReview,
      responsePending: true,
      pendingResponseOperation: "approve",
    });
    await mount({ repositoryId: "A", jobId: vmReview.jobId });
    expect(content()).toContain("Approval pending");
    expect(content()).not.toContain("Approve result");
  });

  const queuedAutomaticVm = {
    ...vmReview,
    workflow: null,
    runtime: null,
    progress: null,
    status: "queued",
    detail: "Waiting for a VM slot.",
    vmAdmission: { codexConnectionId: "codex", hasSecrets: true },
    origin: {
      kind: "automation",
      organizationId: "organization",
      repositoryId: "A",
      workflowId: "workflow",
      source: {
        provider: "linear",
        applicationId: "app",
        workspaceId: "workspace",
        connectionId: "source",
        grantId: "grant",
      },
      occurrenceId: "event",
    },
  } satisfies RepositoryWorkflowJob;

  screenTest("labels a queued automatic VM and respects denied cancellation", async () => {
    fixture.list.mockResolvedValue([
      {
        ...summary(queuedAutomaticVm.jobId),
        status: "queued",
        runtime: null,
        targetKind: "vm",
        originSummary: { kind: "automation", workflowName: "Linear VM workflow" },
      },
    ]);
    fixture.job.mockReturnValue({
      ...queuedAutomaticVm,
      viewerControls: { canCancel: false, canApprove: false, canRespond: false },
    });
    await mount({ repositoryId: "A" });
    expect(content()).toContain("Linear VM workflow");
    expect(content()).toContain("Workflow VM");
    await press(queuedAutomaticVm.jobId);
    expect(content()).toContain("Workflow VM");
    await press("Run context");
    expect(content()).toContain("Started by workflow");
    expect(content()).toContain("Waiting for a VM slot.");
    expect(content()).not.toContain("Run actions");
    expect(content()).not.toContain("Cancel run");
  });

  screenTest("cancels a queued automatic VM run when the viewer has permission", async () => {
    const queued = {
      ...queuedAutomaticVm,
      viewerControls: { canCancel: true, canApprove: false, canRespond: false },
    };
    fixture.job.mockReturnValue(queued);
    fixture.respond.mockImplementation(() => {
      const cancelled = { ...queued, status: "cancelled" as const };
      fixture.job.mockReturnValue(cancelled);
      return cancelled;
    });
    await mount({ repositoryId: "A", jobId: queued.jobId });
    await press("Run actions");
    await press("Cancel run");
    expect(fixture.respond).not.toHaveBeenCalled();
    const actions = fixture.alert.mock.calls[0]![2] as ReadonlyArray<{
      text: string;
      onPress?: () => void;
    }>;
    const before = deliveries.length;
    await act(() => actions.find((action) => action.text === "Cancel run")?.onPress?.());
    await act(async () => {
      await Promise.all(deliveries.slice(before));
    });
    expect(fixture.respond).toHaveBeenCalledExactlyOnceWith({ operation: "cancel" });
    expect(content()).toContain("Cancelled");
  });
  screenTest("keeps checking a cancelled run while its result save retry is queued", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const saved: RepositoryWorkflowJob = {
      ...resultJob,
      status: "cancelled",
      progress: { ...resultJob.progress!, status: "cancelled" },
    };
    const failed: RepositoryWorkflowJob = {
      ...saved,
      progress: {
        ...saved.progress!,
        resultSaving: {
          publicationId: "publication",
          resultId: "partial-result",
          state: "failed",
          detail: "The result could not be uploaded.",
          retryable: true,
        },
      },
    };
    fixture.job.mockReturnValue(failed);
    fixture.respond.mockImplementation(() => {
      const queued = { ...failed, resultSaveRetryPending: true };
      fixture.job.mockReturnValue(queued);
      return queued;
    });
    await mount({ repositoryId: "A", jobId: failed.jobId });
    await press("Retry saving");
    expect(content()).toContain("Save retry queued");
    expect(
      renderer!.root.find(
        (node) => String(node.type) === "action" && node.props.label === "Retry saving",
      ).props.disabled,
    ).toBe(true);

    fixture.job.mockReturnValue(saved);
    const before = deliveries.length;
    await act(() => vi.advanceTimersByTime(5000));
    await finishReadsSince(before);
    expect(content()).not.toContain("Save retry queued");
    expect(content()).not.toContain("Couldn’t save result");
  });
  screenTest(
    "opens a completed workflow result and its saved diff at the moved location",
    async () => {
      fixture.job.mockReturnValue(resultJob);
      await mount({ repositoryId: "A", jobId: resultJob.jobId });
      await press("Inspect result");
      expect(fixture.review).toHaveBeenCalledWith("moved-vm:thread", "turn:3");
      expect(fixture.navigate).toHaveBeenCalledWith(
        "ThreadReview",
        expect.objectContaining({
          environmentId: "moved-vm",
          workflowOrigin: expect.objectContaining({
            jobId: resultJob.jobId,
            threadId: "thread",
            repositoryId: "A",
          }),
        }),
      );
      await press("Inspect agent result");
      expect(fixture.navigate).toHaveBeenLastCalledWith(
        "Thread",
        expect.objectContaining({ environmentId: "moved-vm", threadId: "thread" }),
      );
    },
  );
  screenTest("shows a result-location error and allows opening to be retried", async () => {
    fixture.job.mockReturnValue(resultJob);
    fixture.openResult.mockRejectedValueOnce(new Error("Cannot resolve result location"));
    await mount({ repositoryId: "A", jobId: resultJob.jobId });
    await press("Inspect result");
    expect(content()).toContain("Cannot resolve result location");
    expect(fixture.navigate).not.toHaveBeenCalled();
    await press("Inspect result");
    expect(fixture.navigate).toHaveBeenCalledWith(
      "ThreadReview",
      expect.objectContaining({ environmentId: "moved-vm" }),
    );
  });
  screenTest(
    "reopens a run after leaving a pending lookup and ignores its older completion",
    async () => {
      fixture.job.mockReturnValue(resultJob);
      fixture.list.mockResolvedValue([summary(resultJob.jobId)]);
      const oldReply = deferred<unknown>();
      const newReply = deferred<unknown>();
      fixture.openResult
        .mockReturnValueOnce(oldReply.promise)
        .mockReturnValueOnce(newReply.promise);
      await mount({ repositoryId: "A", jobId: resultJob.jobId });
      await press("Inspect agent result");
      await press("Back to jobs");
      fixture.navigate.mockClear();
      await press(resultJob.jobId);
      const resultControl = () =>
        renderer!.root
          .findAll((node) => String(node.type) === "action")
          .find((node) => node.props.label === "Inspect agent result")!;
      expect(resultControl().props.disabled).toBe(false);
      await press("Inspect agent result");
      expect(fixture.openResult).toHaveBeenCalledTimes(2);
      await act(async () => {
        oldReply.resolve({
          _tag: "Success",
          value: { environmentId: "old-vm", threadId: "thread" },
        });
        await oldReply.promise;
      });
      expect(fixture.navigate).not.toHaveBeenCalled();
      expect(resultControl().props.disabled).toBe(true);
      await act(async () => {
        newReply.resolve({
          _tag: "Success",
          value: { environmentId: "new-vm", threadId: "thread" },
        });
        await newReply.promise;
      });
      expect(resultControl().props.disabled).toBe(false);
      expect(fixture.navigate).toHaveBeenCalledTimes(1);
      expect(fixture.navigate).toHaveBeenCalledWith(
        "Thread",
        expect.objectContaining({ environmentId: "new-vm" }),
      );
    },
  );
  screenTest("releases native result controls after a relay-session replacement", async () => {
    fixture.job.mockReturnValue(resultJob);
    const reply = deferred<unknown>();
    fixture.openResult.mockReturnValueOnce(reply.promise);
    await mount({ repositoryId: "A", jobId: resultJob.jobId });
    await press("Inspect agent result");
    appAtomRegistry.set(managedRelaySessionAtom, {
      accountId: fixture.accountId,
      readClerkToken: () => Effect.succeed("replacement-token"),
    });
    await act(async () => {
      reply.resolve({ _tag: "Success", value: { environmentId: "old-vm", threadId: "thread" } });
      await reply.promise;
    });
    expect(fixture.navigate).not.toHaveBeenCalled();
    expect(
      renderer!.root
        .findAll((node) => String(node.type) === "action")
        .find((node) => node.props.label === "Inspect agent result")!.props.disabled,
    ).toBe(false);
    await press("Inspect agent result");
    expect(fixture.navigate).toHaveBeenCalledTimes(1);
  });
  screenTest(
    "preserves native feedback when returning to review and keeps it closed across refresh",
    async () => {
      const review: RepositoryWorkflowJob = {
        ...resultJob,
        status: "awaiting_review",
        progress: {
          ...resultJob.progress!,
          status: "awaiting_review",
          checkpoint: {
            checkpointId: "checkpoint",
            turnId: "turn",
            checkpointRef: "ref",
            checkpointTurnCount: 3,
            kind: "review",
            role: "member",
          },
        },
      };
      fixture.job.mockReturnValue(review);
      await mount({ repositoryId: "A", jobId: review.jobId });
      await press("Request changes");
      await act(() =>
        renderer!.root.findByType("input").props.onChangeText("Explain the migration"),
      );
      expect(content()).not.toContain("Approve result");
      await press("Back to review");
      expect(renderer!.root.findAllByType("input")).toHaveLength(0);
      expect(content()).toContain("Approve result");
      const before = deliveries.length;
      await act(() => fixture.appStateListeners.forEach((listener) => listener("active")));
      await act(async () => {
        await Promise.all(deliveries.slice(before));
      });
      expect(renderer!.root.findAllByType("input")).toHaveLength(0);
      await press("Request changes");
      expect(renderer!.root.findByType("input").props.value).toBe("Explain the migration");
    },
  );
  screenTest(
    "rejects a stale native Input press after changing results or losing permission",
    async () => {
      const job = {
        ...vmReview,
        status: "awaiting_input",
        viewerControls: { ...vmReview.viewerControls, canRespond: true },
        progress: {
          ...vmReview.progress,
          status: "awaiting_input",
          checkpoint: {
            kind: "input",
            checkpointId: "confirm",
            stepId: "input",
            generation: 0,
            role: "member",
            question: "Where should we deploy?",
          },
        },
      } satisfies RepositoryWorkflowJob;
      const params = { repositoryId: "A", jobId: job.jobId };
      fixture.job.mockReturnValue(job);
      fixture.currentTarget = false;
      await mount(params);
      const answerFields = () =>
        renderer!.root
          .findAllByType("input")
          .filter((node) => node.props.accessibilityLabel === "Checkpoint answer");
      expect(answerFields()).toHaveLength(0);
      const selectTarget = (current: boolean) =>
        act(() => {
          fixture.currentTarget = current;
          renderer!.update(jobsRoute(params));
        });
      await selectTarget(true);
      await act(() => answerFields()[0]!.props.onChangeText("Staging"));
      const stalePress = renderer!.root.findAllByProps({ label: "Submit answer" })[0]!.props
        .onPress;
      await selectTarget(false);
      expect(answerFields()).toHaveLength(0);
      await act(async () => stalePress());
      expect(fixture.respond).not.toHaveBeenCalled();

      const readPermission = async (canRespond: boolean) => {
        fixture.job.mockReturnValue({
          ...job,
          viewerControls: { ...job.viewerControls, canRespond },
        });
        const before = deliveries.length;
        await act(() => fixture.appStateListeners.forEach((listener) => listener("active")));
        await finishReadsSince(before);
      };
      await readPermission(false);
      await selectTarget(true);
      expect(answerFields()).toHaveLength(0);
      await act(async () => stalePress());
      expect(fixture.respond).not.toHaveBeenCalled();
      await readPermission(true);
      expect(answerFields()[0]!.props.value).toBe("Staging");
      fixture.respond.mockReturnValue({ ...job, responsePending: true });
      await press("Submit answer");
      expect(fixture.respond).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ operation: "input", checkpointId: "confirm", text: "Staging" }),
      );
    },
  );
  for (const operation of ["approve", "input", "request_changes"] as const) {
    screenTest(
      `keeps native controls blocked after a saved ${operation} until a refreshed acknowledgement`,
      async () => {
        const status = operation === "input" ? "awaiting_input" : "awaiting_review";
        const job: RepositoryWorkflowJob = {
          ...detail,
          status,
          responsePending: false,
          progress: {
            revision: 5,
            status,
            threadId: ThreadId.make("thread"),
            detail: null,
            manualPauseSupported: true,
            checkpoint:
              operation === "input"
                ? {
                    kind: "input",
                    checkpointId: "checkpoint",
                    stepId: "input",
                    generation: 0,
                    role: "member",
                    question: "What should the agent do?",
                  }
                : {
                    kind: "review",
                    checkpointId: "checkpoint",
                    turnId: "turn",
                    checkpointRef: "ref",
                    checkpointTurnCount: 1,
                    role: "member",
                  },
          },
        };
        fixture.job.mockReturnValue(job);
        fixture.respond.mockImplementation(() => {
          const pending = { ...job, responsePending: true };
          fixture.job.mockReturnValue(pending);
          return pending;
        });
        await mount({ repositoryId: "A", jobId: job.jobId });
        if (operation === "request_changes") await press("Request changes");
        if (operation !== "approve") {
          await act(() =>
            renderer!.root
              .findAllByType("input")
              .find(
                (node) =>
                  node.props.accessibilityLabel ===
                  (operation === "input" ? "Checkpoint answer" : "Rework feedback"),
              )!
              .props.onChangeText("Keep this response"),
          );
        }
        const submitLabel =
          operation === "approve"
            ? "Approve result"
            : operation === "input"
              ? "Submit answer"
              : "Send feedback";
        const firstSubmit = renderer!.root.findAll((node) => node.props.label === submitLabel)[0]!
          .props.onPress;
        await press(submitLabel);
        expect(fixture.respond).toHaveBeenCalledTimes(1);
        expect(fixture.respond.mock.calls[0]![0].operation).toBe(operation);
        expect(content()).toContain("Response pending; waiting for the environment.");
        const pendingActions = renderer!.root.findAll(
          (node) =>
            typeof node.props.onPress === "function" && node.props.label === "Response pending",
        );
        expect(renderer!.root.findAllByType("input")).toHaveLength(0);
        if (operation === "approve") expect(pendingActions.length).toBeGreaterThan(0);
        expect(pendingActions.every((node) => node.props.disabled)).toBe(true);
        await press("Run actions");
        expect(
          renderer!.root.findAll(
            (node) => String(node.type) === "action" && node.props.label === "Pause workflow",
          ),
        ).toHaveLength(0);
        expect(
          renderer!.root
            .findAll((node) => String(node.type) === "action")
            .find((node) => node.props.label === "Cancel run")!.props.disabled,
        ).toBe(false);
        await act(async () => {
          firstSubmit();
        });
        expect(fixture.respond).toHaveBeenCalledTimes(1);
        fixture.job.mockReturnValue({
          ...job,
          status: "running",
          responsePending: false,
          progress: { ...job.progress!, revision: 6, status: "running", checkpoint: null },
        });
        const readsBeforeFocus = deliveries.length;
        fixture.focused = false;
        await act(() =>
          renderer!.update(
            <AppAtomRegistryProvider>
              <WorkflowJobsScreen route={{ params: { repositoryId: "A", jobId: job.jobId } }} />
            </AppAtomRegistryProvider>,
          ),
        );
        fixture.focused = true;
        await act(() =>
          renderer!.update(
            <AppAtomRegistryProvider>
              <WorkflowJobsScreen route={{ params: { repositoryId: "A", jobId: job.jobId } }} />
            </AppAtomRegistryProvider>,
          ),
        );
        await act(async () => {
          await Promise.all(deliveries.slice(readsBeforeFocus));
        });
        expect(content()).not.toContain("Response pending; waiting for the environment.");
        expect(
          renderer!.root
            .findAll((node) => String(node.type) === "action")
            .find((node) => node.props.label === "Pause after current step")!.props.disabled,
        ).toBe(false);
      },
    );
  }
  screenTest(
    "keeps frozen issue details collapsed and expands them without another relay read",
    async () => {
      fixture.job.mockReturnValue({
        ...detail,
        origin: {
          kind: "automation",
          organizationId: "organization",
          repositoryId: "A",
          workflowId: "workflow",
          source: {
            provider: "linear",
            applicationId: "app",
            workspaceId: "workspace",
            connectionId: "source",
            grantId: "grant",
          },
          occurrenceId: "event",
        },
        issueSnapshot: {
          workspaceId: "workspace",
          issueId: "issue",
          identifier: "ENG-123",
          title: "Fix navigation",
          url: "https://linear.app/test/issue/ENG-123",
          description: "Frozen requirements with ![no downloads](https://images.test/private.png)",
          team: { id: "team", name: "Engineering" },
          status: { id: "ready", name: "Ready" },
          labels: [],
          issueUpdatedAt: "2026-10-19",
          retrievedAt: "2026-10-19",
          authorizationEpoch: 1,
          credentialVersion: 1,
        },
      });
      await mount({ repositoryId: "A", jobId: detail.jobId });
      expect(content()).toContain("ENG-123");
      expect(content()).not.toContain("Frozen requirements");
      const readsBefore = deliveries.length;
      await press("Run context");
      expect(content()).not.toContain("Frozen requirements");
      await press("Issue details");
      expect(content()).toContain("Frozen requirements");
      expect(content()).toContain("Ready");
      expect(deliveries.length).toBe(readsBefore);
      await press("Issue details");
      expect(content()).not.toContain("Frozen requirements");
    },
  );
  for (const status of ["queued", "done"] as const) {
    screenTest(`shows truthful ${status} issue context when no snapshot exists`, async () => {
      fixture.job.mockReturnValue({
        ...detail,
        status,
        instruction: "Stored legacy instructions",
        origin: {
          kind: "automation",
          organizationId: "organization",
          repositoryId: "A",
          workflowId: "workflow",
          source: {
            provider: "linear",
            applicationId: "app",
            workspaceId: "workspace",
            connectionId: "source",
            grantId: "grant",
          },
          occurrenceId: "event",
        },
        event: {
          issueId: "issue",
          teamId: "team",
          stateId: "ready",
          labelIds: [],
          identifier: "ENG-123",
          title: "Fix navigation",
          url: "https://linear.app/test/issue/ENG-123",
          occurredAt: "2026-10-19",
          issueUpdatedAt: "2026-10-19",
        },
      });
      await mount({ repositoryId: "A", jobId: detail.jobId });
      expect(content()).toContain("ENG-123");
      await press("Run context");
      if (status === "queued") {
        expect(content()).toContain("Issue details will be read before this job starts.");
      } else {
        expect(content()).not.toContain("will be read");
        expect(content()).not.toContain("Stored legacy instructions");
        const before = deliveries.length;
        await press("Issue details");
        expect(content()).toContain("No issue snapshot was saved");
        expect(content()).toContain("Stored legacy instructions");
        expect(deliveries.length).toBe(before);
      }
    });
  }
  screenTest(
    "loads further active pages, refreshes from the start, and switches to history",
    async () => {
      vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
      fixture.page
        .mockResolvedValueOnce({ jobs: [summary("Old waiting run")], nextCursor: "next" })
        .mockResolvedValueOnce({ jobs: [summary("Further active run")], nextCursor: null })
        .mockResolvedValueOnce({ jobs: [summary("Current active run")], nextCursor: null })
        .mockResolvedValueOnce({ jobs: [summary("Completed run")], nextCursor: "older" })
        .mockResolvedValueOnce({ jobs: [summary("Older completed run")], nextCursor: null })
        .mockResolvedValueOnce({ jobs: [summary("Newly completed run")], nextCursor: null });
      await mount({ repositoryId: "A" });
      await press("Load more runs");
      expect(fixture.page).toHaveBeenLastCalledWith("A", { view: "active", cursor: "next" });
      expect(content()).toContain("Old waiting run");
      expect(content()).toContain("Further active run");
      await press("Refresh jobs");
      expect(content()).toContain("Current active run");
      expect(content()).not.toContain("Old waiting run");
      expect(content()).not.toContain("Further active run");
      await press("History");
      expect(fixture.page).toHaveBeenLastCalledWith("A", { view: "history" });
      expect(content()).toContain("Completed run");
      expect(content()).not.toContain("Current active run");
      await press("Load more runs");
      const calls = fixture.page.mock.calls.length;
      await act(() => {
        vi.advanceTimersByTime(15000);
        fixture.appStateListeners.forEach((listener) => listener("active"));
      });
      expect(fixture.page).toHaveBeenCalledTimes(calls);
      expect(content()).toContain("Older completed run");
      await press("Refresh jobs");
      expect(content()).toContain("Newly completed run");
    },
  );
  screenTest("shows frozen workflow names for manual and automatic runs", async () => {
    fixture.list.mockResolvedValue([
      {
        ...summary("Manual task"),
        originSummary: { kind: "manual", workflowName: "Manual review flow" },
      },
      {
        ...summary("Automatic task"),
        originSummary: { kind: "automation", workflowName: "Linear review flow" },
      },
      summary("Legacy task"),
    ]);
    await mount({ repositoryId: "A" });
    expect(content()).toContain("Manual review flow");
    expect(content()).toContain("Linear review flow");
    expect(content()).toContain("Started by workflow");
    expect(content()).toContain("Workflow run");
  });

  screenTest(
    "refreshes foreground list pages and pauses reads in the background and during result inspection",
    async () => {
      vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
      fixture.page
        .mockResolvedValueOnce({ jobs: [summary("Old run")], nextCursor: "next" })
        .mockResolvedValueOnce({ jobs: [summary("Further run")], nextCursor: null })
        .mockResolvedValueOnce({
          jobs: [{ ...summary("New review"), status: "awaiting_review" }],
          nextCursor: "new-next",
        })
        .mockResolvedValueOnce({ jobs: [summary("Further run")], nextCursor: null })
        .mockResolvedValue({ jobs: [summary("Current run")], nextCursor: null });
      await mount({ repositoryId: "A" });
      await press("Load more runs");
      const before = deliveries.length;
      await act(() => {
        vi.advanceTimersByTime(5000);
      });
      await act(async () => {
        await deliveries[before];
      });
      await act(async () => {
        await deliveries[before + 1];
      });
      expect(content()).toContain("New review");
      expect(content()).toContain("Needs review");
      expect(content()).toContain("Further run");
      expect(content()).not.toContain("Old run");
      fixture.appState = "background";
      await act(() => {
        vi.advanceTimersByTime(10000);
      });
      expect(fixture.page).toHaveBeenCalledTimes(4);
      fixture.appState = "active";
      const returning = deliveries.length;
      await act(() => fixture.appStateListeners.forEach((listener) => listener("active")));
      await act(async () => {
        await deliveries[returning];
      });
      expect(content()).toContain("Current run");
      await press("Current run");
      const calls = fixture.page.mock.calls.length;
      await act(() => {
        vi.advanceTimersByTime(10000);
      });
      expect(fixture.page).toHaveBeenCalledTimes(calls);
    },
  );

  screenTest("keeps the accepted checkpoint pending after Back to jobs", async () => {
    fixture.job.mockReturnValue({
      ...vmReview,
      responsePending: true,
      pendingResponseOperation: "approve",
    });
    fixture.list.mockResolvedValue([
      { ...summary(vmReview.jobId), status: "awaiting_review", checkpointResponsePending: true },
    ]);
    await mount({ repositoryId: "A", jobId: vmReview.jobId });
    expect(content()).toContain(vmReview.instruction);
    await press("Back to jobs");
    expect(content()).toContain(vmReview.jobId);
    expect(content()).toContain("Waiting for confirmation");
    expect(content()).not.toContain("Needs review");
    expect(fixture.list).toHaveBeenCalledWith("A");
  });
  screenTest(
    "reopens the same sidebar run after switching runs and going back to jobs",
    async () => {
      fixture.job.mockImplementation((jobId) => ({ ...detail, ...summary(jobId) }));
      fixture.list.mockResolvedValue([summary("Listed run")]);
      await mount({ repositoryId: "A", jobId: "First run" });
      expect(content()).toContain("First run");
      const openSecondRun = async () => {
        const before = deliveries.length;
        await act(async () =>
          fixture.navigate("SettingsSheet", workflowJobsDestination("A", "Second run")),
        );
        await finishReadsSince(before);
      };
      await openSecondRun();
      expect(content()).toContain("Second run");
      await press("Back to jobs");
      expect(content()).toContain("Listed run");
      expect(content()).not.toContain("Back to jobs");
      await openSecondRun();
      expect(content()).toContain("Back to jobs");
      expect(content()).toContain("Second run");
    },
  );
  screenTest(
    "shows loading rather than an empty list while a selected repository is unread",
    async () => {
      const reply = deferred<ReadonlyArray<RepositoryWorkflowJobSummary>>();
      fixture.list.mockReturnValue(reply.promise);
      await mount({ repositoryId: "A" }, false);
      expect(content()).toContain("Loading runs");
      expect(content()).not.toContain("No runs in this view");
      await act(async () => {
        reply.resolve([]);
        await reply.promise;
        await deliveries[3];
      });
      expect(content()).toContain("No runs in this view");
    },
  );
  screenTest(
    "retains the direct job and response buffer when the recent-list read fails",
    async () => {
      const scope = {
        accountId: "account",
        organizationId: "organization",
        repositoryId: RelayRepositoryId.make("A"),
      };
      const key = workflowSessionKey(scope, detail.jobId);
      updateWorkflowDrafts(appAtomRegistry, scope.accountId, (state) => ({
        ...state,
        responses: { ...state.responses, [key]: { checkpoint: "Retained feedback" } },
      }));
      fixture.list.mockRejectedValue(new Error("Recent list offline"));
      await mount({ repositoryId: "A", jobId: detail.jobId });
      expect(content()).toContain("Older direct job");
      expect(content()).toContain("Retained feedback");
      await press("Back to jobs");
      expect(content()).toContain("Recent list offline");
      expect(content()).not.toContain("No runs in this view");
      fixture.list.mockResolvedValue([summary("Recovered recent run")]);
      await press("Refresh jobs");
      expect(content()).toContain("Recovered recent run");
      expect(appAtomRegistry.get(workflowDraftAtom).responses[key]?.checkpoint).toBe(
        "Retained feedback",
      );
    },
  );
  screenTest("ignores a previous repository's delayed list", async () => {
    const first = deferred<ReadonlyArray<RepositoryWorkflowJobSummary>>();
    const second = deferred<ReadonlyArray<RepositoryWorkflowJobSummary>>();
    fixture.list.mockImplementation((id) => (id === "A" ? first.promise : second.promise));
    await mount(undefined);
    await press("A", false);
    const oldRead = deliveries.at(-1);
    await press("Back to repositories");
    await press("B", false);
    const currentRead = deliveries.at(-1);
    await act(async () => {
      second.resolve([summary("Current B run")]);
      await second.promise;
      await currentRead;
    });
    await act(async () => {
      first.resolve([summary("Stale A run")]);
      await first.promise;
      await oldRead;
    });
    expect(content()).toContain("Current B run");
    expect(content()).not.toContain("Stale A run");
  });
  screenTest(
    "ignores a pre-focus refresh and applies only the returning screen's read",
    async () => {
      const first = deferred<ReadonlyArray<RepositoryWorkflowJobSummary>>();
      const second = deferred<ReadonlyArray<RepositoryWorkflowJobSummary>>();
      fixture.list.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
      const view = () => (
        <AppAtomRegistryProvider>
          <WorkflowJobsScreen route={{ params: { repositoryId: "A" } }} />
        </AppAtomRegistryProvider>
      );
      await mount({ repositoryId: "A" }, false);
      const oldRead = deliveries.at(-1);
      fixture.focused = false;
      await act(() => renderer!.update(view()));
      fixture.focused = true;
      await act(async () => renderer!.update(view()));
      const currentRead = deliveries.at(-1);
      await act(async () => {
        first.resolve([summary("Pre-focus run")]);
        await first.promise;
        await oldRead;
      });
      expect(content()).not.toContain("Pre-focus run");
      await act(async () => {
        second.resolve([summary("Current refreshed run")]);
        await second.promise;
        await currentRead;
      });
      expect(content()).toContain("Current refreshed run");
    },
  );
  screenTest("does not apply a previous account's list after account switch", async () => {
    const first = deferred<ReadonlyArray<RepositoryWorkflowJobSummary>>();
    fixture.list.mockReturnValueOnce(first.promise);
    await mount({ repositoryId: "A" }, false);
    const oldRead = deliveries.at(-1);
    const before = deliveries.length;
    fixture.accountId = "other-account";
    setWorkflowSessionAccount(appAtomRegistry, fixture.accountId);
    fixture.list.mockResolvedValueOnce([summary("Other account run")]);
    await act(async () =>
      renderer!.update(
        <AppAtomRegistryProvider>
          <WorkflowJobsScreen route={{ params: { repositoryId: "A" } }} />
        </AppAtomRegistryProvider>,
      ),
    );
    await act(async () => {
      await Promise.all(deliveries.slice(before, before + 3));
    });
    await act(async () => {
      await deliveries.at(-1);
    });
    await act(async () => {
      first.resolve([summary("Old account run")]);
      await first.promise;
      await oldRead;
    });
    expect(content()).toContain("Other account run");
    expect(content()).not.toContain("Old account run");
  });
});

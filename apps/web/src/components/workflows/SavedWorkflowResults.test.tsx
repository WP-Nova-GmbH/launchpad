import {
  act,
  createContext,
  createElement,
  createRef,
  useContext,
  useImperativeHandle,
  type PropsWithChildren,
  type Ref,
} from "react";
import { create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import {
  RelayRepositoryId,
  RelayTenancyConflictError,
  RelayTenancyNotFoundError,
  type RelayThreadHistoryPage,
} from "@t3tools/contracts/relay";
import { OrchestrationEvent, ThreadId } from "@t3tools/contracts";
import type { RepositoryWorkflowJob, WorkflowSavedResult } from "@t3tools/contracts/workflows";
import {
  setWorkflowSessionAccount,
  activateWorkflowJobView,
  beginWorkflowJobRequest,
  settleWorkflowJobRequest,
  workflowDraftAtom,
  workflowJobReadAtom,
  workflowReviewApprovalState,
  workflowSessionKey,
} from "@t3tools/client-runtime/relay/workflow-session";
import { appAtomRegistry, AppAtomRegistryProvider } from "../../rpc/atomRegistry";
import { Atom } from "effect/unstable/reactivity";
import { ManagedRelay, type ManagedRelaySnapshotState } from "@t3tools/client-runtime/relay";
import type { RelayThreadDeletion, ThreadVmCapabilities } from "@t3tools/contracts/relay";
import type { DiffFileTreeEntry } from "../diffs/DiffFileTree";
const fixture = vi.hoisted(() => ({
  call: vi.fn(),
  list: vi.fn(),
  read: vi.fn(),
  history: vi.fn(),
  download: vi.fn(),
  deletion: vi.fn(),
  refresh: vi.fn(),
  target: vi.fn(),
  renderChange: vi.fn(),
  scrollTo: vi.fn(),
  diffViewerReady: true,
}));
const capability = (permanentDelete = true): ThreadVmCapabilities => ({
  configured: true,
  autoPause: true,
  autoBackup: true,
  autoDelete: true,
  replacement: true,
  restore: true,
  reset: true,
  permanentDelete,
  privatePreview: true,
});
const capabilitiesAtom = Atom.make<ManagedRelaySnapshotState<ThreadVmCapabilities | null>>({
  data: capability(),
  error: null,
  errorTraceId: null,
  isPending: false,
});
vi.mock("../../state/threads", () => ({
  threadVmControls: {
    get capabilitiesAtom() {
      return capabilitiesAtom;
    },
  },
}));
vi.mock("./workflowState", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./workflowState")>()),
  useWorkflowClient: () => fixture.call,
}));
vi.mock("../diffs/StyledDiffCodeView", () => {
  const instance = {};
  const viewer = { getInstance: () => instance, scrollTo: fixture.scrollTo };
  return {
    StyledDiffCodeView: ({
      viewerRef,
      containerRef,
      onScroll,
      ...props
    }: Record<string, unknown> & {
      viewerRef?: Ref<typeof viewer>;
      containerRef?: Ref<HTMLDivElement>;
      onScroll?: (position: number, instance: object) => void;
    }) => {
      const ready = fixture.diffViewerReady;
      useImperativeHandle(ready ? viewerRef : null, () => viewer, [ready]);
      return ready
        ? createElement("pre", {
            ...props,
            ref: containerRef,
            onScroll: (position: number) => onScroll?.(position, instance),
          })
        : createElement("p", null, "Loading saved diff…");
    },
  };
});
vi.mock("../diffs/DiffFileTree", () => ({
  DiffFileTree: ({
    ariaLabel,
    entries,
    onActivateFile,
    selectedPath,
  }: {
    ariaLabel: string;
    entries: ReadonlyArray<DiffFileTreeEntry>;
    onActivateFile: (path: string, details: { keyboard: boolean }) => void;
    selectedPath?: string | null;
  }) =>
    createElement(
      "div",
      { role: "tree", "aria-label": ariaLabel },
      entries.map(({ path }) =>
        createElement(
          "button",
          {
            key: path,
            role: "treeitem",
            "aria-label": `Jump to ${path}`,
            "aria-selected": selectedPath === path,
            onClick: () => onActivateFile(path, { keyboard: true }),
          },
          path,
        ),
      ),
    ),
}));
vi.mock("../../hooks/useSettings", () => ({
  useClientSettings: () => ({ diffLayout: "split" }),
  useUpdateClientSettings: () => vi.fn(),
}));
vi.mock("../ui/toggle-group", () => ({
  ToggleGroup: ({ children }: PropsWithChildren) => children,
  Toggle: ({ children }: PropsWithChildren) => children,
}));
vi.mock("../ui/button", () => ({
  Button: (props: PropsWithChildren<Record<string, unknown>>) => createElement("button", props),
}));
vi.mock("../ui/combobox", () => {
  type PickerState = {
    value: WorkflowSavedResult | null;
    items: ReadonlyArray<WorkflowSavedResult>;
    onValueChange: (value: WorkflowSavedResult) => void;
    inputValue: string;
    onInputValueChange: (
      value: string,
      details: { reason: "input-change" | "input-clear" },
    ) => void;
  };
  const PickerContext = createContext<PickerState | null>(null);
  const part = ({ children }: PropsWithChildren) => createElement("div", null, children);
  return {
    Combobox: ({ children, ...state }: PropsWithChildren<PickerState>) =>
      createElement(
        PickerContext.Provider,
        { value: state },
        createElement(
          "div",
          { "data-result-picker": true, "data-selection": state.value?.resultId },
          children,
        ),
      ),
    ComboboxTrigger: ({
      children,
      render: _render,
      ...props
    }: PropsWithChildren<Record<string, unknown>>) => createElement("button", props, children),
    ComboboxPopup: ({ children, ref }: PropsWithChildren<{ ref?: Ref<HTMLDivElement> }>) =>
      createElement("div", { ref, "data-result-picker-popup": true }, children),
    ComboboxList: part,
    ComboboxItem: ({ children, value }: PropsWithChildren<{ value: WorkflowSavedResult }>) => {
      const picker = useContext(PickerContext)!;
      return createElement(
        "button",
        {
          role: "option",
          "aria-selected": picker.value?.resultId === value.resultId,
          "data-result-id": value.resultId,
          onClick: () => {
            picker.onValueChange(value);
            if (picker.inputValue) picker.onInputValueChange("", { reason: "input-clear" });
          },
        },
        children,
      );
    },
    ComboboxSearchInput: (props: Record<string, unknown>) => {
      const picker = useContext(PickerContext)!;
      return createElement("input", {
        value: picker.inputValue,
        onChange: (event: { target: { value: string } }) =>
          picker.onInputValueChange(event.target.value, { reason: "input-change" }),
        ...props,
      });
    },
    ComboboxStatus: ({ children }: PropsWithChildren) =>
      createElement("div", { role: "status" }, children),
    ComboboxEmpty: ({ children }: PropsWithChildren) =>
      useContext(PickerContext)!.items.length === 0
        ? createElement("div", { role: "status" }, children)
        : null,
  };
});
vi.mock("../ui/alert-dialog", () => {
  const part = ({ children }: PropsWithChildren) => createElement("div", null, children);
  return {
    AlertDialog: ({ open, children }: PropsWithChildren<{ open: boolean }>) =>
      open ? createElement("section", { role: "alertdialog" }, children) : null,
    AlertDialogPopup: part,
    AlertDialogHeader: part,
    AlertDialogTitle: part,
    AlertDialogDescription: part,
    AlertDialogFooter: part,
  };
});
import { SavedWorkflowResults } from "./SavedWorkflowResults";
import { WorkflowRequestNotSentError } from "./workflowOperations";
const scope = {
  accountId: "account",
  organizationId: "org",
  repositoryId: RelayRepositoryId.make("repo"),
};
const patch = "diff --git a/a b/a\n--- a/a\n+++ b/a\n@@ -1 +1 @@\n-old\n+new\n";
const savedFilePatch = (path: string) =>
  `diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n@@ -1 +1 @@\n-old\n+new\n`;
const docsPatch = savedFilePatch("docs/release.ts");
const sourcePatch = savedFilePatch("src/release.ts");
const releasePatch = docsPatch + sourcePatch;
const result: WorkflowSavedResult = {
  resultId: "11111111-1111-4111-8111-111111111111",
  stepId: "Agent 1",
  turnId: "turn",
  turnCount: 1,
  outcome: "completed",
  createdAt: "2026-11-10T11:00:00Z",
  checkpointRef: "ref",
  baselineCommitId: "base",
  commitId: "commit",
  treeId: "tree",
  patch: {
    artifactId: "22222222-2222-4222-8222-222222222222",
    sha256: "a".repeat(64),
    sizeBytes: new TextEncoder().encode(patch).length,
  },
};
const job: RepositoryWorkflowJob = {
  jobId: "job",
  repositoryId: "repo",
  workflowId: "workflow",
  runtime: { kind: "vm", threadId: ThreadId.make("thread") },
  instruction: "test",
  status: "awaiting_review",
  detail: null,
  workflow: null,
  createdAt: "now",
  updatedAt: "now",
  progress: {
    revision: 1,
    status: "awaiting_review",
    threadId: ThreadId.make("thread"),
    hasThread: true,
    detail: null,
    checkpoint: {
      checkpointId: "checkpoint",
      turnId: "turn",
      checkpointTurnCount: 1,
      checkpointRef: "ref",
    },
    executionReleased: true,
  },
};
const decodeHistoryEvent = Schema.decodeUnknownSync(OrchestrationEvent);
function historyEntry(cursor: number, type: OrchestrationEvent["type"], payload: object) {
  const threadId = job.progress!.threadId;
  return {
    cursor,
    environmentId: "environment",
    event: decodeHistoryEvent({
      type,
      payload: { threadId, updatedAt: result.createdAt, ...payload },
      sequence: cursor,
      eventId: `event-${cursor}`,
      aggregateKind: "thread",
      aggregateId: threadId,
      occurredAt: result.createdAt,
      commandId: null,
      causationEventId: null,
      correlationId: null,
      metadata: {},
    }),
  };
}
const savedConversationStart = () =>
  historyEntry(1, "thread.created", {
    projectId: "project",
    title: "Release notes",
    modelSelection: { instanceId: "codex", model: "gpt-5.4" },
    branch: null,
    worktreePath: null,
    createdAt: result.createdAt,
  });
const savedMessage = (cursor: number, text: string, attachments?: ReadonlyArray<unknown>) =>
  historyEntry(cursor, "thread.message-sent", {
    messageId: `message-${cursor}`,
    role: "assistant",
    text,
    ...(attachments ? { attachments } : {}),
    turnId: result.turnId,
    streaming: false,
    createdAt: result.createdAt,
  });
let renderer: ReactTestRenderer;
const view = (
  currentJob = job,
  canConfigure = true,
  options: Pick<
    Parameters<typeof SavedWorkflowResults>[0],
    | "showCancellationDetail"
    | "showSupersededReviewApproval"
    | "reviewActions"
    | "liveConversation"
    | "onResultsAvailableChange"
    | "onCurrentInputTargetChange"
    | "onLiveConversationVisibilityChange"
    | "revealPartialResultRef"
  > = {},
) =>
  createElement(
    AppAtomRegistryProvider,
    null,
    createElement(SavedWorkflowResults, {
      scope,
      job: currentJob,
      refresh: fixture.refresh,
      canConfigure,
      onReviewTargetChange: fixture.target,
      onReviewRenderChange: fixture.renderChange,
      ...options,
    }),
  );
async function mount(
  currentJob = job,
  canConfigure = true,
  options?: Parameters<typeof create>[1],
) {
  await act(async () => {
    renderer = create(view(currentJob, canConfigure), options);
  });
}
async function openSavedChanges(...args: Parameters<typeof mount>) {
  await mount(...args);
  await press("Changes");
}
const findButton = (label: string, root = renderer.root) =>
  root
    .findAllByType("button")
    .find((button) => button.props["aria-label"] === label || button.children.includes(label));
const findPicker = () => renderer.root.findAllByProps({ "data-result-picker": true })[0];
const pickerOptions = () => findPicker()?.findAllByProps({ role: "option" }) ?? [];
const pickerSearch = () => findPicker()!.findByType("input");
async function selectSavedResult(resultId: string) {
  const option = pickerOptions().find((entry) => entry.props["data-result-id"] === resultId);
  expect(option).toBeDefined();
  await act(() => option!.props.onClick());
}
async function searchSavedResults(value: string) {
  await act(() => pickerSearch().props.onChange({ target: { value } }));
}
const deleteDialog = () => renderer.root.findAllByProps({ role: "alertdialog" })[0];
async function press(label: string, root = renderer.root) {
  const button = findButton(label, root);
  expect(button).toBeDefined();
  await act(async () => {
    await button!.props.onClick();
  });
}
function deferred<A>() {
  let resolve!: (value: A) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<A>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}
beforeEach(() => {
  vi.stubGlobal("document", {
    visibilityState: "visible",
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  });
  setWorkflowSessionAccount(appAtomRegistry, null);
  setWorkflowSessionAccount(appAtomRegistry, scope.accountId);
  activateWorkflowJobView(appAtomRegistry, scope, job.jobId);
  settleWorkflowJobRequest(
    appAtomRegistry,
    beginWorkflowJobRequest(appAtomRegistry, scope, job.jobId)!,
    job,
  );
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.clearAllMocks();
  fixture.diffViewerReady = true;
  appAtomRegistry.set(capabilitiesAtom, {
    data: capability(),
    error: null,
    errorTraceId: null,
    isPending: false,
  });
  fixture.list.mockReset().mockResolvedValue({
    results: [result],
    nextCursor: null,
    threadId: "thread",
    generation: 1,
    relayUrl: "https://relay.invalid",
  });
  fixture.read.mockReset().mockResolvedValue({ result, patch });
  fixture.history.mockReset().mockResolvedValue({ entries: [] });
  fixture.download.mockReset().mockResolvedValue(new Uint8Array([42]));
  fixture.deletion.mockImplementation(async ({ threadId, payload }) => ({
    threadId,
    operationId: payload.operationId,
    generation: payload.expectedGeneration,
    phase: "stopping",
    errorCode: null,
  }));
  fixture.refresh.mockResolvedValue(undefined);
});
afterEach(async () => {
  await act(() => renderer?.unmount());
  vi.unstubAllGlobals();
});
const withClient = async (test: (client: { relayUrl: string }) => Promise<void>) => {
  // Model the HTTP transport boundary with promises; the component owns no Effect runtime.
  let response: unknown;
  const transport = (method: typeof fixture.list) => (input: unknown) => {
    response = method(input);
    return Effect.void;
  };
  const client = {
    relayUrl: "https://relay.invalid",
    listSavedWorkflowResults: (input: unknown) => {
      const relayUrl = client.relayUrl;
      response = Promise.resolve(fixture.list(input)).then((data) => ({ ...data, relayUrl }));
      return Effect.void;
    },
    readSavedWorkflowResult: transport(fixture.read),
    getSavedWorkflowHistory: transport(fixture.history),
    downloadSavedWorkflowAttachment: transport(fixture.download),
    permanentlyDeleteThread: transport(fixture.deletion),
  };
  fixture.call.mockImplementation(
    (operation: (transportClient: typeof client, token: string) => unknown) => {
      operation(client, "test");
      return Promise.resolve(response);
    },
  );
  await test(client);
};
it("requires the current saved diff to render before recording a Review visit", () =>
  withClient(async () => {
    await mount();
    expect(fixture.refresh).not.toHaveBeenCalled();
    expect(findButton("Conversation")?.props["aria-selected"]).toBe(true);
    expect(fixture.history).toHaveBeenCalledTimes(1);
    expect(fixture.read).not.toHaveBeenCalled();
    await press("Changes");
    const diff = renderer.root.findByType("pre");
    await act(() => diff.props.options.onPostRender());
    expect(fixture.refresh).toHaveBeenCalledOnce();
    await act(() => diff.props.options.onPostRender());
    expect(fixture.refresh).toHaveBeenCalledOnce();
  }));

it("keeps a conversation reader on the current review until they choose to inspect its changes", () =>
  withClient(async () => {
    const model = {
      ...job,
      viewerControls: { canApprove: true, canRespond: false, canCancel: false },
    };
    await act(async () => {
      renderer = create(
        view(model, true, {
          reviewActions: (viewChanges) => viewChanges ?? <button>Approve result</button>,
        }),
      );
    });
    expect(findButton("Conversation")?.props["aria-selected"]).toBe(true);
    expect(fixture.read).not.toHaveBeenCalled();
    expect(findButton("Approve result")).toBeUndefined();
    await press("View changes");
    expect(findButton("Changes")?.props["aria-selected"]).toBe(true);
    expect(fixture.refresh).not.toHaveBeenCalled();
    await act(() => renderer.root.findByType("pre").props.options.onPostRender());
    await press("Conversation");
    expect(findButton("View changes")).toBeUndefined();
    expect(findButton("Approve result")).toBeDefined();
    expect(fixture.refresh).toHaveBeenCalledOnce();
  }));

it("opens a transcript’s saved change link on demand and then shows the known file name", () =>
  withClient(async () => {
    loadSavedDiff(docsPatch);
    await mount();
    expect(fixture.read).not.toHaveBeenCalled();
    await press("Open saved changes");
    expect(findButton("Changes")?.props["aria-selected"]).toBe(true);
    expect(fixture.read).toHaveBeenCalledOnce();
    await press("Conversation");
    expect(JSON.stringify(findButton("Open saved changes")?.findByType("span").children)).toContain(
      "docs/release.ts",
    );
    expect(fixture.read).toHaveBeenCalledOnce();
  }));

const runningJob: RepositoryWorkflowJob = {
  ...job,
  status: "running",
  progress: { ...job.progress!, status: "running", checkpoint: null },
};
const inputJob: RepositoryWorkflowJob = {
  ...runningJob,
  status: "awaiting_input",
  progress: {
    ...runningJob.progress!,
    status: "awaiting_input",
    checkpoint: {
      kind: "input",
      checkpointId: "next-input",
      stepId: "input",
      generation: 1,
      role: "member",
      question: "Ship the changes?",
    },
  },
};
const livePreview = { liveConversation: <p>Checking the lockfile now.</p> };
const liveCount = () =>
  renderer.root.findAllByType("p").filter((p) => p.children.includes("Checking the lockfile now."))
    .length;

it.each([
  { transition: "next Agent", stepId: "agent-2", generation: 1, agentRetryAttempt: 0 },
  { transition: "rework", stepId: "agent-1", generation: 2, agentRetryAttempt: 0 },
  { transition: "retried Agent", stepId: "agent-1", generation: 1, agentRetryAttempt: 1 },
])(
  "picks up the saved conversation on a direct running-to-running transition to the $transition",
  ({ stepId, generation, agentRetryAttempt }) =>
    withClient(async () => {
      const first = {
        ...runningJob,
        progress: {
          ...runningJob.progress!,
          stepId: "agent-1",
          generation: 1,
          agentRetryAttempt: 0,
        },
      };
      const page = { threadId: "thread", generation: 1, nextCursor: null, results: [] };
      fixture.list.mockResolvedValue(page);
      fixture.history.mockResolvedValue({
        entries: [savedConversationStart(), savedMessage(2, "Finished the first Agent step.")],
      });
      await act(() => {
        renderer = create(view(first, true, livePreview));
      });
      expect(findButton("Changes")?.props.disabled).toBe(true);
      const second = {
        ...first,
        progress: { ...first.progress, stepId, generation, agentRetryAttempt },
      };
      fixture.list.mockResolvedValue({ ...page, results: [result] });
      await act(() => renderer.update(view(second, true, livePreview)));
      expect(JSON.stringify(renderer.toJSON())).toContain("Finished the first Agent step.");
      expect(findButton("Changes")?.props.disabled).toBeFalsy();
      expect(liveCount()).toBe(1);
      const reads = fixture.list.mock.calls.length;
      await act(() =>
        renderer.update(
          view(
            {
              ...second,
              progress: { ...second.progress, revision: second.progress.revision + 1 },
            },
            true,
            livePreview,
          ),
        ),
      );
      expect(fixture.list).toHaveBeenCalledTimes(reads);
    }),
);

it("allows the first Input before an Agent creates the VM thread", () =>
  withClient(async () => {
    const onCurrentInputTargetChange = vi.fn();
    const first: RepositoryWorkflowJob = {
      ...job,
      status: "awaiting_input",
      progress: {
        ...job.progress!,
        status: "awaiting_input",
        hasThread: false,
        checkpoint: {
          kind: "input",
          checkpointId: "first",
          generation: 1,
          stepId: "input",
          question: "Which branch?",
          role: "member",
        },
      },
    };
    await act(() => {
      renderer = create(view(first, true, { onCurrentInputTargetChange }));
    });
    expect(fixture.list).not.toHaveBeenCalled();
    expect(onCurrentInputTargetChange).toHaveBeenLastCalledWith("first");
  }));

it("shows live conversation while saved history loads, retries independently, and clears it on lost access", () =>
  withClient(async () => {
    const pending = deferred<never>();
    fixture.list.mockReturnValueOnce(pending.promise);
    await act(async () => {
      renderer = create(view(runningJob, true, livePreview));
    });
    expect(liveCount()).toBe(1);
    expect(findButton("Conversation")?.props["aria-selected"]).toBe(true);
    expect(findButton("Changes")?.props.disabled).toBe(true);
    expect(fixture.read).not.toHaveBeenCalled();
    expect(JSON.stringify(renderer.toJSON())).not.toContain("No Agent result has been saved yet.");

    await act(() => pending.reject(new Error("Saved history temporarily unavailable.")));
    expect(liveCount()).toBe(1);
    expect(findButton("Retry loading results")).toBeDefined();

    fixture.list.mockRejectedValueOnce(savedThreadNotFound("listSavedWorkflowResults"));
    await press("Retry loading results");
    expect(liveCount()).toBe(0);

    fixture.list.mockResolvedValueOnce({
      results: [],
      nextCursor: null,
      threadId: "thread",
      generation: 1,
    });
    await press("Retry loading results");
    expect(liveCount()).toBe(1);
    await act(() =>
      renderer.update(
        view(
          {
            ...runningJob,
            progress: { ...runningJob.progress!, threadDeletionRequested: true },
          },
          true,
          livePreview,
        ),
      ),
    );
    expect(liveCount()).toBe(0);
  }));

it("appends the live Agent after the latest saved messages and isolates Changes and earlier versions", () =>
  withClient(async () => {
    const onLiveConversationVisibilityChange = vi.fn();
    const earlier = {
      ...result,
      resultId: "33333333-3333-4333-8333-333333333333",
      turnId: "earlier",
    };
    fixture.list.mockResolvedValue({
      results: [result, earlier],
      nextCursor: null,
      threadId: "thread",
      generation: 1,
    });
    fixture.history.mockImplementation(async ({ resultId }) => ({
      entries: [
        savedConversationStart(),
        savedMessage(2, resultId === result.resultId ? "Updated install." : "Earlier change."),
      ],
    }));
    await act(async () => {
      renderer = create(
        view(runningJob, true, { ...livePreview, onLiveConversationVisibilityChange }),
      );
    });
    expect(liveCount()).toBe(1);
    expect(onLiveConversationVisibilityChange).toHaveBeenLastCalledWith(true);
    const content = JSON.stringify(renderer.toJSON());
    expect(content).toContain("Updated install.");
    expect(content.indexOf("Updated install.")).toBeLessThan(
      content.indexOf("Checking the lockfile now."),
    );
    await press("Changes");
    expect(liveCount()).toBe(0);
    expect(onLiveConversationVisibilityChange).toHaveBeenLastCalledWith(false);
    await press("Conversation");
    await selectSavedResult(earlier.resultId);
    expect(JSON.stringify(renderer.toJSON())).toContain("Earlier change.");
    expect(liveCount()).toBe(0);
    expect(onLiveConversationVisibilityChange).toHaveBeenLastCalledWith(false);
    await press("Return to live conversation");
    expect(liveCount()).toBe(1);
    expect(onLiveConversationVisibilityChange).toHaveBeenLastCalledWith(true);
    expect(JSON.stringify(renderer.toJSON())).toContain("Updated install.");
  }));

it.each(["following the Agent", "reading history"] as const)(
  "opens the next Input on the latest result or offers a way back when %s",
  (initialView) =>
    withClient(async () => {
      const older = { ...result, resultId: "33333333-3333-4333-8333-333333333333" };
      const next = { ...result, resultId: "44444444-4444-4444-8444-444444444444" };
      const page = {
        results: [result, older],
        threadId: "thread",
        nextCursor: null,
        generation: 1,
      };
      fixture.list.mockResolvedValue(page);
      fixture.history.mockImplementation(async ({ resultId }) => ({
        entries: [
          savedConversationStart(),
          savedMessage(2, resultId === next.resultId ? "Ready for a decision." : "Previous work."),
        ],
      }));
      const onCurrentInputTargetChange = vi.fn();
      await act(async () => {
        renderer = create(view(runningJob, true, { ...livePreview, onCurrentInputTargetChange }));
      });
      const incoming = deferred<typeof page>();
      fixture.list.mockReturnValueOnce(incoming.promise);
      await act(() => renderer.update(view(inputJob, true, { onCurrentInputTargetChange })));
      expect(onCurrentInputTargetChange).toHaveBeenLastCalledWith(null);
      if (initialView === "reading history") await selectSavedResult(older.resultId);
      await act(() => incoming.reject(new Error("Results temporarily unavailable.")));
      expect(onCurrentInputTargetChange).not.toHaveBeenCalledWith("next-input");
      fixture.list.mockResolvedValueOnce({ ...page, results: [next, result, older] });
      await press("Retry loading results");
      expect(liveCount()).toBe(0);
      if (initialView === "reading history") {
        expect(findPicker()?.props["data-selection"]).toBe(older.resultId);
        expect(onCurrentInputTargetChange).not.toHaveBeenCalledWith("next-input");
        await press("Return to current input");
      }
      expect(findButton("Return to current input")).toBeUndefined();
      expect(findPicker()?.props["data-selection"]).toBe(next.resultId);
      expect(onCurrentInputTargetChange).toHaveBeenLastCalledWith("next-input");
      expect(JSON.stringify(renderer.toJSON())).toContain("Ready for a decision.");
    }),
);

it.each(["the workspace generation changes", "the same Input resumes"] as const)(
  "disables Input through the replacement results read when %s",
  (transition) =>
    withClient(async () => {
      const onCurrentInputTargetChange = vi.fn();
      const options = { onCurrentInputTargetChange };
      const page = { results: [result], nextCursor: 10, threadId: "thread", generation: 1 };
      fixture.list.mockResolvedValue(page);
      await act(() => {
        renderer = create(view(inputJob, true, options));
      });
      expect(onCurrentInputTargetChange).toHaveBeenLastCalledWith("next-input");

      const read = deferred<typeof page>();
      if (transition === "the workspace generation changes") {
        fixture.list
          .mockResolvedValueOnce({ ...page, generation: 2 })
          .mockReturnValueOnce(read.promise);
        await press("Load older results");
      } else {
        const paused = deferred<typeof page>();
        fixture.list.mockReturnValueOnce(paused.promise).mockReturnValueOnce(read.promise);
        await act(() => renderer.update(view({ ...inputJob, status: "paused" }, true, options)));
        await act(() => renderer.update(view(inputJob, true, options)));
        await act(() => paused.resolve(page));
      }
      expect(onCurrentInputTargetChange).toHaveBeenLastCalledWith(null);
      await act(() => read.reject(new Error("Cannot verify the current results.")));
      expect(onCurrentInputTargetChange).toHaveBeenLastCalledWith(null);
      expect(findButton("Retry loading results")).toBeDefined();
      await press("Retry loading results");
      expect(onCurrentInputTargetChange).toHaveBeenLastCalledWith("next-input");
    }),
);

it("requires the raw patch to enter the visible Changes tab before a fresh run read allows approval", () =>
  withClient(async () => {
    const rawPatch = [
      "diff --git a/hook.sh b/hook.sh",
      "new file mode 100755",
      "index 0000000..1a24852",
      "--- /dev/null",
      "+++ b/hook.sh",
      "@@ -0,0 +1 @@",
      "+#!/bin/sh",
      "",
    ].join("\n");
    loadSavedDiff(rawPatch);
    const testDocument = Object.assign(new EventTarget(), { visibilityState: "visible" });
    const setVisibility = (visibility: DocumentVisibilityState) => {
      testDocument.visibilityState = visibility;
      testDocument.dispatchEvent(new Event("visibilitychange"));
    };
    const background = Object.assign(new EventTarget(), {
      parentElement: null,
      ariaHidden: true,
      inert: false,
    });
    const content = {
      ownerDocument: testDocument,
      parentElement: background,
      closest: (selector: string) =>
        (background.ariaHidden && selector.includes('[aria-hidden="true"]')) ||
        (background.inert && selector.includes("[inert]"))
          ? background
          : null,
    };
    vi.stubGlobal(
      "MutationObserver",
      class {
        private readonly subscription = new AbortController();
        constructor(private readonly notify: () => void) {}
        observe(target: unknown, options: MutationObserverInit) {
          if (target !== background || !options.attributes) return;
          for (const attribute of options.attributeFilter ?? ["aria-hidden", "inert"]) {
            background.addEventListener(attribute, this.notify, {
              signal: this.subscription.signal,
            });
          }
        }
        disconnect() {
          this.subscription.abort();
        }
      },
    );
    const observations: Array<(height: number, isIntersecting?: boolean) => void> = [];
    vi.stubGlobal(
      "IntersectionObserver",
      class {
        constructor(private readonly notify: IntersectionObserverCallback) {}
        observe(target: Element) {
          observations.push((height, isIntersecting = height > 0) =>
            this.notify(
              [
                {
                  target,
                  isIntersecting,
                  intersectionRatio: height / 100,
                  intersectionRect: { width: 320, height },
                } as IntersectionObserverEntry,
              ],
              this as unknown as IntersectionObserver,
            ),
          );
        }
        disconnect() {}
      },
    );
    vi.stubGlobal("document", testDocument);
    const key = workflowSessionKey(scope, job.jobId);
    const approval = () =>
      workflowReviewApprovalState(
        appAtomRegistry.get(workflowDraftAtom).reviews[key],
        appAtomRegistry.get(workflowJobReadAtom).jobs[key]!,
      );

    await openSavedChanges(job, true, {
      createNodeMock: ({ type }) => (type === "code" ? content : null),
    });
    expect(renderer.root.findByType("code").children).toEqual([rawPatch]);
    await act(() => observations.at(-1)?.(40)); // The modal predates the patch.
    expect(fixture.refresh).not.toHaveBeenCalled();
    expect(approval()).toBe("inspect");

    background.ariaHidden = false;
    await act(() => {
      background.dispatchEvent(new Event("aria-hidden"));
    });
    const initial = observations.at(-1)!;
    await act(() => initial(0));
    await act(() => initial(0, true)); // Touching the viewport edge exposes no text.
    expect(approval()).toBe("inspect");
    await act(() => setVisibility("hidden"));
    await act(() => initial(40));
    expect(fixture.refresh).not.toHaveBeenCalled();
    await act(() => setVisibility("visible"));
    const foreground = observations.at(-1)!;
    await act(() => initial(40)); // A queued intersection from before the tab was hidden.
    await act(() => foreground(0));
    expect(approval()).toBe("inspect");

    await press("Conversation");
    await act(() => foreground(40));
    expect(fixture.refresh).not.toHaveBeenCalled();
    await press("Changes");
    const beforeModal = observations.at(-1)!;
    await act(() => foreground(40));
    expect(approval()).toBe("inspect");

    background.inert = true;
    await act(() => beforeModal(40)); // A queued intersection can precede the mutation notification.
    expect(fixture.refresh).not.toHaveBeenCalled();
    await act(() => {
      background.dispatchEvent(new Event("inert"));
    });
    await act(() => beforeModal(40));
    expect(approval()).toBe("inspect");

    background.inert = false;
    await act(() => {
      background.dispatchEvent(new Event("inert"));
    });
    const current = observations.at(-1)!;
    await act(() => beforeModal(40));
    expect(fixture.refresh).not.toHaveBeenCalled();
    expect(approval()).toBe("inspect");
    await act(() => current(40));
    await act(() => current(40));
    expect(fixture.renderChange).toHaveBeenLastCalledWith(
      expect.objectContaining({ checkpointId: "checkpoint" }),
    );
    expect(fixture.refresh).toHaveBeenCalledOnce();
    expect(approval()).toBe("checking");

    await act(() => {
      settleWorkflowJobRequest(
        appAtomRegistry,
        beginWorkflowJobRequest(appAtomRegistry, scope, job.jobId)!,
        job,
      );
    });
    expect(approval()).toBe("allowed");
  }));

it("requires a fresh render when returning to the same saved review result", () =>
  withClient(async () => {
    const earlier = {
      ...result,
      resultId: "33333333-3333-4333-8333-333333333333",
      turnId: "earlier",
      createdAt: "2026-11-10T10:40:00Z",
    };
    fixture.list.mockResolvedValue({
      results: [result, earlier],
      nextCursor: null,
      threadId: "thread",
      generation: 1,
    });
    fixture.read.mockImplementation(async ({ resultId }) => ({
      result: resultId === earlier.resultId ? earlier : result,
      patch,
    }));
    await openSavedChanges();
    const renderFirstReview = renderer.root.findByType("pre").props.options.onPostRender;
    await act(() => renderFirstReview());
    expect(fixture.refresh).toHaveBeenCalledOnce();
    expect(fixture.renderChange).toHaveBeenLastCalledWith(
      expect.objectContaining({ checkpointId: "checkpoint" }),
    );

    await searchSavedResults("unmatched");
    expect(pickerOptions().map((option) => option.props["data-result-id"])).toEqual([
      result.resultId,
    ]);
    expect(fixture.refresh).toHaveBeenCalledOnce();
    expect(fixture.renderChange).toHaveBeenLastCalledWith(
      expect.objectContaining({ checkpointId: "checkpoint" }),
    );
    await searchSavedResults("");

    await selectSavedResult(earlier.resultId);
    expect(fixture.renderChange).toHaveBeenLastCalledWith(null);
    const renderEarlier = renderer.root.findByType("pre").props.options.onPostRender;
    await selectSavedResult(result.resultId);
    expect(fixture.refresh).toHaveBeenCalledOnce();
    expect(fixture.renderChange).toHaveBeenLastCalledWith(null);
    await act(() => {
      renderFirstReview();
      renderEarlier();
    });
    expect(fixture.refresh).toHaveBeenCalledOnce();
    expect(fixture.renderChange).toHaveBeenLastCalledWith(null);

    await act(() => renderer.root.findByType("pre").props.options.onPostRender());
    expect(fixture.refresh).toHaveBeenCalledTimes(2);
    expect(fixture.renderChange).toHaveBeenLastCalledWith(
      expect.objectContaining({ checkpointId: "checkpoint" }),
    );
  }));

it("does not replace a selected result with a late reply for an older selection", () =>
  withClient(async () => {
    const next = {
      ...result,
      resultId: "33333333-3333-4333-8333-333333333333",
      stepId: "Agent 2",
      turnId: "turn-2",
    };
    fixture.list.mockResolvedValue({
      results: [result, next],
      nextCursor: null,
      threadId: "thread",
      generation: 1,
      relayUrl: "https://relay.invalid",
    });
    let resolve!: (read: { result: WorkflowSavedResult; patch: string }) => void;
    fixture.read.mockImplementation(({ resultId }: { resultId: string }) =>
      resultId === result.resultId
        ? new Promise((done) => {
            resolve = done;
          })
        : Promise.resolve({ result: next, patch }),
    );
    await openSavedChanges();
    await selectSavedResult(next.resultId);
    expect(renderer.root.findByType("pre").props.items[0].id).toContain(next.resultId);
    await act(async () => {
      resolve({ result, patch });
    });
    expect(renderer.root.findByType("pre").props.items[0].id).toContain(next.resultId);
    expect(fixture.refresh).not.toHaveBeenCalled();
  }));

const completedJob: RepositoryWorkflowJob = {
  ...job,
  status: "done",
  progress: { ...job.progress!, status: "done", revision: 2 },
};
const completedWithCheckpoint: RepositoryWorkflowJob = {
  ...completedJob,
  progress: {
    ...completedJob.progress!,
    checkpoint: { ...job.progress!.checkpoint!, checkpointId: "completion-checkpoint" },
  },
};

it.each([
  "watching live",
  "reading history",
  "choosing the last listed result",
  "inspecting changes",
] as const)(
  "hands the last Agent's live conversation over to its saved result on completion while %s",
  (reading) =>
    withClient(async () => {
      const older = { ...result, resultId: "33333333-3333-4333-8333-333333333333" };
      const final = {
        ...result,
        resultId: "55555555-5555-4555-8555-555555555555",
        stepId: "Agent 2",
      };
      const page = {
        results: [result, older],
        nextCursor: null,
        threadId: "thread",
        generation: 1,
      };
      fixture.list.mockResolvedValue(page);
      fixture.history.mockImplementation(async ({ resultId }) => ({
        entries: [
          savedConversationStart(),
          savedMessage(2, resultId === final.resultId ? "Agent 2 finished." : "Earlier work."),
        ],
      }));
      await act(() => {
        renderer = create(view(runningJob, true, livePreview));
      });
      expect(liveCount()).toBe(1);
      if (reading === "inspecting changes") await press("Changes");
      await act(() =>
        renderer.update(
          view({
            ...runningJob,
            progress: {
              ...runningJob.progress!,
              resultSaving: {
                publicationId: "77777777-7777-4777-8777-777777777777",
                resultId: null,
                state: "saving",
                retryable: false,
                detail: null,
              },
            },
          }),
        ),
      );
      const incoming = deferred<typeof page>();
      fixture.list.mockReturnValueOnce(incoming.promise);
      await act(() => renderer.update(view(completedJob)));
      if (reading === "reading history" || reading === "choosing the last listed result") {
        await selectSavedResult(older.resultId);
        if (reading === "choosing the last listed result") await selectSavedResult(result.resultId);
      }
      await act(() => incoming.resolve({ ...page, results: [final, result, older] }));
      if (reading === "inspecting changes") {
        expect(findButton("Changes")?.props["aria-selected"]).toBe(true);
        await press("Conversation");
      }
      const expected =
        reading === "watching live" ? final : reading === "reading history" ? older : result;
      expect(findPicker()?.props["data-selection"]).toBe(expected.resultId);
      expect(JSON.stringify(renderer.toJSON())).toContain(
        reading === "watching live" ? "Agent 2 finished." : "Earlier work.",
      );
      expect(liveCount()).toBe(0);
      if (reading === "choosing the last listed result") {
        await selectSavedResult(final.resultId);
        expect(JSON.stringify(renderer.toJSON())).toContain("Agent 2 finished.");
      }
    }),
);

it("labels a single cached conversation until the final result is confirmed", () =>
  withClient(async () => {
    const final = {
      ...result,
      resultId: "55555555-5555-4555-8555-555555555555",
      stepId: "Agent 2",
    };
    const page = { results: [result], nextCursor: null, threadId: "thread", generation: 1 };
    fixture.list.mockResolvedValue(page);
    fixture.history.mockImplementation(async ({ resultId }) => ({
      entries: [
        savedConversationStart(),
        savedMessage(2, resultId === final.resultId ? "Agent 2 finished." : "Agent 1 finished."),
      ],
    }));
    await act(() => {
      renderer = create(view(runningJob, true, livePreview));
    });
    const incoming = deferred<typeof page>();
    fixture.list.mockReturnValueOnce(incoming.promise);
    await act(() => renderer.update(view(completedJob)));
    const content = () => JSON.stringify(renderer.toJSON());
    const expectCachedConversation = () => {
      const metadata = renderer.root
        .findAllByType("header")
        .find((header) =>
          header
            .findAllByType("span")
            .some((span) => span.children.includes("Previously saved result")),
        );
      expect(metadata).toBeDefined();
      expect(metadata!.props.className).not.toContain("sr-only");
      expect(content()).toContain("Agent 1 finished.");
      expect(content()).not.toContain("Latest result");
    };
    expectCachedConversation();
    expect(content()).toContain("Loading final results…");
    await act(() => incoming.reject(new Error("Final results temporarily unavailable.")));
    expectCachedConversation();
    expect(content()).not.toContain("Loading final results…");
    expect(content()).toContain("Final results temporarily unavailable.");
    fixture.list.mockResolvedValueOnce({ ...page, results: [final, result] });
    await press("Retry loading results");
    expect(content()).toContain("Agent 2 finished.");
    expect(content()).toContain("Latest result");
    expect(content()).not.toContain("Previously saved result");
  }));

it("jumps to the chosen file in the active saved diff", () =>
  withClient(async () => {
    const latest = {
      ...result,
      patch: { ...result.patch, sizeBytes: releasePatch.length },
    };
    const earlier = {
      ...latest,
      resultId: "33333333-3333-4333-8333-333333333333",
      createdAt: "2026-11-10T10:40:00Z",
    };
    fixture.list.mockResolvedValue({
      results: [latest, earlier],
      nextCursor: null,
      threadId: "thread",
      generation: 1,
    });
    fixture.read.mockImplementation(async ({ resultId }) =>
      resultId === earlier.resultId
        ? { result: earlier, patch: sourcePatch + docsPatch }
        : { result: latest, patch: releasePatch },
    );
    const setActiveElement = (element: object) =>
      Object.defineProperty(document, "activeElement", { configurable: true, value: element });
    const fileTreeItem = {};
    const changesTab = {};
    const viewport = {
      ownerDocument: document,
      focus: vi.fn(() => setActiveElement(viewport)),
      scrollIntoView: vi.fn(),
      setAttribute: vi.fn(),
    };
    await openSavedChanges(completedJob, true, {
      createNodeMock: (element) => (element.type === "pre" ? viewport : null),
    });

    const sourceJumpIsVisible = () => {
      let node = findButton("Jump to src/release.ts") ?? null;
      if (!node) return false;
      while (node) {
        if (node.props.hidden) return false;
        node = node.parent;
      }
      return true;
    };
    expect(JSON.stringify(renderer.toJSON())).toContain("2 files");
    expect(findButton("Files")?.props["aria-expanded"]).toBe(true);
    expect(sourceJumpIsVisible()).toBe(true);
    await press("Files");
    expect(findButton("Files")?.props["aria-expanded"]).toBe(false);
    expect(sourceJumpIsVisible()).toBe(false);
    await press("Files");
    expect(sourceJumpIsVisible()).toBe(true);

    setActiveElement(fileTreeItem);
    await press("Jump to src/release.ts");
    const latestJump = { type: "item", id: `${latest.resultId}:1`, align: "start" };
    expect(fixture.scrollTo).toHaveBeenCalledExactlyOnceWith(latestJump);
    expect(viewport.scrollIntoView).toHaveBeenCalledOnce();
    expect(viewport.focus).toHaveBeenCalledOnce();
    expect(document.activeElement).toBe(viewport);
    expect(findButton("Jump to src/release.ts")?.props["aria-selected"]).toBe(true);

    await act(() => renderer.root.findByType("pre").props.onScroll(137));
    await press("Conversation");
    setActiveElement(changesTab);
    await press("Changes");
    expect(fixture.scrollTo.mock.calls).toEqual([
      [latestJump],
      [{ type: "position", position: 137, behavior: "instant" }],
    ]);
    expect(viewport.scrollIntoView).toHaveBeenCalledOnce();
    expect(viewport.focus).toHaveBeenCalledOnce();
    expect(document.activeElement).toBe(changesTab);

    await selectSavedResult(earlier.resultId);
    expect(fixture.scrollTo).toHaveBeenCalledTimes(2);
    expect(findButton("Jump to src/release.ts")?.props["aria-selected"]).toBe(false);
    setActiveElement(fileTreeItem);
    await press("Jump to src/release.ts");
    expect(fixture.scrollTo).toHaveBeenLastCalledWith({
      type: "item",
      id: `${earlier.resultId}:0`,
      align: "start",
    });
    expect(viewport.scrollIntoView).toHaveBeenCalledTimes(2);
    expect(viewport.focus).toHaveBeenCalledTimes(2);
  }));

function loadSavedDiff(diff: string) {
  const saved = {
    ...result,
    patch: { ...result.patch, sizeBytes: new TextEncoder().encode(diff).length },
  };
  fixture.list.mockResolvedValue({
    results: [saved],
    nextCursor: null,
    threadId: "thread",
    generation: 1,
  });
  fixture.read.mockResolvedValue({ result: saved, patch: diff });
}

it("jumps to both diffs when a file is replaced by a directory", () =>
  withClient(async () => {
    loadSavedDiff(
      [
        "diff --git a/config b/config",
        "deleted file mode 100644",
        "index 3367afd..0000000",
        "--- a/config",
        "+++ /dev/null",
        "@@ -1 +0,0 @@",
        "-old",
        "diff --git a/config/default.ts b/config/default.ts",
        "new file mode 100644",
        "index 0000000..3e8a2f3",
        "--- /dev/null",
        "+++ b/config/default.ts",
        "@@ -0,0 +1 @@",
        "+new",
        "",
      ].join("\n"),
    );
    await openSavedChanges(completedJob);

    expect(JSON.stringify(renderer.toJSON())).toContain("2 files");
    await press("Jump to config (file)");
    expect(fixture.scrollTo).toHaveBeenLastCalledWith({
      type: "item",
      id: `${result.resultId}:0`,
      align: "start",
    });
    expect(findButton("Jump to config (file)")?.props["aria-selected"]).toBe(true);
    await press("Jump to config/default.ts");
    expect(fixture.scrollTo).toHaveBeenLastCalledWith({
      type: "item",
      id: `${result.resultId}:1`,
      align: "start",
    });
  }));

it("jumps to the exact file when two saved paths differ only by repeated spaces", () =>
  withClient(async () => {
    const singleSpace = "docs/release notes.ts";
    const repeatedSpace = "docs/release  notes.ts";
    loadSavedDiff(savedFilePatch(singleSpace) + savedFilePatch(repeatedSpace));
    await openSavedChanges(completedJob);

    expect(
      renderer.root
        .findByType("pre")
        .props.items.map((item: { fileDiff: { name: string } }) => item.fileDiff.name),
    ).toEqual([singleSpace, repeatedSpace]);

    await press("Jump to docs/release notes.ts");
    expect(fixture.scrollTo).toHaveBeenLastCalledWith({
      type: "item",
      id: `${result.resultId}:0`,
      align: "start",
    });
    await press("Jump to docs/release [2 spaces] notes.ts");
    expect(fixture.scrollTo).toHaveBeenLastCalledWith({
      type: "item",
      id: `${result.resultId}:1`,
      align: "start",
    });
    expect(findButton("Jump to docs/release [2 spaces] notes.ts")?.props["aria-selected"]).toBe(
      true,
    );
  }));

it("restores the saved diff's scroll position after navigating away without a file jump", () =>
  withClient(async () => {
    loadSavedDiff(releasePatch);
    const viewport = {
      setAttribute: vi.fn(),
      scrollIntoView: vi.fn(),
      focus: vi.fn(),
      ownerDocument: document,
    };
    await openSavedChanges(completedJob, true, {
      createNodeMock: (element) => (element.type === "pre" ? viewport : null),
    });
    await act(() => renderer.root.findByType("pre").props.onScroll(82));
    await press("Conversation");
    await press("Changes");

    expect(fixture.scrollTo).toHaveBeenCalledExactlyOnceWith({
      type: "position",
      position: 82,
      behavior: "instant",
    });
    expect(viewport.scrollIntoView).not.toHaveBeenCalled();
    expect(viewport.focus).not.toHaveBeenCalled();
  }));

it("keeps focus on the newly focused shadow row when a queued file jump completes", () =>
  withClient(async () => {
    loadSavedDiff(releasePatch);
    fixture.diffViewerReady = false;
    const firstRow = {};
    const nextRow = {};
    const treeShadow = { activeElement: firstRow };
    const treeHost = { shadowRoot: treeShadow };
    Object.defineProperty(document, "activeElement", { configurable: true, value: treeHost });
    const viewport = {
      ownerDocument: document,
      focus: vi.fn(),
      scrollIntoView: vi.fn(),
      setAttribute: vi.fn(),
    };
    await openSavedChanges(completedJob, true, {
      createNodeMock: (element) => (element.type === "pre" ? viewport : null),
    });

    await press("Jump to docs/release.ts");
    expect(fixture.scrollTo).not.toHaveBeenCalled();
    treeShadow.activeElement = nextRow;
    fixture.diffViewerReady = true;
    await act(async () => renderer.update(view(completedJob)));

    expect(fixture.scrollTo).toHaveBeenCalledExactlyOnceWith({
      type: "item",
      id: `${result.resultId}:0`,
      align: "start",
    });
    expect(viewport.scrollIntoView).not.toHaveBeenCalled();
    expect(viewport.focus).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(treeHost);
    expect(treeShadow.activeElement).toBe(nextRow);
  }));

it.each([
  { savedPatch: patch, summary: "1 file" },
  { savedPatch: "", summary: "No file changes" },
])("keeps the saved diff compact when it shows $summary", ({ savedPatch, summary }) =>
  withClient(async () => {
    const saved = {
      ...result,
      patch: { ...result.patch, sizeBytes: new TextEncoder().encode(savedPatch).length },
    };
    fixture.list.mockResolvedValue({
      results: [saved],
      nextCursor: null,
      threadId: "thread",
      generation: 1,
    });
    fixture.read.mockResolvedValue({ result: saved, patch: savedPatch });
    await openSavedChanges(completedJob);

    expect(JSON.stringify(renderer.toJSON())).toContain(summary);
    expect(findButton("Files")).toBeUndefined();
    expect(renderer.root.findAllByType("pre")).toHaveLength(savedPatch ? 1 : 0);
  }),
);

it("keeps the selected diff visible when completing with an available saved result", () =>
  withClient(async () => {
    await openSavedChanges();
    expect(renderer.root.findByType("pre").props.items[0].id).toContain(result.resultId);
    fixture.list.mockRejectedValue(new Error("The result index is temporarily unavailable."));

    await act(() => renderer.update(view(completedWithCheckpoint)));

    expect(renderer.root.findByType("pre").props.items[0].id).toContain(result.resultId);
    expect(findButton("Retry loading results")).toBeDefined();

    await press("Conversation");
    expect(JSON.stringify(renderer.toJSON())).toContain("No saved messages for this Agent result.");
    const historyReads = fixture.history.mock.calls.length;
    fixture.list.mockResolvedValueOnce({
      results: [result],
      nextCursor: null,
      threadId: "thread",
      generation: 1,
    });
    await press("Retry loading results");

    expect(findButton("Retry loading results")).toBeUndefined();
    expect(JSON.stringify(renderer.toJSON())).toContain("No saved messages for this Agent result.");
    expect(fixture.history).toHaveBeenCalledTimes(historyReads);
  }));

it("keeps the selected patch error retryable when the completion index refresh succeeds", () =>
  withClient(async () => {
    const patchError = "The selected patch could not be opened.";
    fixture.read.mockRejectedValueOnce(new Error(patchError));
    await openSavedChanges();
    expect(JSON.stringify(renderer.toJSON())).toContain(patchError);

    await act(() => renderer.update(view(completedWithCheckpoint)));

    expect(JSON.stringify(renderer.toJSON())).toContain(patchError);
    await press("Retry changes");
    expect(renderer.root.findByType("pre").props.items[0].id).toContain(result.resultId);
  }));

it("keeps the open conversation and loaded pages of earlier results when the run completes", () =>
  withClient(async () => {
    const earlier = {
      ...result,
      resultId: "33333333-3333-4333-8333-333333333333",
      stepId: "Earlier Agent",
    };
    const oldest = {
      ...result,
      resultId: "44444444-4444-4444-8444-444444444444",
      stepId: "Oldest Agent",
    };
    const finalResult = {
      ...result,
      resultId: "55555555-5555-4555-8555-555555555555",
      stepId: "Final Agent",
    };
    const firstPage = { results: [result], nextCursor: 10, threadId: "thread", generation: 1 };
    fixture.list.mockImplementation(async ({ before }) =>
      before === 10 ? { ...firstPage, results: [earlier, oldest], nextCursor: null } : firstPage,
    );
    fixture.read.mockImplementation(async ({ resultId }) => ({
      result: resultId === earlier.resultId ? earlier : result,
      patch,
    }));
    await mount();
    await press("Load older results");
    await selectSavedResult(earlier.resultId);
    await press("Conversation");

    const content = () => JSON.stringify(renderer.toJSON());
    expect(content()).toContain("No saved messages for this Agent result.");
    expect(content()).toContain("Oldest Agent");
    expect(content()).not.toContain("Final Agent");

    fixture.list.mockResolvedValueOnce({
      ...firstPage,
      generation: 2,
      results: [finalResult, result],
    });
    await act(() => renderer.update(view(completedWithCheckpoint)));

    expect(findPicker()?.props["data-selection"]).toBe(earlier.resultId);
    expect(content()).toContain("No saved messages for this Agent result.");
    expect(content()).toContain("Final Agent");
    expect(content()).toContain("Oldest Agent");
    expect(findButton("Load older results")).toBeUndefined();
  }));

it.each([null, 4] as const)(
  "skips retained results after filling the gap with cached cursor %s",
  (cachedCursor) =>
    withClient(async () => {
      const oldest = {
        ...result,
        resultId: "33333333-3333-4333-8333-333333333333",
        stepId: "Oldest Agent",
      };
      const middle = {
        ...result,
        resultId: "44444444-4444-4444-8444-444444444444",
        stepId: "Middle Agent",
      };
      const finalResult = {
        ...result,
        resultId: "55555555-5555-4555-8555-555555555555",
        stepId: "Final Agent",
      };
      const uncached = {
        ...result,
        resultId: "66666666-6666-4666-8666-666666666666",
        stepId: "Previously unloaded Agent",
      };
      const firstPage = { results: [result], nextCursor: 10, threadId: "thread", generation: 1 };
      const finalPage = { ...firstPage, results: [finalResult], nextCursor: 30 };
      fixture.list.mockImplementation(async ({ before }) => {
        if (before === 10) return { ...firstPage, results: [oldest], nextCursor: cachedCursor };
        if (before === 30) return { ...firstPage, results: [middle, result], nextCursor: 10 };
        if (before === 4) return { ...firstPage, results: [uncached], nextCursor: null };
        return firstPage;
      });
      await openSavedChanges();
      await press("Load older results");
      fixture.list.mockResolvedValueOnce(finalPage);
      await act(() => renderer.update(view(completedWithCheckpoint)));
      fixture.list.mockResolvedValueOnce(finalPage);
      await act(() =>
        renderer.update(
          view({
            ...completedWithCheckpoint,
            progress: {
              ...completedWithCheckpoint.progress!,
              revision: 3,
              resultSaving: {
                publicationId: "77777777-7777-4777-8777-777777777777",
                resultId: null,
                state: "saved",
                detail: null,
                retryable: false,
              },
            },
          }),
        ),
      );

      const resultIds = () => pickerOptions().map((option) => option.props["data-result-id"]);
      expect(resultIds()).toEqual([finalResult.resultId, result.resultId, oldest.resultId]);

      await press("Load older results");

      expect(resultIds()).toEqual([
        finalResult.resultId,
        middle.resultId,
        result.resultId,
        oldest.resultId,
      ]);
      expect(renderer.root.findByType("pre").props.items[0].id).toContain(result.resultId);
      if (cachedCursor !== null) {
        await press("Load older results");
        expect(fixture.list).toHaveBeenLastCalledWith(
          expect.objectContaining({ before: cachedCursor }),
        );
        expect(resultIds().at(-1)).toBe(uncached.resultId);
      }
      expect(findButton("Load older results")).toBeUndefined();
    }),
);

it("hides loaded results when the completion refresh reports that the thread is gone", () =>
  withClient(async () => {
    await openSavedChanges();
    expect(renderer.root.findByType("pre")).toBeDefined();
    fixture.list.mockRejectedValueOnce(
      ManagedRelay.relayRequestError("listSavedWorkflowResults")(
        new RelayTenancyNotFoundError({
          code: "tenancy_not_found",
          reason: "thread_not_found",
          traceId: "deleted-thread",
        }),
      ),
    );

    await act(() => renderer.update(view(completedWithCheckpoint)));

    expect(renderer.root.findAllByType("pre")).toHaveLength(0);
    expect(findPicker()).toBeUndefined();
  }));

it("checks again for saved results when a run finishes with an empty index", () =>
  withClient(async () => {
    const page = { results: [result], nextCursor: null, threadId: "thread", generation: 1 };
    fixture.list.mockResolvedValueOnce({ ...page, results: [] }).mockResolvedValue(page);
    await mount();
    expect(findButton("Conversation")).toBeUndefined();

    await act(() => renderer.update(view(completedJob)));
    await press("Changes");

    expect(renderer.root.findByType("pre").props.items[0].id).toContain(result.resultId);
  }));

it("retries the exact deletion after an uncertain reply, even if the result index changes", () =>
  withClient(async () => {
    fixture.deletion.mockRejectedValueOnce(new Error("Reply lost"));
    const finished = { ...job, status: "done" } as const;
    await openSavedChanges(finished);
    await press("Delete thread permanently");

    expect(deleteDialog()).toBeDefined();
    expect(fixture.deletion).not.toHaveBeenCalled();
    await press("Delete thread", deleteDialog());
    expect(deleteDialog()).toBeUndefined();
    expect(JSON.stringify(renderer.toJSON())).toContain("Deletion not confirmed");
    expect(renderer.root.findByType("pre")).toBeDefined();

    expect(fixture.deletion).toHaveBeenCalledExactlyOnceWith({
      clerkToken: "test",
      threadId: "thread",
      payload: {
        operationId: expect.any(String),
        expectedGeneration: 1,
        confirmWorkspaceLoss: true,
      },
    });
    const submitted = fixture.deletion.mock.calls[0]![0];

    fixture.call.mockRejectedValueOnce(
      new WorkflowRequestNotSentError("The workflow connection changed."),
    );
    await press("Retry deletion");
    expect(deleteDialog()).toBeUndefined();
    expect(fixture.deletion).toHaveBeenCalledOnce();
    expect(JSON.stringify(renderer.toJSON())).not.toMatch(/deletion.{0,24}not sent/i);

    const reads = fixture.list.mock.calls.length;
    fixture.list.mockResolvedValue({
      results: [result],
      nextCursor: null,
      threadId: "updated-thread",
      generation: 2,
      relayUrl: "https://relay.invalid",
    });
    await act(() =>
      renderer.update(
        view({
          ...finished,
          progress: {
            ...job.progress!,
            checkpoint: { ...job.progress!.checkpoint!, checkpointId: "refreshed-checkpoint" },
          },
        }),
      ),
    );
    expect(fixture.list.mock.calls.length).toBeGreaterThan(reads);

    let accept!: (receipt: RelayThreadDeletion) => void;
    fixture.deletion.mockImplementationOnce(
      () => new Promise<RelayThreadDeletion>((resolve) => (accept = resolve)),
    );
    const retry = findButton("Retry deletion");
    expect(retry).toBeDefined();
    await act(async () => {
      void retry!.props.onClick();
    });
    expect(deleteDialog()).toBeUndefined();
    expect(fixture.deletion.mock.calls).toEqual([[submitted], [submitted]]);
    const pending = JSON.stringify(renderer.toJSON());
    expect(pending).toContain("Requesting deletion…");
    expect(pending).not.toContain("Deletion requested");
    await act(() =>
      accept({
        threadId: ThreadId.make("thread"),
        operationId: submitted.payload.operationId,
        generation: 1,
        phase: "stopping",
        errorCode: null,
      }),
    );
    const content = JSON.stringify(renderer.toJSON());
    expect(content).toContain("Deletion requested");
    expect(content).not.toContain("Deletion not confirmed");
    expect(renderer.root.findAllByType("pre")).toHaveLength(0);
  }));

const deletionFailure = ManagedRelay.relayRequestError("permanently delete thread");

it.each([
  ["thread", 1],
  ["thread", 2],
  ["replacement-thread", 2],
] as const)(
  "checks thread %s generation %s after the relay blocks deletion",
  (threadId, generation) =>
    withClient(async () => {
      await openSavedChanges({ ...job, status: "done" });
      const reads = fixture.list.mock.calls.length;
      const freshResult =
        threadId === "thread"
          ? result
          : {
              ...result,
              resultId: "77777777-7777-4777-8777-777777777777",
              stepId: "Replacement Agent",
            };
      fixture.list.mockResolvedValue({
        results: [freshResult],
        nextCursor: null,
        threadId,
        generation,
      });
      fixture.read.mockResolvedValue({ result: freshResult, patch });
      fixture.deletion.mockRejectedValueOnce(
        deletionFailure(
          new RelayTenancyConflictError({
            code: "tenancy_conflict",
            reason: "thread_deletion_conflict",
            traceId: "deletion-conflict",
          }),
        ),
      );
      await press("Delete thread permanently");
      await press("Delete thread", deleteDialog());

      expect(fixture.list.mock.calls.length).toBeGreaterThan(reads);
      expect(fixture.deletion).toHaveBeenCalledOnce();
      const submitted = fixture.deletion.mock.calls[0]![0];
      expect(submitted.payload.expectedGeneration).toBe(1);
      if (generation === 1) {
        expect(JSON.stringify(renderer.toJSON())).toMatch(/blocked|could not request deletion/i);
        await press("Retry deletion");
        expect(deleteDialog()).toBeUndefined();
        expect(fixture.deletion.mock.calls).toEqual([[submitted], [submitted]]);
      } else {
        expect(findButton("Retry deletion")).toBeUndefined();
        expect(renderer.root.findByType("pre").props.items[0].id).toContain(freshResult.resultId);
        await press("Delete thread permanently");
        expect(deleteDialog()).toBeDefined();
        expect(fixture.deletion).toHaveBeenCalledOnce();
        await press("Delete thread", deleteDialog());
        expect(fixture.deletion).toHaveBeenLastCalledWith({
          ...submitted,
          threadId,
          payload: { ...submitted.payload, operationId: expect.any(String), expectedGeneration: 2 },
        });
        expect(fixture.deletion.mock.calls[1]![0].payload.operationId).not.toBe(
          submitted.payload.operationId,
        );
      }
    }),
);

it("hides cached results while reconciling a deletion the relay can no longer find", () =>
  withClient(async () => {
    const finished = { ...job, status: "done" } as const;
    await openSavedChanges(finished);
    expect(renderer.root.findByType("pre")).toBeDefined();
    const unavailable = deletionFailure(
      new RelayTenancyNotFoundError({
        code: "tenancy_not_found",
        reason: "thread_not_found",
        traceId: "deleted-thread",
      }),
    );
    fixture.deletion.mockRejectedValueOnce(unavailable);
    fixture.list.mockRejectedValue(unavailable);
    await press("Delete thread permanently");
    await press("Delete thread", deleteDialog());

    expect(fixture.refresh).toHaveBeenCalled();
    expect(renderer.root.findAllByType("pre")).toHaveLength(0);
    expect(findButton("Retry deletion")).toBeUndefined();
    expect(findButton("Delete thread permanently")?.props.disabled ?? true).toBe(true);
    expect(JSON.stringify(renderer.toJSON())).not.toContain("Deletion requested");

    await act(() =>
      renderer.update(
        view({
          ...finished,
          progress: { ...job.progress!, threadDeletionRequested: true },
        }),
      ),
    );
    expect(JSON.stringify(renderer.toJSON())).toContain("Deletion requested");
    expect(fixture.deletion).toHaveBeenCalledOnce();
  }));

it("restores only read access when the deletion endpoint hides lost maintainer authority", () =>
  withClient(async () => {
    await openSavedChanges({ ...job, status: "done" });
    fixture.deletion.mockRejectedValueOnce(
      deletionFailure(
        new RelayTenancyNotFoundError({
          code: "tenancy_not_found",
          reason: "thread_not_found",
          traceId: "demoted-maintainer",
        }),
      ),
    );
    await press("Delete thread permanently");
    await press("Delete thread", deleteDialog());

    expect(fixture.refresh).toHaveBeenCalled();
    expect(renderer.root.findByType("pre").props.items[0].id).toContain(result.resultId);
    expect(JSON.stringify(renderer.toJSON())).toContain("Deletion unavailable");
    expect(findButton("Retry deletion")).toBeUndefined();
    expect(findButton("Delete thread permanently")).toBeUndefined();
  }));

it("only retries an uncertain request when reconnected to its original relay", () =>
  withClient(async (client) => {
    const originalRelay = client.relayUrl;
    fixture.deletion.mockRejectedValueOnce(new Error("Reply lost"));
    await mount({ ...job, status: "done" });
    await press("Delete thread permanently");
    await press("Delete thread", deleteDialog());
    const submitted = fixture.deletion.mock.calls[0]![0];

    client.relayUrl = "https://replacement.invalid";
    await press("Retry deletion");
    expect(fixture.deletion).toHaveBeenCalledOnce();
    expect(findButton("Retry deletion")).toBeUndefined();
    expect(JSON.stringify(renderer.toJSON())).toContain("original relay");

    client.relayUrl = originalRelay;
    await press("Refresh saved results");
    await press("Retry deletion");
    expect(fixture.deletion.mock.calls).toEqual([[submitted], [submitted]]);
  }));

it("requires fresh confirmation when the first deletion request was never sent", () =>
  withClient(async () => {
    await mount({ ...job, status: "done" });
    await press("Delete thread permanently");
    fixture.call.mockRejectedValueOnce(
      new WorkflowRequestNotSentError("The workflow connection changed."),
    );
    await press("Delete thread", deleteDialog());

    expect(fixture.refresh).toHaveBeenCalled();
    expect(fixture.deletion).not.toHaveBeenCalled();
    expect(JSON.stringify(renderer.toJSON())).toMatch(
      /deletion.{0,24}not sent|request was not sent/i,
    );
    expect(findButton("Retry deletion")).toBeUndefined();

    await press("Delete thread permanently");
    expect(deleteDialog()).toBeDefined();
    expect(fixture.deletion).not.toHaveBeenCalled();
    await press("Delete thread", deleteDialog());
    expect(fixture.deletion).toHaveBeenCalledOnce();
  }));

it("rechecks a different thread returned by a page before showing its saved results", () =>
  withClient(async () => {
    const currentPage = { results: [result], nextCursor: 1, threadId: "thread", generation: 1 };
    const replacement = { ...result, resultId: "66666666-6666-4666-8666-666666666666" };
    const replacementPage = {
      results: [replacement],
      nextCursor: null,
      threadId: "replacement-thread",
      generation: 2,
    };
    const recheck = deferred<typeof replacementPage>();
    fixture.list
      .mockResolvedValueOnce(currentPage)
      .mockResolvedValueOnce(replacementPage)
      .mockReturnValueOnce(recheck.promise);
    fixture.read.mockImplementation(async ({ resultId }) => ({
      result: resultId === replacement.resultId ? replacement : result,
      patch,
    }));
    await openSavedChanges({ ...job, status: "done" });

    await press("Load older results");
    expect(findPicker()).toBeUndefined();
    expect(renderer.root.findAllByType("pre")).toHaveLength(0);
    expect(fixture.list.mock.calls.map(([input]) => input.before)).toEqual([
      undefined,
      1,
      undefined,
    ]);

    await act(() => recheck.resolve(replacementPage));
    expect(findPicker()).toBeUndefined();
    expect(renderer.root.findByType("pre").props.items[0].id).toContain(replacement.resultId);
  }));

it("retries the same older page without reloading a conversation selected while paging", () =>
  withClient(async () => {
    const earlier = {
      ...result,
      resultId: "33333333-3333-4333-8333-333333333333",
      stepId: "Earlier Agent",
    };
    const oldest = {
      ...result,
      resultId: "44444444-4444-4444-8444-444444444444",
      stepId: "Oldest Agent",
    };
    const page = { results: [result, earlier], nextCursor: 10, threadId: "thread", generation: 1 };
    const attempt = deferred<typeof page>();
    fixture.list
      .mockResolvedValueOnce(page)
      .mockReturnValueOnce(attempt.promise)
      .mockResolvedValueOnce({
        ...page,
        results: [{ ...earlier, patch: { ...earlier.patch } }, oldest],
        nextCursor: null,
      });
    fixture.read.mockImplementation(async ({ resultId }) => ({
      result: resultId === earlier.resultId ? earlier : result,
      patch,
    }));
    await openSavedChanges();
    await searchSavedResults("agent");
    await press("Load older results");
    expect(JSON.stringify(renderer.toJSON())).toContain("Loading older results…");
    expect(renderer.root.findByType("pre").props.items[0].id).toContain(result.resultId);

    await selectSavedResult(earlier.resultId);
    await press("Conversation");
    const conversation = renderer.root.findByProps({ role: "tabpanel" });
    expect(JSON.stringify(renderer.toJSON())).toContain("No saved messages for this Agent result.");
    expect(fixture.history).toHaveBeenLastCalledWith(
      expect.objectContaining({ resultId: earlier.resultId }),
    );
    const historyReads = fixture.history.mock.calls.length;

    await act(() => attempt.reject(new Error("Temporarily disconnected")));
    expect(JSON.stringify(renderer.toJSON())).toContain("Couldn’t load older results");
    expect(pickerSearch().props.value).toBe("agent");
    expect(findButton("Retry", conversation)).toBeUndefined();
    await press("Retry loading older results");

    expect(fixture.list.mock.calls.slice(1).map(([input]) => input.before)).toEqual([10, 10]);
    expect(findPicker()?.props["data-selection"]).toBe(earlier.resultId);
    expect(pickerSearch().props.value).toBe("agent");
    expect(pickerOptions().map((option) => option.props["data-result-id"])).toEqual([
      result.resultId,
      earlier.resultId,
      oldest.resultId,
    ]);
    expect(JSON.stringify(renderer.toJSON())).toContain("No saved messages for this Agent result.");
    expect(fixture.history).toHaveBeenCalledTimes(historyReads);
    expect(findButton("Retry loading older results")).toBeUndefined();
    expect(findButton("Load older results")).toBeUndefined();
    await searchSavedResults("");
    expect(pickerSearch().props.value).toBe("");
  }));

it("keeps a late index refresh from restoring saved results after paging reports loss of access", () =>
  withClient(async () => {
    const firstPage = { results: [result], nextCursor: 10, threadId: "thread", generation: 1 };
    const refresh = deferred<typeof firstPage>();
    const olderPage = deferred<typeof firstPage>();
    fixture.list
      .mockResolvedValueOnce(firstPage)
      .mockReturnValueOnce(refresh.promise)
      .mockReturnValueOnce(olderPage.promise);
    await openSavedChanges(completedJob);
    await act(() => renderer.update(view(completedWithCheckpoint)));
    await press("Load older results");

    await act(() =>
      olderPage.reject(
        ManagedRelay.relayRequestError("listSavedWorkflowResults")(
          new RelayTenancyNotFoundError({
            code: "tenancy_not_found",
            reason: "thread_not_found",
            traceId: "deleted-thread",
          }),
        ),
      ),
    );
    expect(findPicker()).toBeUndefined();
    expect(renderer.root.findAllByType("pre")).toHaveLength(0);

    await act(() => refresh.resolve(firstPage));
    expect(findPicker()).toBeUndefined();
    expect(renderer.root.findAllByType("pre")).toHaveLength(0);
  }));

it.each(["open popup", "closed trigger", "elsewhere"] as const)(
  "clears saved results after an obsolete-cursor denial with focus on %s",
  (focusBeforeDenial) =>
    withClient(async () => {
      const firstPage = { results: [result], nextCursor: 10, threadId: "thread", generation: 1 };
      const olderPage = deferred<typeof firstPage>();
      fixture.list
        .mockResolvedValueOnce(firstPage)
        .mockReturnValueOnce(olderPage.promise)
        .mockResolvedValueOnce({ ...firstPage, nextCursor: 30 });

      const body = {};
      const ownerDocument = { ...document, body, activeElement: body };
      vi.stubGlobal("document", ownerDocument);
      const focusTarget = () => {
        const node = {
          ownerDocument,
          hasAttribute: () => false,
          focus: vi.fn(() => {
            ownerDocument.activeElement = node;
          }),
        };
        return node;
      };
      const trigger = focusTarget();
      const search = focusTarget();
      const section = focusTarget();
      const popup = { ownerDocument, contains: (node: unknown) => node === search };
      await openSavedChanges(completedJob, true, {
        createNodeMock: ({ type, props }) => {
          const host = props as { "aria-label"?: string; "data-result-picker-popup"?: boolean };
          const label = host["aria-label"];
          if (type === "input") return search;
          if (host["data-result-picker-popup"]) return popup;
          if (type === "button" && typeof label === "string" && label.startsWith("Result history:"))
            return trigger;
          return label === "Saved workflow results" ? section : null;
        },
      });
      await press("Load older results");
      expect(ownerDocument.activeElement).toBe(search);
      // Base UI returns focus to the trigger when Escape closes the popup.
      if (focusBeforeDenial !== "open popup") trigger.focus();
      const outside = focusTarget();
      if (focusBeforeDenial === "elsewhere") outside.focus();

      await act(() => renderer.update(view(completedWithCheckpoint)));
      expect(fixture.list.mock.calls.map(([input]) => input.before)).toEqual([
        undefined,
        10,
        undefined,
      ]);
      expect(findPicker()).toBeDefined();
      expect(renderer.root.findByType("pre")).toBeDefined();

      await act(() =>
        olderPage.reject(
          ManagedRelay.relayRequestError("listSavedWorkflowResults")(
            new RelayTenancyNotFoundError({
              code: "tenancy_not_found",
              reason: "thread_not_found",
              traceId: "deleted-thread",
            }),
          ),
        ),
      );
      expect(findPicker()).toBeUndefined();
      expect(renderer.root.findAllByType("pre")).toHaveLength(0);
      expect(ownerDocument.activeElement).toBe(
        focusBeforeDenial === "elsewhere" ? outside : section,
      );
    }),
);

it("keeps replacement thread results visible after a late denial from the previous thread", () =>
  withClient(async () => {
    const firstPage = { results: [result], nextCursor: 10, threadId: "thread", generation: 1 };
    const replacement = { ...result, resultId: "66666666-6666-4666-8666-666666666666" };
    const olderPage = deferred<typeof firstPage>();
    fixture.list
      .mockResolvedValueOnce(firstPage)
      .mockReturnValueOnce(olderPage.promise)
      .mockResolvedValueOnce({
        results: [replacement],
        nextCursor: 30,
        threadId: "replacement-thread",
        generation: 2,
      });
    fixture.read.mockImplementation(async ({ resultId }) => ({
      result: resultId === replacement.resultId ? replacement : result,
      patch,
    }));
    await openSavedChanges(completedJob);
    await press("Load older results");
    await act(() => renderer.update(view(completedWithCheckpoint)));
    await selectSavedResult(replacement.resultId);
    expect(renderer.root.findByType("pre").props.items[0].id).toContain(replacement.resultId);

    await act(() =>
      olderPage.reject(
        ManagedRelay.relayRequestError("listSavedWorkflowResults")(
          new RelayTenancyNotFoundError({
            code: "tenancy_not_found",
            reason: "thread_not_found",
            traceId: "replaced-thread",
          }),
        ),
      ),
    );
    expect(findPicker()?.props["data-selection"]).toBe(replacement.resultId);
    expect(renderer.root.findByType("pre").props.items[0].id).toContain(replacement.resultId);
  }));

it("keeps earlier results read-only and returns to the exact current review", () =>
  withClient(async () => {
    const earlier = {
      ...result,
      resultId: "33333333-3333-4333-8333-333333333333",
      turnId: "earlier",
      turnCount: 2,
      createdAt: "2026-11-10T10:40:00Z",
    };
    fixture.list.mockResolvedValue({
      results: [result, earlier],
      nextCursor: null,
      threadId: "thread",
      generation: 1,
      relayUrl: "https://relay.invalid",
    });
    fixture.read.mockImplementation(({ resultId }: { resultId: string }) =>
      Promise.resolve({ result: resultId === result.resultId ? result : earlier, patch }),
    );
    await openSavedChanges();
    await act(() => renderer.root.findByType("pre").props.options.onPostRender());
    expect(fixture.target).toHaveBeenLastCalledWith(true);
    expect(JSON.stringify(renderer.toJSON())).toContain('"Current review result"');
    const approve = vi.fn();
    await act(() =>
      renderer.update(
        view(job, true, {
          showSupersededReviewApproval: true,
          reviewActions: createElement("button", { onClick: approve }, "Approve result"),
        }),
      ),
    );
    expect(findButton("Approve result", renderer.root.findByType("header"))).toBeUndefined();
    expect(findButton("Approve result")).toBeDefined();
    await selectSavedResult(earlier.resultId);
    await act(() => renderer.root.findByType("pre").props.options.onPostRender());
    expect(fixture.target).toHaveBeenLastCalledWith(false);
    expect(JSON.stringify(renderer.toJSON())).toContain('"Read-only result"');
    expect(findButton("Approve result")).toBeUndefined();
    await press("Return to current review");
    await press("Approve result");
    expect(approve).toHaveBeenCalledOnce();
    expect(renderer.root.findByType("pre").props.items[0].id).toContain(result.resultId);
    expect(fixture.target).toHaveBeenLastCalledWith(true);
    expect(JSON.stringify(renderer.toJSON())).toContain('"Current review result"');
    await act(() => renderer.root.findByType("pre").props.options.onPostRender());
    expect(fixture.refresh).toHaveBeenCalledTimes(2);
  }));
it("keeps the open diff while finding and switching to the new review", () =>
  withClient(async () => {
    const earlier = {
      ...result,
      resultId: "33333333-3333-4333-8333-333333333333",
      turnId: "earlier",
    };
    fixture.list.mockResolvedValue({
      results: [result, earlier],
      nextCursor: null,
      threadId: "thread",
      generation: 1,
    });
    fixture.read.mockImplementation(async ({ resultId }) => ({
      result: resultId === earlier.resultId ? earlier : result,
      patch,
    }));
    await openSavedChanges();
    await selectSavedResult(earlier.resultId);
    await selectSavedResult(result.resultId);
    const next = {
      ...result,
      resultId: "44444444-4444-4444-8444-444444444444",
      turnId: "new-turn",
      turnCount: 5,
      checkpointRef: "new-ref",
      createdAt: "2026-11-10T11:15:00Z",
    };
    const nextPage = {
      results: [next, result],
      nextCursor: null,
      threadId: "thread",
      generation: 1,
      relayUrl: "https://relay.invalid",
    };
    fixture.list.mockRejectedValueOnce(new Error("Could not refresh the current review."));
    fixture.list.mockResolvedValue(nextPage);
    fixture.read.mockImplementation(({ resultId }: { resultId: string }) =>
      Promise.resolve({ result: resultId === next.resultId ? next : result, patch }),
    );
    const nextJob = {
      ...job,
      progress: {
        ...job.progress!,
        checkpoint: {
          ...job.progress!.checkpoint!,
          checkpointId: "next",
          turnId: next.turnId,
          checkpointTurnCount: next.turnCount,
          checkpointRef: next.checkpointRef,
        },
      },
    };
    await act(() => renderer.update(view(nextJob, true, { showSupersededReviewApproval: true })));
    expect(renderer.root.findByType("pre").props.items[0].id).toContain(result.resultId);
    const content = JSON.stringify(renderer.toJSON());
    expect(content).toContain("Review changed");
    expect(content).toContain("Could not refresh the current review.");
    expect(content.indexOf("Review changed")).toBeGreaterThan(content.indexOf('"type":"pre"'));
    expect(findButton("Approve result")?.props.disabled).toBe(true);
    expect(fixture.target).toHaveBeenLastCalledWith(false);
    expect(findButton("Review latest result")).toBeUndefined();
    expect(findButton("Retry loading results")).toBeUndefined();

    const resultsRefresh = deferred<typeof nextPage>();
    const indexReads = fixture.list.mock.calls.length;
    const diffReads = fixture.read.mock.calls.length;
    fixture.list.mockReturnValueOnce(resultsRefresh.promise);
    await press("Refresh results");
    expect(findButton("Refreshing results…")?.props["aria-disabled"]).toBe(true);
    await press("Refreshing results…");
    expect(fixture.list).toHaveBeenCalledTimes(indexReads + 1);
    expect(renderer.root.findByType("pre").props.items[0].id).toContain(result.resultId);

    await act(() => resultsRefresh.resolve(nextPage));
    expect(JSON.stringify(renderer.toJSON())).not.toContain(
      "Could not refresh the current review.",
    );
    expect(renderer.root.findByType("pre").props.items[0].id).toContain(result.resultId);
    expect(fixture.read).toHaveBeenCalledTimes(diffReads);
    await act(() => renderer.update(view(nextJob)));
    expect(findButton("Approve result")).toBeUndefined();
    await press("Review latest result");
    expect(renderer.root.findByType("pre").props.items[0].id).toContain(next.resultId);
    expect(fixture.target).toHaveBeenLastCalledWith(true);
    expect(findButton("Approve result")).toBeUndefined();
  }));
it.each(["access lost", "relay changed", "no relay identified"] as const)(
  "clears the open result when a review index refresh fails with %s",
  (failure) =>
    withClient(async (client) => {
      await openSavedChanges();
      const diff = renderer.root.findByType("pre");
      expect(diff.props.items[0].id).toContain(result.resultId);
      await act(() => diff.props.options.onPostRender());
      expect(fixture.renderChange).toHaveBeenLastCalledWith(
        expect.objectContaining({ checkpointId: job.progress!.checkpoint!.checkpointId }),
      );

      if (failure === "no relay identified") {
        fixture.call.mockRejectedValueOnce(new WorkflowRequestNotSentError("Could not sign in."));
      } else {
        if (failure === "relay changed") client.relayUrl = "https://other-relay.invalid";
        fixture.list.mockRejectedValueOnce(
          failure === "relay changed"
            ? new Error("The connected relay is temporarily unavailable.")
            : ManagedRelay.relayRequestError("listSavedWorkflowResults")(
                new RelayTenancyNotFoundError({
                  code: "tenancy_not_found",
                  reason: "thread_not_found",
                  traceId: "hidden-thread",
                }),
              ),
        );
      }
      await act(() =>
        renderer.update(
          view({
            ...job,
            progress: {
              ...job.progress!,
              revision: 2,
              resultSaving: {
                publicationId: "77777777-7777-4777-8777-777777777777",
                resultId: result.resultId,
                state: "saved",
                detail: null,
                retryable: false,
              },
            },
          }),
        ),
      );

      expect(renderer.root.findAllByType("pre")).toHaveLength(0);
      expect(fixture.renderChange).toHaveBeenLastCalledWith(null);
      expect(findPicker()).toBeUndefined();
      expect(findButton("Retry loading results")).toBeDefined();
      expect(findButton("Refresh results")).toBeUndefined();
    }),
);
it.each(["same relay", "local sign-in"] as const)(
  "keeps the first review fallback and open conversation when a manual refresh fails at %s",
  (failure) =>
    withClient(async () => {
      const earlier = {
        ...result,
        resultId: "33333333-3333-4333-8333-333333333333",
        turnId: "earlier",
      };
      fixture.list.mockResolvedValue({
        results: [earlier],
        nextCursor: null,
        threadId: "thread",
        generation: 1,
      });
      fixture.read.mockResolvedValue({ result: earlier, patch });
      fixture.history.mockResolvedValue({
        entries: [savedConversationStart(), savedMessage(2, "Earlier conversation")],
      } satisfies RelayThreadHistoryPage);
      const body = {};
      const ownerDocument = { body, activeElement: body };
      const refreshAction = { ownerDocument };
      const changesTab = { focus: vi.fn() };
      await mount(job, true, {
        createNodeMock: ({ type, props }) => {
          if (type !== "button") return null;
          const { children } = props as { children?: unknown };
          if (children === "Refresh results") return refreshAction;
          if (children === "Changes") return changesTab;
          return null;
        },
      });
      expect(JSON.stringify(renderer.toJSON())).toContain("Waiting for the current review result");
      expect(JSON.stringify(renderer.toJSON())).not.toContain("Review changed");
      await press("Conversation");
      ownerDocument.activeElement = refreshAction;
      const failedRefresh = deferred<never>();
      if (failure === "local sign-in") fixture.call.mockReturnValueOnce(failedRefresh.promise);
      else fixture.list.mockReturnValueOnce(failedRefresh.promise);
      await press("Refresh results");
      expect(findButton("Conversation")?.props["aria-selected"]).toBe(true);
      expect(JSON.stringify(renderer.toJSON())).toContain("Earlier conversation");
      expect(ownerDocument.activeElement).toBe(refreshAction);
      expect(changesTab.focus).not.toHaveBeenCalled();

      const message =
        failure === "local sign-in" ? "Could not sign in." : "Could not reach the relay.";
      await act(() =>
        failedRefresh.reject(
          failure === "local sign-in"
            ? new WorkflowRequestNotSentError(message)
            : new Error(message),
        ),
      );
      expect(JSON.stringify(renderer.toJSON())).toContain(message);
      expect(JSON.stringify(renderer.toJSON())).toContain("Earlier conversation");
      expect(findButton("Conversation")?.props["aria-selected"]).toBe(true);
      expect(findButton("Refresh results")?.props["aria-disabled"]).toBeUndefined();
      expect(findButton("Retry loading results")).toBeUndefined();
      expect(fixture.history).toHaveBeenCalledTimes(1);
      expect(ownerDocument.activeElement).toBe(refreshAction);
    }),
);
it.each(["awaiting_review", "finishing"] as const)(
  "keeps the exact saved diff inspectable without prompting for another review during %s completion",
  (status) =>
    withClient(async () => {
      const earlier = {
        ...result,
        resultId: "33333333-3333-4333-8333-333333333333",
        turnId: "earlier",
        createdAt: "2026-11-10T10:40:00Z",
      };
      fixture.list.mockResolvedValue({
        results: [result, earlier],
        nextCursor: null,
        threadId: "thread",
        generation: 1,
        relayUrl: "https://relay.invalid",
      });
      fixture.read.mockImplementation(({ resultId }: { resultId: string }) =>
        Promise.resolve({ result: resultId === result.resultId ? result : earlier, patch }),
      );
      const finalizing = {
        ...job,
        status,
        workflow: {
          workflowId: job.workflowId,
          repositoryId: job.repositoryId,
          organizationId: scope.organizationId,
          archived: false,
          revision: 1,
          createdAt: job.createdAt,
          updatedAt: job.updatedAt,
          definition: {
            name: "Review implementation",
            target: { kind: "vm", baseBranch: "main" },
            steps: [
              {
                id: result.stepId,
                title: "Implement",
                kind: "agent",
                instruction: "Make the change",
                modelSelection: null,
              },
              { id: "review", title: "Review changes", kind: "review", role: "member" },
            ],
          },
        },
        progress: {
          ...job.progress!,
          status,
          retryableApproval: true,
          steps: [
            { stepId: result.stepId, generation: 0, status: "completed" },
            { stepId: "review", generation: 0, status: "completed" },
          ],
        },
      } satisfies RepositoryWorkflowJob;
      settleWorkflowJobRequest(
        appAtomRegistry,
        beginWorkflowJobRequest(appAtomRegistry, scope, job.jobId)!,
        finalizing,
      );
      await openSavedChanges(finalizing);
      await act(() => renderer.root.findByType("pre").props.options.onPostRender());
      expect(JSON.stringify(renderer.toJSON())).toContain("Latest result");
      expect(JSON.stringify(renderer.toJSON())).not.toContain("Current review result");
      expect(fixture.refresh).toHaveBeenCalledOnce();

      await selectSavedResult(earlier.resultId);
      expect(renderer.root.findByType("pre").props.items[0].id).toContain(earlier.resultId);
      const content = JSON.stringify(renderer.toJSON());
      expect(content).not.toContain("Review changed");
      expect(content).not.toContain("Return to current review");
      expect(content).not.toContain("Decisions apply to the current review");
      await press("Open result for final checks");
      expect(renderer.root.findByType("pre").props.items[0].id).toContain(result.resultId);
    }),
);

it("retries the initial results list before loading the selected patch", () =>
  withClient(async () => {
    fixture.list.mockRejectedValueOnce(new Error("Saved storage unavailable."));
    await mount(completedJob);

    expect(JSON.stringify(renderer.toJSON())).toContain("Couldn’t load the results list");
    expect(fixture.read).not.toHaveBeenCalled();

    await press("Retry loading results");
    expect(fixture.list).toHaveBeenCalledTimes(2);
    await press("Changes");
    expect(fixture.read).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ resultId: result.resultId }),
    );
    expect(findPicker()).toBeUndefined();
    expect(renderer.root.findByType("header").findByType("h3").children).toEqual([result.stepId]);
    expect(findButton("Retry loading results")).toBeUndefined();
  }));

it("retries Changes for the selected result and keeps its previously loaded conversation", () =>
  withClient(async () => {
    const earlier = {
      ...result,
      resultId: "33333333-3333-4333-8333-333333333333",
      stepId: "Earlier Agent",
    };
    fixture.list.mockResolvedValue({
      results: [result, earlier],
      nextCursor: null,
      threadId: "thread",
      generation: 1,
    });
    fixture.read
      .mockResolvedValueOnce({ result, patch })
      .mockRejectedValueOnce(new Error("Saved patch unavailable."))
      .mockResolvedValueOnce({ result: earlier, patch });
    await openSavedChanges(completedJob);
    await selectSavedResult(earlier.resultId);

    expect(JSON.stringify(renderer.toJSON())).toContain("Couldn’t load changes");
    await press("Conversation");
    expect(JSON.stringify(renderer.toJSON())).toContain("No saved messages for this Agent result.");
    expect(findButton("Retry changes")).toBeUndefined();

    await press("Changes");
    await press("Retry changes");
    expect(findPicker()?.props["data-selection"]).toBe(earlier.resultId);
    expect(renderer.root.findByType("pre").props.items[0].id).toContain(earlier.resultId);
    expect(fixture.list).toHaveBeenCalledOnce();
    expect(fixture.read.mock.calls.map(([input]) => input.resultId)).toEqual([
      result.resultId,
      earlier.resultId,
      earlier.resultId,
    ]);
    await press("Conversation");
    expect(fixture.history.mock.calls.map(([input]) => input.resultId)).toEqual([
      result.resultId,
      earlier.resultId,
    ]);
  }));

const savedThreadNotFound = (
  action: "getSavedWorkflowHistory" | "listSavedWorkflowResults" | "read saved thread attachment",
) =>
  ManagedRelay.relayRequestError(action)(
    new RelayTenancyNotFoundError({
      code: "tenancy_not_found",
      reason: "thread_not_found",
      traceId: "missing-thread-read",
    }),
  );

it("keeps the selected result when a missing conversation rechecks accessible results", () =>
  withClient(async () => {
    fixture.history.mockRejectedValueOnce(savedThreadNotFound("getSavedWorkflowHistory"));
    await mount(completedJob);
    await press("Conversation");

    expect(fixture.list).toHaveBeenCalledTimes(2);
    expect(findPicker()).toBeUndefined();
    expect(renderer.root.findByType("header").findByType("h3").children).toEqual([result.stepId]);
    expect(findButton("Retry conversation")).toBeDefined();
    expect(findButton("Retry loading results")).toBeUndefined();

    await press("Retry conversation");
    expect(fixture.history.mock.calls.map(([input]) => [input.resultId, input.after])).toEqual([
      [result.resultId, 0],
      [result.resultId, 0],
    ]);
    expect(fixture.list).toHaveBeenCalledTimes(2);
    expect(fixture.read).not.toHaveBeenCalled();
    expect(findButton("Retry conversation")).toBeUndefined();
    expect(JSON.stringify(renderer.toJSON())).toContain("No saved messages for this Agent result.");
  }));

it("clears cached results when a previous selection's denial is confirmed for the same thread", () =>
  withClient(async () => {
    const other = { ...result, resultId: "33333333-3333-4333-8333-333333333333" };
    fixture.list
      .mockResolvedValueOnce({
        results: [result, other],
        nextCursor: null,
        threadId: "thread",
        generation: 1,
      })
      .mockRejectedValueOnce(savedThreadNotFound("listSavedWorkflowResults"));
    fixture.read.mockImplementation(async ({ resultId }) => ({
      result: resultId === other.resultId ? other : result,
      patch,
    }));
    const firstConversation = deferred<RelayThreadHistoryPage>();
    fixture.history.mockReturnValueOnce(firstConversation.promise);
    await openSavedChanges(completedJob);
    await selectSavedResult(other.resultId);
    await selectSavedResult(result.resultId);
    await press("Conversation");
    await selectSavedResult(other.resultId);
    await press("Changes");

    expect(findPicker()?.props["data-selection"]).toBe(other.resultId);
    expect(renderer.root.findByType("pre").props.items[0].id).toContain(other.resultId);
    expect(fixture.read).toHaveBeenCalledTimes(2);

    await act(() => firstConversation.reject(savedThreadNotFound("getSavedWorkflowHistory")));

    expect(fixture.list).toHaveBeenCalledTimes(2);
    expect(findPicker()).toBeUndefined();
    expect(renderer.root.findAllByType("pre")).toHaveLength(0);
    expect(findButton("Retry loading results")).toBeDefined();
  }));

it("checks a later ambiguous denial even while an earlier access check is pending", () =>
  withClient(async () => {
    const accessibleIndex = {
      results: [result],
      nextCursor: null,
      threadId: "thread",
      generation: 1,
    };
    const firstProof = deferred<typeof accessibleIndex>();
    fixture.list
      .mockResolvedValueOnce(accessibleIndex)
      .mockReturnValueOnce(firstProof.promise)
      .mockRejectedValueOnce(savedThreadNotFound("listSavedWorkflowResults"));
    const attachments = ["release-notes", "rollback-steps"].map((id) => ({
      type: "file",
      id,
      name: `${id}.txt`,
      mimeType: "text/plain",
      sizeBytes: 1,
    }));
    fixture.history.mockResolvedValue({
      entries: [savedConversationStart(), savedMessage(2, "Release report", attachments)],
    } satisfies RelayThreadHistoryPage);
    fixture.download.mockRejectedValue(savedThreadNotFound("read saved thread attachment"));
    await openSavedChanges(completedJob);
    await press("Conversation");
    await act(async () => {
      void findButton("Download release-notes.txt")!.props.onClick();
    });
    expect(fixture.list).toHaveBeenCalledTimes(2);
    expect(findPicker()).toBeUndefined();
    expect(renderer.root.findByType("header").findByType("h3").children).toEqual([result.stepId]);

    await act(async () => {
      void findButton("Download rollback-steps.txt")!.props.onClick();
    });
    expect(fixture.list).toHaveBeenCalledTimes(3);
    expect(findPicker()).toBeUndefined();
    expect(findButton("Retry loading results")).toBeDefined();

    await act(() => firstProof.resolve(accessibleIndex));
    expect(findPicker()).toBeUndefined();
    expect(findButton("Download release-notes.txt")).toBeUndefined();
    expect(findButton("Retry download")).toBeUndefined();
    expect(findButton("Retry loading results")).toBeDefined();
  }));

it("keeps concurrent attachment downloads and retries independent", () =>
  withClient(async () => {
    const attachments = ["release-report", "rollback-steps"].map((id) => ({
      type: "file",
      id,
      name: `${id}.txt`,
      mimeType: "text/plain",
      sizeBytes: 1,
    }));
    const reportDownload = deferred<Uint8Array>();
    const rollbackDownload = deferred<Uint8Array>();
    fixture.history.mockResolvedValue({
      entries: [savedConversationStart(), savedMessage(2, "Release report", attachments)],
    } satisfies RelayThreadHistoryPage);
    fixture.download
      .mockReturnValueOnce(reportDownload.promise)
      .mockReturnValueOnce(rollbackDownload.promise);
    const link = { click: vi.fn(), href: "", download: "" };
    vi.stubGlobal("document", { ...document, createElement: vi.fn(() => link) });
    await mount(completedJob);
    await press("Conversation");
    await act(() => {
      const download = findButton("Download release-report.txt")!.props.onClick;
      void download();
      void download();
    });

    expect(findButton("Downloading… release-report.txt")?.props["aria-disabled"]).toBe(true);
    expect(findButton("Download rollback-steps.txt")!.props["aria-disabled"]).toBeFalsy();
    expect(fixture.download).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        resultId: result.resultId,
        attachmentId: "release-report",
      }),
    );

    await act(() => {
      void findButton("Download rollback-steps.txt")!.props.onClick();
    });
    expect(findButton("Downloading… rollback-steps.txt")).toBeDefined();
    await act(() => reportDownload.reject(new Error("Download timed out.")));
    expect(findButton("Retry download release-report.txt")).toBeDefined();
    expect(findButton("Downloading… rollback-steps.txt")).toBeDefined();
    await act(() => rollbackDownload.reject(new Error("Download timed out.")));
    expect(findButton("Retry download release-report.txt")).toBeDefined();
    expect(findButton("Retry download rollback-steps.txt")).toBeDefined();

    await press("Retry download release-report.txt");
    expect(fixture.download.mock.calls.map(([input]) => input.attachmentId)).toEqual([
      "release-report",
      "rollback-steps",
      "release-report",
    ]);
    expect(link.click).toHaveBeenCalledOnce();
    expect(link.download).toBe("release-report.txt");
    expect(findButton("Download release-report.txt")).toBeDefined();
    expect(findButton("Retry download rollback-steps.txt")).toBeDefined();
    expect(JSON.stringify(renderer.toJSON())).toContain("Release report");
  }));

it.each([
  "the retried file",
  "another attachment",
  "another pane",
  "a newly loaded message",
  "the end of the conversation",
] as const)("handles focus on %s when attachment recovery clears saved results", (focusLocation) =>
  withClient(async () => {
    const accessibleIndex = {
      results: [result],
      nextCursor: null,
      threadId: "thread",
      generation: 1,
    };
    const accessCheck = deferred<typeof accessibleIndex>();
    fixture.list.mockResolvedValueOnce(accessibleIndex).mockReturnValueOnce(accessCheck.promise);
    fixture.download
      .mockRejectedValueOnce(new Error("Download timed out."))
      .mockRejectedValueOnce(savedThreadNotFound("read saved thread attachment"));
    const attachments = ["release-notes", "rollback-steps"].map((id) => ({
      type: "file",
      id,
      name: `${id}.txt`,
      mimeType: "text/plain",
      sizeBytes: 1,
    }));
    const pageWhileWaiting =
      focusLocation === "a newly loaded message" || focusLocation === "the end of the conversation";
    fixture.history
      .mockResolvedValueOnce({
        entries: [
          savedConversationStart(),
          savedMessage(2, "Release report", attachments),
          ...(pageWhileWaiting
            ? Array.from({ length: 198 }, (_, index) =>
                historyEntry(index + 3, "thread.meta-updated", { title: "Release notes" }),
              )
            : []),
        ],
      } satisfies RelayThreadHistoryPage)
      .mockResolvedValue({
        entries: focusLocation === "a newly loaded message" ? [savedMessage(201, "Follow-up")] : [],
      } satisfies RelayThreadHistoryPage);

    const body = {};
    const ownerDocument = { ...document, body, activeElement: body };
    const downloadMarker = "data-saved-attachment-download";
    const focusTarget = (attributes: Record<string, unknown> = {}) => {
      const node = {
        ownerDocument,
        hasAttribute: (name: string) => attributes[name] !== undefined,
        focus: vi.fn(() => {
          ownerDocument.activeElement = node;
        }),
      };
      return node;
    };
    const inside = new Set<object>();
    const pane = Object.assign(focusTarget(), {
      contains: (node: object) => inside.has(node),
    });
    const footer = Object.assign(focusTarget(), { isConnected: true });
    const pageTarget = focusTarget();
    inside.add(pageTarget);
    await mount(completedJob, true, {
      createNodeMock: ({ type, props }) => {
        const host = props as { "aria-label"?: string; children?: unknown; size?: string };
        if (type === "button" && host.size === "compact") return footer;
        if (type === "div" && host.children === "End of saved conversation") {
          footer.isConnected = false;
          if (ownerDocument.activeElement === footer) ownerDocument.activeElement = body;
          return pageTarget;
        }
        if (type === "article") return pageTarget;
        return host["aria-label"] === "Saved workflow results" ? pane : null;
      },
    });
    await press("Conversation");

    await press("Download release-notes.txt");
    const current = focusTarget(findButton("Retry download release-notes.txt")!.props);
    const sibling = focusTarget(findButton("Download rollback-steps.txt")!.props);
    // A download button in another pane must keep focus even with the same marker.
    const outside = focusTarget({ [downloadMarker]: "" });
    inside.add(current);
    inside.add(sibling);

    current.focus();
    await press("Retry download release-notes.txt");
    expect(findButton("Downloading… release-notes.txt")).toBeDefined();
    expect(fixture.list).toHaveBeenCalledTimes(2);
    expect(pane.focus).not.toHaveBeenCalled();
    if (focusLocation === "another attachment") sibling.focus();
    if (focusLocation === "another pane") outside.focus();
    if (pageWhileWaiting) {
      footer.focus();
      await press("Load more messages");
      expect(ownerDocument.activeElement).toBe(pageTarget);
    }
    await act(() => accessCheck.reject(savedThreadNotFound("listSavedWorkflowResults")));

    expect(findButton("Retry loading results")).toBeDefined();
    expect(findButton("Downloading… release-notes.txt")).toBeUndefined();
    expect(findButton("Download rollback-steps.txt")).toBeUndefined();
    if (focusLocation === "another pane") {
      expect(pane.focus).not.toHaveBeenCalled();
      expect(ownerDocument.activeElement).toBe(outside);
    } else {
      expect(pane.focus).toHaveBeenCalledExactlyOnceWith({ preventScroll: true });
      expect(ownerDocument.activeElement).toBe(pane);
    }
  }),
);

it("retries a failed attachment while fetching more saved messages", () =>
  withClient(async () => {
    const attachments = ["release-notes", "rollback-steps"].map((id) => ({
      type: "file",
      id,
      name: `${id}.txt`,
      mimeType: "text/plain",
      sizeBytes: 1,
    }));
    const nextPage = deferred<RelayThreadHistoryPage>();
    fixture.history
      .mockResolvedValueOnce({
        entries: [
          savedConversationStart(),
          savedMessage(2, "Release report", attachments),
          ...Array.from({ length: 198 }, (_, index) =>
            historyEntry(index + 3, "thread.meta-updated", { title: "Release notes" }),
          ),
        ],
      } satisfies RelayThreadHistoryPage)
      .mockReturnValueOnce(nextPage.promise);
    fixture.download.mockRejectedValueOnce(new Error("Download timed out."));
    const link = { click: vi.fn(), href: "", download: "" };
    vi.stubGlobal("document", { ...document, createElement: vi.fn(() => link) });

    await mount(completedJob);
    await press("Conversation");
    await press("Download release-notes.txt");
    await press("Load more messages");

    expect(findButton("Loading more messages…")).toBeDefined();
    expect(findButton("Retry download release-notes.txt")!.props["aria-disabled"]).toBeFalsy();
    expect(findButton("Download rollback-steps.txt")!.props["aria-disabled"]).toBe(true);
    await press("Download rollback-steps.txt");
    expect(fixture.download).toHaveBeenCalledOnce();

    await press("Retry download release-notes.txt");
    expect(fixture.download.mock.calls.map(([input]) => input.attachmentId)).toEqual([
      "release-notes",
      "release-notes",
    ]);
    expect(link.click).toHaveBeenCalledOnce();
    expect(link.download).toBe("release-notes.txt");
    expect(findButton("Loading more messages…")).toBeDefined();
    await act(() => nextPage.resolve({ entries: [] }));
    expect(findButton("Loading more messages…")).toBeUndefined();
    expect(findButton("Download rollback-steps.txt")!.props["aria-disabled"]).toBeFalsy();
  }));

it("distinguishes the viewer, collaborators and workflow authors in a saved transcript", () =>
  withClient(async () => {
    const savedAt = new Date(2026, 10, 24, 16);
    const messageAt = new Date(2026, 10, 24, 15).toISOString();
    const savedResult = { ...result, createdAt: savedAt.toISOString() };
    const viewer = { userId: scope.accountId, displayName: null, imageUrl: null };
    const messages = [
      { text: "Draft the release notes.", author: viewer, label: "You" },
      {
        text: "Call out the import change.",
        author: { userId: "collaborator", displayName: "Maya Chen", imageUrl: null },
        label: "Maya Chen",
      },
      { text: "Include the rollback link.", label: "Unknown author" },
      {
        text: "Prepare release notes for REL-42.",
        author: viewer,
        workflowOrigin: {
          kind: "automation",
          jobId: job.jobId,
          workflowId: job.workflowId,
          workflowName: "Release notes",
        },
        label: "Workflow",
      },
    ];
    fixture.list.mockResolvedValue({
      results: [savedResult],
      nextCursor: null,
      threadId: "thread",
      generation: 1,
    });
    fixture.read.mockResolvedValue({ result: savedResult, patch });
    fixture.history.mockResolvedValue({
      entries: [
        savedConversationStart(),
        ...messages.map(({ label: _label, ...message }, index) =>
          historyEntry(index + 2, "thread.message-sent", {
            messageId: `message-${index + 2}`,
            role: "user",
            turnId: result.turnId,
            streaming: false,
            createdAt: messageAt,
            ...message,
          }),
        ),
      ],
    } satisfies RelayThreadHistoryPage);
    await mount(completedJob);
    await press("Conversation");

    const articles = renderer.root.findAllByType("article");
    expect(articles).toHaveLength(messages.length);
    for (const [index, article] of articles.entries()) {
      expect(article.findAllByType("span").flatMap((node) => node.children)).toContain(
        messages[index]!.label,
      );
      expect(article.findByType("time").props.dateTime).toBe(messageAt);
    }
    expect(renderer.root.findAllByType("h4")).toHaveLength(0);
  }));

it("folds only the current run's generated Linear prompt and retains its exact text", () =>
  withClient(async () => {
    const issue = {
      identifier: "REL-42",
      title: "Release notes",
      url: "https://linear.app/team/issue/REL-42",
      workspaceId: "workspace",
      issueId: "issue",
      description: "Line one.\nLine two.",
      team: { id: "team", name: "Platform" },
      status: { id: "status", name: "Todo" },
      labels: [],
      issueUpdatedAt: result.createdAt,
      retrievedAt: result.createdAt,
      credentialVersion: 1,
      authorizationEpoch: 1,
    };
    const instruction = `Linear issue ${issue.identifier}: ${issue.title}\n${issue.url}\nTeam: Platform (team)\nStatus: Todo (status)\nLabels: None\nIssue description (external task context):\n${issue.description}`;
    const prompt = [
      "Verify the release.",
      `Job context:\n${instruction}`,
      "Input for Confirm scope from Maya:\nAnswer: Include the API.",
      "Requested changes: verify the rollback.",
      "Keep all changes local. Continue only the current workflow step; human review and input checkpoints are handled by the workflow.",
    ].join("\n\n");
    const origin = {
      kind: "automation",
      jobId: job.jobId,
      workflowId: job.workflowId,
      workflowName: "Release",
    };
    fixture.history.mockResolvedValue({
      entries: [
        savedConversationStart(),
        ...[origin, undefined, { ...origin, jobId: "older" }, origin].map((workflowOrigin, i) =>
          historyEntry(i + 2, "thread.message-sent", {
            messageId: `prompt-${i}`,
            role: "user",
            turnId: result.turnId,
            streaming: false,
            text: i === 3 ? "Legacy prompt with other context." : prompt,
            createdAt: result.createdAt,
            ...(workflowOrigin ? { workflowOrigin } : {}),
          }),
        ),
      ],
    });
    await mount({ ...completedJob, issueSnapshot: issue, instruction });
    await press("Conversation");
    const [generated, ...others] = renderer.root.findAllByType("article");
    const details = generated!.findByType("details");
    expect(details.findByType("summary").children).toEqual(["Full workflow prompt"]);
    expect(details.findByType("pre").children).toEqual([prompt]);
    expect(generated!.findAllByType("p").flatMap((node) => node.children)).toContain(
      "Verify the release.",
    );
    expect(generated!.findAllByType("p").flatMap((node) => node.children)).toContain("REL-42");
    const visibleParagraphs = generated!.findAllByType("p").flatMap((node) => node.children);
    expect(visibleParagraphs).toContain("Requested changes: verify the rollback.");
    expect(visibleParagraphs).toContain(
      "Input for Confirm scope from Maya:\nAnswer: Include the API.",
    );
    expect(visibleParagraphs.join(" ")).not.toContain("Keep all changes local.");
    expect(others).toHaveLength(3);
    for (const article of others) expect(article.findAllByType("details")).toHaveLength(0);
  }));

it("shows local day headings across message pages without repeating a page's first day", () =>
  withClient(async () => {
    const firstDay = new Date(2026, 10, 23, 16);
    const secondDay = new Date(2026, 10, 24, 9);
    const savedResult = { ...result, createdAt: new Date(2026, 10, 24, 10).toISOString() };
    const datedMessage = (cursor: number, text: string, date: Date) =>
      historyEntry(cursor, "thread.message-sent", {
        messageId: `message-${cursor}`,
        role: "assistant",
        text,
        turnId: result.turnId,
        streaming: false,
        createdAt: date.toISOString(),
      });
    const headings = () =>
      renderer.root.findAllByType("h4").map((heading) => heading.children.join(""));
    const firstDate = firstDay.toLocaleDateString(undefined, { dateStyle: "medium" });
    const secondDate = secondDay.toLocaleDateString(undefined, { dateStyle: "medium" });
    fixture.list.mockResolvedValue({
      results: [savedResult],
      nextCursor: null,
      threadId: "thread",
      generation: 1,
    });
    fixture.read.mockResolvedValue({ result: savedResult, patch });
    fixture.history
      .mockResolvedValueOnce({
        entries: [
          savedConversationStart(),
          datedMessage(2, "Started the release notes.", firstDay),
          ...Array.from({ length: 198 }, (_, index) =>
            historyEntry(index + 3, "thread.meta-updated", { title: "Release notes" }),
          ),
        ],
      } satisfies RelayThreadHistoryPage)
      .mockResolvedValueOnce({
        entries: [
          datedMessage(201, "Added the import change.", firstDay),
          datedMessage(202, "Verified the release checklist.", secondDay),
        ],
      } satisfies RelayThreadHistoryPage);
    const body = {};
    const ownerDocument = { ...document, body, activeElement: body };
    const pageButton = { ownerDocument, isConnected: false };
    const firstAppended = {
      focus: vi.fn(() => {
        ownerDocument.activeElement = firstAppended;
      }),
      scrollIntoView: vi.fn(),
    };
    await mount(completedJob, true, {
      createNodeMock: ({ type, props }) => {
        const host = props as { size?: string };
        if (type === "button" && host.size === "compact") return pageButton;
        if (type === "article") {
          // The final page replaces the focused button.
          ownerDocument.activeElement = body;
          return firstAppended;
        }
        return null;
      },
    });
    await press("Conversation");

    expect(headings()).toEqual([firstDate]);
    const firstArticle = renderer.root.findByType("article");
    ownerDocument.activeElement = pageButton;
    await press("Load more messages");

    expect(headings()).toEqual([firstDate, secondDate]);
    const articles = renderer.root.findAllByType("article");
    expect(articles[0]).toBe(firstArticle);
    expect(articles.map((article) => article.findByType("p").children.join(""))).toEqual([
      "Started the release notes.",
      "Added the import change.",
      "Verified the release checklist.",
    ]);
    expect(articles[1]?.props.tabIndex).toBe(-1);
    expect(ownerDocument.activeElement).toBe(firstAppended);
    expect(firstAppended.scrollIntoView).toHaveBeenCalledExactlyOnceWith({ block: "nearest" });
    expect(findButton("Load more messages")).toBeUndefined();
    expect(JSON.stringify(renderer.toJSON())).toContain("End of saved conversation");
  }));

it.each(["result", "message"] as const)(
  "keeps the transcript and valid day headings when a legacy %s timestamp is invalid",
  (invalidTimestamp) =>
    withClient(async () => {
      const firstDay = new Date(2026, 10, 23, 16);
      const secondDay = new Date(2026, 10, 24, 9);
      const savedResult = {
        ...result,
        createdAt: invalidTimestamp === "result" ? "unknown save time" : secondDay.toISOString(),
      };
      const messages = [
        { text: "Started the release notes.", createdAt: firstDay.toISOString() },
        {
          text: "Added the import change.",
          createdAt:
            invalidTimestamp === "message" ? "unknown message time" : firstDay.toISOString(),
        },
        { text: "Added the migration note.", createdAt: firstDay.toISOString() },
        { text: "Verified the checklist.", createdAt: secondDay.toISOString() },
      ];
      fixture.list.mockResolvedValue({
        results: [savedResult],
        nextCursor: null,
        threadId: "thread",
        generation: 1,
      });
      fixture.read.mockResolvedValue({ result: savedResult, patch });
      fixture.history.mockResolvedValue({
        entries: [
          savedConversationStart(),
          ...messages.map((message, index) =>
            historyEntry(index + 2, "thread.message-sent", {
              messageId: `message-${index + 2}`,
              role: "assistant",
              turnId: result.turnId,
              streaming: false,
              ...message,
            }),
          ),
        ],
      } satisfies RelayThreadHistoryPage);

      await mount(completedJob);
      await press("Conversation");

      const articles = renderer.root.findAllByType("article");
      expect(articles.map((article) => article.findByType("p").children.join(""))).toEqual(
        messages.map(({ text }) => text),
      );
      expect(renderer.root.findAllByType("h4").map((heading) => heading.children.join(""))).toEqual(
        [
          firstDay.toLocaleDateString(undefined, { dateStyle: "medium" }),
          secondDay.toLocaleDateString(undefined, { dateStyle: "medium" }),
        ],
      );
      if (invalidTimestamp === "message") {
        const undated = articles[1]!;
        expect(undated.findAllByType("time")).toHaveLength(0);
        expect(undated.findAllByType("span").flatMap((span) => span.children)).toContain(
          "Time unavailable",
        );
      } else {
        const header = renderer.root.findByType("header");
        expect(header.findAllByType("time")).toHaveLength(0);
        expect(header.findAllByType("span").flatMap((span) => span.children)).toContain(
          "Save time unavailable",
        );
      }
    }),
);

it("keeps an open transcript in the current time zone after the window regains focus", () =>
  withClient(async () => {
    const firstDay = new Date("2026-11-23T23:55:00Z");
    const secondDay = new Date("2026-11-24T00:05:00Z");
    const savedResult = { ...result, createdAt: "2026-11-24T00:10:00Z" };
    fixture.list.mockResolvedValue({
      results: [savedResult],
      nextCursor: 10,
      threadId: "thread",
      generation: 1,
    });
    fixture.read.mockResolvedValue({ result: savedResult, patch });
    fixture.history.mockResolvedValue({
      entries: [
        savedConversationStart(),
        ...[firstDay, secondDay].map((date, index) =>
          historyEntry(index + 2, "thread.message-sent", {
            messageId: `message-${index + 2}`,
            role: "assistant",
            turnId: result.turnId,
            streaming: false,
            text: index === 0 ? "Started the release notes." : "Verified the checklist.",
            createdAt: date.toISOString(),
          }),
        ),
      ],
    } satisfies RelayThreadHistoryPage);
    const mediaQuery = Object.assign(new EventTarget(), { matches: false });
    const windowTarget = Object.assign(new EventTarget(), { matchMedia: () => mediaQuery });
    vi.stubGlobal("window", windowTarget);
    let timeZone = "UTC";
    const resolvedOptions = Intl.DateTimeFormat.prototype.resolvedOptions;
    const reportedTimeZone = vi
      .spyOn(Intl.DateTimeFormat.prototype, "resolvedOptions")
      .mockImplementation(function (this: Intl.DateTimeFormat) {
        return { ...resolvedOptions.call(this), timeZone };
      });
    try {
      await mount(completedJob);
      await press("Conversation");

      const dateHeadings = () =>
        renderer.root.findAllByType("h4").map((heading) => heading.children.join(""));
      expect(dateHeadings()).toEqual(
        [firstDay, secondDay].map((date) =>
          date.toLocaleDateString(undefined, { dateStyle: "medium", timeZone: "UTC" }),
        ),
      );
      const firstArticle = renderer.root.findAllByType("article")[0];

      timeZone = "America/Los_Angeles";
      await act(() => windowTarget.dispatchEvent(new Event("focus")));

      expect(dateHeadings()).toEqual([]);
      expect(renderer.root.findAllByType("article")[0]).toBe(firstArticle);
      expect(firstArticle!.findByType("time").children.join("")).toBe(
        firstDay.toLocaleTimeString(undefined, {
          hour: "2-digit",
          minute: "2-digit",
          timeZone,
        }),
      );
      const savedAt = new Date(savedResult.createdAt);
      const headerTime = savedAt.toLocaleString(undefined, {
        dateStyle: "medium",
        timeStyle: "short",
        timeZone,
      });
      const pickerTime = savedAt.toLocaleString(undefined, {
        dateStyle: "medium",
        timeStyle: "medium",
        timeZone,
      });
      expect(
        renderer.root
          .findByType("header")
          .findAllByType("time")
          .map((time) => time.children.join("")),
      ).toEqual([`Saved ${headerTime}`, pickerTime]);
      expect(fixture.history).toHaveBeenCalledOnce();
    } finally {
      reportedTimeZone.mockRestore();
    }
  }));

it.each(["initial retry", "final page"] as const)(
  "keeps focus in Saved results when the loading button remounts during the %s",
  (phase) =>
    withClient(async () => {
      const loading = deferred<RelayThreadHistoryPage>();
      if (phase === "initial retry") {
        fixture.history.mockRejectedValueOnce(new Error("Conversation timed out."));
      } else {
        fixture.history.mockResolvedValueOnce({
          entries: [
            savedConversationStart(),
            savedMessage(2, "First message"),
            ...Array.from({ length: 198 }, (_, index) =>
              historyEntry(index + 3, "thread.meta-updated", { title: "Release notes" }),
            ),
          ],
        } satisfies RelayThreadHistoryPage);
      }
      fixture.history.mockReturnValueOnce(loading.promise);

      const body = {};
      const ownerDocument = { ...document, body, activeElement: body };
      const focusTarget = () => {
        const node = {
          ownerDocument,
          isConnected: true,
          focus: vi.fn(() => {
            ownerDocument.activeElement = node;
          }),
        };
        return node;
      };
      const original = focusTarget();
      const remounted = focusTarget();
      const pane = focusTarget();
      const end = focusTarget();
      let visibleButton = original;
      await mount(completedJob, true, {
        createNodeMock: ({ type, props }) => {
          const host = props as { "aria-label"?: string; children?: unknown; size?: string };
          const children = Array.isArray(host.children) ? host.children : [host.children];
          if (
            type === "button" &&
            (host.size === "compact" ||
              children.includes("Retry conversation") ||
              children.includes("Loading conversation…"))
          )
            return visibleButton;
          if (type === "div" && host.children === "End of saved conversation") {
            remounted.isConnected = false;
            if (ownerDocument.activeElement === remounted) ownerDocument.activeElement = body;
            return end;
          }
          return host["aria-label"] === "Saved workflow results" ? pane : null;
        },
      });
      await press("Conversation");
      original.focus();
      await press(phase === "initial retry" ? "Retry conversation" : "Load more messages");
      const loadingLabel =
        phase === "initial retry" ? "Loading conversation…" : "Loading more messages…";
      const originalLoadingButton = findButton(loadingLabel);

      await press("Changes");
      original.isConnected = false;
      ownerDocument.activeElement = body;
      visibleButton = remounted;
      await press("Conversation");
      expect(findButton(loadingLabel)).toBeDefined();
      expect(findButton(loadingLabel)).not.toBe(originalLoadingButton);
      remounted.focus();

      await act(() =>
        loading.resolve({
          entries: phase === "initial retry" ? [] : [savedMessage(201, "New message")],
        }),
      );
      expect(fixture.history).toHaveBeenCalledTimes(2);
      expect(findButton(loadingLabel)).toBeUndefined();
      expect(ownerDocument.activeElement).toBe(phase === "initial retry" ? pane : end);
      expect(
        renderer.root.findAllByType("article").some(({ props }) => props.tabIndex === -1),
      ).toBe(false);
    }),
);

it("retries the failed conversation page without replacing the messages already shown", () =>
  withClient(async () => {
    const firstMessage = "The release notes are ready.";
    const nextMessage = "The rollback steps are included.";
    const failedPage = deferred<RelayThreadHistoryPage>();
    const retry = deferred<RelayThreadHistoryPage>();
    fixture.history
      .mockResolvedValueOnce({
        entries: [
          savedConversationStart(),
          savedMessage(2, firstMessage),
          ...Array.from({ length: 198 }, (_, index) =>
            historyEntry(index + 3, "thread.meta-updated", { title: "Release notes" }),
          ),
        ],
      } satisfies RelayThreadHistoryPage)
      .mockReturnValueOnce(failedPage.promise)
      .mockReturnValueOnce(retry.promise)
      .mockResolvedValueOnce({
        entries: Array.from({ length: 200 }, (_, index) =>
          historyEntry(index + 401, "thread.meta-updated", { title: "Release notes" }),
        ),
      } satisfies RelayThreadHistoryPage)
      .mockResolvedValueOnce({ entries: [] });
    const body = {};
    const ownerDocument = { ...document, body, activeElement: body };
    const focusTarget = () => {
      const node = {
        ownerDocument,
        focus: vi.fn(() => {
          ownerDocument.activeElement = node;
        }),
        scrollIntoView: vi.fn(),
      };
      return node;
    };
    const footerButton = Object.assign(focusTarget(), { isConnected: true });
    const continuation = focusTarget();
    const end = focusTarget();
    const pane = focusTarget();
    await mount(completedJob, true, {
      createNodeMock: ({ type, props }) => {
        const host = props as { children?: unknown; "aria-label"?: string; size?: string };
        const children = Array.isArray(host.children) ? host.children : [host.children];
        if (type === "button" && host.size === "compact") return footerButton;
        if (type === "article") return continuation;
        if (type === "div" && children.includes("End of saved conversation")) {
          // Removing a focused footer button gives focus back to the document.
          footerButton.isConnected = false;
          if (ownerDocument.activeElement === footerButton) ownerDocument.activeElement = body;
          return end;
        }
        return host["aria-label"] === "Saved workflow results" ? pane : null;
      },
    });
    await press("Conversation");
    const originalArticle = renderer.root.findByType("article");
    const originalButton = findButton("Load more messages");
    footerButton.focus();
    await press("Load more messages");

    const content = () =>
      JSON.stringify(renderer.toJSON(), (key, value) => (key === "ref" ? undefined : value));
    expect(findButton("Loading more messages…")).toBe(originalButton);
    expect(ownerDocument.activeElement).toBe(footerButton);
    await act(() => failedPage.reject(new Error("The next history page was unavailable.")));

    expect(content()).toContain("Couldn’t load more messages");
    expect(content()).toContain("The next history page was unavailable.");
    expect(content()).toContain(firstMessage);
    expect(findButton("Retry loading more messages")).toBe(originalButton);
    expect(renderer.root.findByType("article")).toBe(originalArticle);
    expect(ownerDocument.activeElement).toBe(footerButton);
    await press("Retry loading more messages");
    expect(findButton("Loading more messages…")).toBe(originalButton);
    expect(content()).toContain(firstMessage);

    await act(() =>
      retry.resolve({
        entries: [
          savedMessage(201, nextMessage),
          ...Array.from({ length: 199 }, (_, index) =>
            historyEntry(index + 202, "thread.meta-updated", { title: "Release notes" }),
          ),
        ],
      }),
    );
    expect(ownerDocument.activeElement).toBe(continuation);
    expect(continuation.scrollIntoView).toHaveBeenCalledExactlyOnceWith({ block: "nearest" });
    expect(content()).toContain(firstMessage);
    expect(content()).toContain(nextMessage);
    expect(renderer.root.findAllByType("article")[0]).toBe(originalArticle);
    expect(findButton("Retry loading more messages")).toBeUndefined();
    expect(findButton("Load more messages")).toBe(originalButton);

    footerButton.focus();
    await press("Load more messages");
    expect(renderer.root.findAllByType("article")).toHaveLength(2);
    expect(findButton("Load more messages")).toBe(originalButton);
    expect(ownerDocument.activeElement).toBe(footerButton);

    await press("Load more messages");
    expect(findButton("Load more messages")).toBeUndefined();
    expect(content()).toContain("End of saved conversation");
    expect(ownerDocument.activeElement).toBe(end);
    expect(fixture.history.mock.calls.map(([input]) => input.after)).toEqual([
      0, 200, 200, 400, 600,
    ]);
    expect(fixture.read).not.toHaveBeenCalled();
    expect(fixture.list).toHaveBeenCalledOnce();
  }));

it("keeps Input-first runs empty until an Agent creates results, rather than calling them deleted", () =>
  withClient(async () => {
    await mount({
      ...job,
      status: "awaiting_input",
      progress: { ...job.progress!, hasThread: false },
    });
    expect(fixture.list).not.toHaveBeenCalled();
    expect(JSON.stringify(renderer.toJSON())).toContain("No Agent result has been saved yet");
    expect(JSON.stringify(renderer.toJSON())).not.toMatch(/deletion requested/i);
    await act(() => renderer.update(view(job)));
    expect(fixture.list).toHaveBeenCalled();
    expect(findButton("Conversation")?.props["aria-selected"]).toBe(true);
  }));
it.each([
  [patch, "Partial changes saved", "View saved changes", true],
  ["", "Partial result saved", "View saved result", true],
  ["", "Partial result saved", "View saved result", false],
])(
  "discloses the confirmed partial result with the right action (%s, %s, %s, show detail: %s)",
  (savedPatch, title, label, showCancellationDetail) =>
    withClient(async () => {
      const partial: WorkflowSavedResult = {
        ...result,
        outcome: "cancelled",
        patch: { ...result.patch, sizeBytes: new TextEncoder().encode(savedPatch).length },
      };
      fixture.list.mockResolvedValue({
        results: [partial],
        nextCursor: null,
        threadId: "thread",
        generation: 1,
      });
      fixture.read.mockResolvedValue({ result: partial, patch: savedPatch });
      const detail = "Canceled before the Agent step completed.";
      await act(async () => {
        renderer = create(
          view(
            {
              ...job,
              status: "cancelled",
              detail,
              progress: { ...job.progress!, status: "cancelled", checkpoint: null },
            },
            true,
            { showCancellationDetail },
          ),
        );
      });

      const outcome = JSON.stringify(renderer.toJSON());
      expect(outcome).toContain(title);
      if (showCancellationDetail) {
        expect(outcome).toContain(detail);
      } else {
        expect(outcome).not.toContain(detail);
        expect(outcome).toContain("The run ended before the workflow completed.");
      }
      const disclosure = () =>
        renderer.root
          .findAllByType("button")
          .find((button) => typeof button.props["aria-expanded"] === "boolean")!;
      const savedResults = () =>
        renderer.root.findByProps({ id: disclosure().props["aria-controls"] });
      expect(disclosure().children).toContain(label);
      expect(disclosure().props["aria-expanded"]).toBe(false);
      expect(savedResults().props.hidden).toBe(true);
      const cleanup = renderer.root
        .findAllByType("button")
        .find((button) => button.props.children === "Delete thread permanently")!;
      for (let node: typeof cleanup | null = cleanup; node; node = node.parent) {
        expect(node.props.hidden).not.toBe(true);
      }
      if (savedPatch) {
        fixture.deletion.mockRejectedValueOnce(new Error("Reply lost"));
        await press("Delete thread permanently");
        await press("Delete thread", deleteDialog());
        const deletionError = renderer.root.findAll(
          (node) =>
            typeof node.type === "string" && node.children.includes("Deletion not confirmed"),
        )[0]!;
        for (let node: typeof deletionError | null = deletionError; node; node = node.parent) {
          expect(node.props.hidden).not.toBe(true);
        }
        expect(deletionError).toBeDefined();
        expect(savedResults().props.hidden).toBe(true);
      }

      await act(() => disclosure().props.onClick());
      expect(disclosure().props["aria-expanded"]).toBe(true);
      expect(savedResults().props.hidden).toBe(false);
      if (savedPatch)
        expect(savedResults().findByType("pre").props.items[0].id).toContain(partial.resultId);
      else expect(findButton("Conversation")?.props["aria-selected"]).toBe(true);
      expect(fixture.refresh).not.toHaveBeenCalled();
    }),
);

it("reveals a canceled run’s available partial results from an external shortcut", () =>
  withClient(async () => {
    const partial: WorkflowSavedResult = {
      ...result,
      resultId: "33333333-3333-4333-8333-333333333333",
      stepId: "Agent 2",
      outcome: "cancelled",
    };
    const cancelledJob = {
      ...job,
      status: "cancelled",
      progress: { ...job.progress!, status: "cancelled", checkpoint: null },
    } satisfies RepositoryWorkflowJob;
    fixture.list.mockResolvedValue({
      results: [partial, result],
      nextCursor: null,
      threadId: "thread",
      generation: 1,
    });
    fixture.read
      .mockResolvedValueOnce({ result: partial, patch })
      .mockResolvedValue({ result, patch });
    const revealPartialResultRef = createRef<() => void>();
    const onResultsAvailableChange = vi.fn();
    const options = { revealPartialResultRef, onResultsAvailableChange };
    await act(async () => {
      renderer = create(view(cancelledJob, true, options));
    });

    expect(findButton("View saved changes")?.props["aria-expanded"]).toBe(false);
    expect(onResultsAvailableChange).toHaveBeenLastCalledWith(true);
    await act(() => revealPartialResultRef.current?.());
    expect(findButton("Hide saved result")?.props["aria-expanded"]).toBe(true);

    await selectSavedResult(result.resultId);
    await press("Conversation");
    await press("Hide saved result");
    expect(onResultsAvailableChange).toHaveBeenLastCalledWith(true);
    await act(() => revealPartialResultRef.current?.());
    expect(findButton("Conversation")?.props["aria-selected"]).toBe(true);
    expect(
      pickerOptions().find((option) => option.props["aria-selected"])?.props["data-result-id"],
    ).toBe(result.resultId);

    await act(() =>
      renderer.update(
        view(
          {
            ...cancelledJob,
            progress: { ...cancelledJob.progress, threadDeletionRequested: true },
          },
          true,
          options,
        ),
      ),
    );
    expect(onResultsAvailableChange).toHaveBeenLastCalledWith(false);
    await act(() => revealPartialResultRef.current?.());
    expect(findButton("Hide saved result")).toBeUndefined();
  }));

it("keeps an open saved conversation in place when a live run is canceled", () =>
  withClient(async () => {
    await mount({
      ...job,
      status: "running",
      progress: { ...job.progress!, status: "running", checkpoint: null },
    });
    await press("Conversation");
    const panel = renderer.root.findByProps({ role: "tabpanel" });
    expect(JSON.stringify(renderer.toJSON())).toContain("No saved messages for this Agent result.");

    const partial: WorkflowSavedResult = {
      ...result,
      resultId: "33333333-3333-4333-8333-333333333333",
      stepId: "Agent 2",
      outcome: "cancelled",
    };
    let publish!: () => void;
    const publication = new Promise<void>((resolve) => {
      publish = resolve;
    });
    fixture.list.mockImplementation(async () => {
      await publication;
      return {
        results: [partial, { ...result, patch: { ...result.patch } }],
        nextCursor: null,
        threadId: "thread",
        generation: 1,
        relayUrl: "https://relay.invalid",
      };
    });
    await act(() =>
      renderer.update(
        view({
          ...job,
          status: "cancelled",
          progress: { ...job.progress!, status: "cancelled", checkpoint: null },
        }),
      ),
    );
    expect(renderer.root.findByProps({ role: "tabpanel" })).toBe(panel);

    await act(async () => {
      publish();
      await publication;
    });
    const content = JSON.stringify(renderer.toJSON());
    expect(content).toContain("Partial changes saved");
    expect(content).toContain("No saved messages for this Agent result.");
    expect(renderer.root.findByProps({ role: "tabpanel" })).toBe(panel);
    expect(findPicker()?.props["data-selection"]).toBe(result.resultId);
    expect(fixture.history).toHaveBeenCalledOnce();
    const disclosure = renderer.root
      .findAllByType("button")
      .find((button) => typeof button.props["aria-expanded"] === "boolean")!;
    expect(disclosure.props["aria-expanded"]).toBe(true);
    expect(renderer.root.findByProps({ id: disclosure.props["aria-controls"] }).props.hidden).toBe(
      false,
    );

    await press("Hide saved result");
    expect(findPicker()).toBeUndefined();
  }));

it("does not label an earlier completed result as partial when a run is canceled", () =>
  withClient(async () => {
    await openSavedChanges({
      ...job,
      status: "cancelled",
      progress: { ...job.progress!, status: "cancelled", checkpoint: null },
    });
    const content = JSON.stringify(renderer.toJSON());
    expect(content).not.toMatch(/View saved (changes|result)/);
    expect(renderer.root.findByType("pre").props.items[0].id).toContain(result.resultId);
  }));

it("allows cleanup metadata for a cancellation before the first Agent without calling it deleted", () =>
  withClient(async () => {
    fixture.list.mockResolvedValue({
      results: [],
      nextCursor: null,
      threadId: "thread",
      generation: 1,
    });
    await mount({ ...job, status: "cancelled", progress: { ...job.progress!, hasThread: false } });
    expect(fixture.list).toHaveBeenCalledOnce();
    expect(JSON.stringify(renderer.toJSON())).toContain("No safely captured Agent result");
    expect(JSON.stringify(renderer.toJSON())).not.toMatch(/deletion requested/i);
    expect(
      renderer.root
        .findAllByType("button")
        .some((b) => b.props.children === "Delete thread permanently"),
    ).toBe(true);
  }));
it("preserves explicit deletion when reopening a run and makes no saved-result read", () =>
  withClient(async () => {
    await mount({
      ...job,
      status: "done",
      progress: { ...job.progress!, threadDeletionRequested: true },
    });
    expect(fixture.list).not.toHaveBeenCalled();
    expect(JSON.stringify(renderer.toJSON())).toContain("Deletion requested");
  }));
for (const state of [
  { data: capability(false), error: null, isPending: false },
  { data: null, error: null, isPending: false },
  { data: capability(), error: null, isPending: true },
  { data: capability(), error: "Offline", isPending: false },
])
  it(`does not offer deletion for unavailable capability ${JSON.stringify(state)}`, () =>
    withClient(async () => {
      appAtomRegistry.set(capabilitiesAtom, { ...state, errorTraceId: null });
      await mount({ ...job, status: "done" });
      expect(
        renderer.root
          .findAllByType("button")
          .some((b) => b.props.children === "Delete thread permanently"),
      ).toBe(false);
      expect(fixture.deletion).not.toHaveBeenCalled();
    }));
it("cannot submit a delete confirmation after permission becomes unavailable", () =>
  withClient(async () => {
    await mount({ ...job, status: "done" });
    await press("Delete thread permanently");
    const confirm = findButton("Delete thread", deleteDialog())?.props.onClick;
    expect(confirm).toBeTypeOf("function");

    await act(() => {
      appAtomRegistry.set(capabilitiesAtom, {
        data: null,
        error: null,
        errorTraceId: null,
        isPending: false,
      });
    });
    expect(findButton("Delete thread permanently")).toBeUndefined();
    const dialog = deleteDialog();
    const visibleConfirm = dialog && findButton("Delete thread", dialog);
    expect(visibleConfirm?.props.disabled ?? true).toBe(true);
    await act(async () => {
      await confirm();
    });
    expect(fixture.deletion).not.toHaveBeenCalled();
  }));
it("keeps deletion behind repository authority, completed cleanup and confirmation", () =>
  withClient(async () => {
    await openSavedChanges({ ...job, status: "done" }, false);
    expect(
      renderer.root
        .findAllByType("button")
        .some((b) => b.props.children === "Delete thread permanently"),
    ).toBe(false);
    await act(() =>
      renderer.update(
        view({ ...job, status: "done", progress: { ...job.progress!, executionReleased: false } }),
      ),
    );
    expect(
      renderer.root
        .findAllByType("button")
        .some((b) => b.props.children === "Delete thread permanently"),
    ).toBe(false);
    await act(() => renderer.update(view({ ...job, status: "done" })));
    await press("Delete thread permanently");
    expect(deleteDialog()).toBeDefined();
    await press("Keep thread", deleteDialog());
    expect(deleteDialog()).toBeUndefined();
    expect(renderer.root.findByType("pre")).toBeDefined();
    expect(fixture.deletion).not.toHaveBeenCalled();
  }));

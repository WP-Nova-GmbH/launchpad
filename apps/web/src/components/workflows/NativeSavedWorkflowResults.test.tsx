import { act, createElement, type ComponentType } from "react";
import { create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { OrchestrationEvent, ThreadId, type ChatAttachment } from "@t3tools/contracts";
import type { RepositoryWorkflowJob } from "@t3tools/contracts/workflows";

const fixture = vi.hoisted(() => ({
  list: vi.fn(),
  history: vi.fn(),
  download: vi.fn(),
  share: vi.fn(),
  remove: vi.fn(),
  refresh: vi.fn(),
  target: vi.fn(),
  capabilities: { data: { permanentDelete: true }, error: null, isPending: false },
}));

vi.mock("../../../../mobile/node_modules/react/index.js", async () => vi.importActual("react"));
vi.mock("../../../../mobile/node_modules/react-native/index.js", () => ({
  View: "section",
  ScrollView: "div",
  Pressable: "button",
  Platform: { OS: "ios" },
  Alert: {
    alert: (_title: string, _message: string, buttons: { onPress(): void }[]) =>
      buttons[1]!.onPress(),
  },
}));
vi.mock("../../../../mobile/node_modules/@effect/atom-react", () => ({
  useAtomValue: () => fixture.capabilities,
}));
vi.mock("../../../../mobile/src/state/atom-registry", () => ({
  appAtomRegistry: { get: () => fixture.capabilities },
}));
vi.mock("../../../../mobile/src/state/threads", () => ({
  threadVmControls: { capabilitiesAtom: "capabilities" },
}));
vi.mock("../../../../mobile/src/components/AppText", () => ({ AppText: "span" }));
vi.mock("../../../../mobile/src/components/SegmentedControl", () => ({
  SegmentedControl: "select",
}));
vi.mock("../../../../mobile/src/features/settings/components/SettingsActionRow", () => ({
  SettingsActionRow: "button",
}));
vi.mock("../../../../mobile/src/features/threads/SavedConversationMessage", () => ({
  SavedConversationMessage: ({
    message,
    onDownload,
  }: {
    message: { text: string; attachments?: ReadonlyArray<ChatAttachment> };
    onDownload: (file: ChatAttachment) => Promise<void>;
  }) =>
    createElement(
      "article",
      null,
      message.text,
      message.attachments?.map((file) =>
        createElement("button", { key: file.id, onClick: () => void onDownload(file) }, file.name),
      ),
    ),
}));
vi.mock("../../../../mobile/src/features/review/useNativeReviewDiffBridge", () => ({
  useNativeReviewDiffBridge: () => ({}),
}));
vi.mock("../../../../mobile/src/features/diffs/nativeReviewDiffSurface", () => ({
  resolveNativeReviewDiffView: () => null,
}));
vi.mock(
  "../../../../mobile/src/features/settings/appearance/AppearancePreferencesProvider",
  () => ({ useAppearancePreferences: () => ({}) }),
);
vi.mock("../../../../mobile/src/features/settings/appearance/useAppearanceCodeSurface", () => ({
  useAppearanceCodeSurface: () => ({ nativeReviewDiffStyle: {} }),
}));
vi.mock("../../../../mobile/src/lib/attachmentDownload", () => ({
  shareAttachmentBytes: fixture.share,
}));
vi.mock("../../../../mobile/src/lib/uuid", () => ({ uuidv4: () => "delete-intent" }));

const { SavedWorkflowResults } = await vi.importActual<{
  SavedWorkflowResults: ComponentType<Record<string, unknown>>;
}>("../../../../mobile/src/features/settings/SavedWorkflowResults");

const result = {
  resultId: "result",
  stepId: "agent",
  turnId: "turn",
  turnCount: 1,
  outcome: "completed",
  createdAt: "2026-11-10T11:00:00Z",
  checkpointRef: "ref",
  baselineCommitId: "base",
  commitId: "commit",
  treeId: "tree",
  patch: { artifactId: "patch", sha256: "a".repeat(64), sizeBytes: 0 },
};
const job: RepositoryWorkflowJob = {
  jobId: "job",
  repositoryId: "repo",
  workflowId: "workflow",
  instruction: "run",
  createdAt: result.createdAt,
  updatedAt: result.createdAt,
  detail: null,
  runtime: { kind: "vm", threadId: ThreadId.make("thread") },
  status: "done",
  progress: {
    threadId: ThreadId.make("thread"),
    revision: 1,
    status: "done",
    detail: null,
    checkpoint: null,
    hasThread: true,
    executionReleased: true,
  },
  workflow: null,
};
const testClient = (reply: (data: unknown) => typeof Effect.void) => ({
  relayUrl: "relay",
  listSavedWorkflowResults: (input: unknown) => reply(fixture.list(input)),
  getSavedWorkflowHistory: (input: unknown) => reply(fixture.history(input)),
  downloadSavedWorkflowAttachment: (input: unknown) => reply(fixture.download(input)),
  readSavedWorkflowResult: () => reply({ result, patch: "" }),
  permanentlyDeleteThread: (input: unknown) => reply(fixture.remove(input)),
});
const call = (operation: (relay: ReturnType<typeof testClient>, token: string) => unknown) => {
  let response: unknown;
  operation(
    testClient((data) => {
      response = data;
      return Effect.void;
    }),
    "token",
  );
  return Promise.resolve(response);
};
const decodeEvent = Schema.decodeUnknownSync(OrchestrationEvent);
function entry(cursor: number, attachments?: ReadonlyArray<ChatAttachment>) {
  const created = cursor === 1;
  return {
    cursor,
    environmentId: "vm",
    event: decodeEvent({
      type: created ? "thread.created" : "thread.message-sent",
      payload: {
        threadId: "thread",
        createdAt: result.createdAt,
        updatedAt: result.createdAt,
        ...(created
          ? {
              projectId: "project",
              title: "job",
              modelSelection: { instanceId: "codex", model: "sol" },
              branch: null,
              worktreePath: null,
            }
          : {
              messageId: `message-${cursor}`,
              role: "assistant",
              text: `Update ${cursor}`,
              turnId: "turn",
              streaming: false,
              ...(attachments && { attachments }),
            }),
      },
      sequence: cursor,
      eventId: `event-${cursor}`,
      aggregateKind: "thread",
      aggregateId: "thread",
      occurredAt: result.createdAt,
      commandId: null,
      causationEventId: null,
      correlationId: null,
      metadata: {},
    }),
  };
}
let renderer: ReactTestRenderer;
const view = (current: RepositoryWorkflowJob) =>
  createElement(SavedWorkflowResults, {
    job: current,
    scope: { accountId: "admin", repositoryId: "repo", organizationId: "org" },
    call,
    refresh: fixture.refresh,
    canConfigure: true,
    inspectReviewVisit: null,
    focused: true,
    onCurrentTargetChange: fixture.target,
    reviewViewport: { scroll: { current: null }, check: { current: null } },
  });
async function mount(current = job) {
  await act(() => {
    renderer = create(view(current));
  });
}
async function changeTab(tab: string) {
  await act(() => renderer.root.findByType("select").props.onSelect(tab));
}
function deferred<A>() {
  let resolve!: (value: A) => void;
  const promise = new Promise<A>((accept) => {
    resolve = accept;
  });
  return { promise, resolve };
}
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.resetAllMocks();
  fixture.list.mockReturnValue({
    relayUrl: "relay",
    threadId: "thread",
    generation: 1,
    nextCursor: null,
    results: [result],
  });
  fixture.history.mockReturnValue({ entries: [] });
  fixture.refresh.mockResolvedValue(undefined);
});
afterEach(async () => {
  if (renderer) await act(() => renderer.unmount());
  vi.unstubAllGlobals();
});
it("allows a current first Input before an Agent creates the VM thread", async () => {
  await mount({
    ...job,
    status: "awaiting_input",
    progress: {
      ...job.progress!,
      status: "awaiting_input",
      hasThread: false,
      checkpoint: {
        kind: "input",
        stepId: "ask",
        generation: 0,
        checkpointId: "first",
        question: "Which branch?",
        role: "member",
      },
    },
  });
  expect(fixture.list).not.toHaveBeenCalled();
  expect(fixture.target).toHaveBeenLastCalledWith(true);
});
it("reads the completed Agent's messages when the next Agent is already running", async () => {
  const page = { relayUrl: "relay", threadId: "thread", generation: 1, nextCursor: null };
  const first: RepositoryWorkflowJob = {
    ...job,
    status: "running",
    progress: { ...job.progress!, status: "running", stepId: "agent-1" },
  };
  fixture.list.mockReturnValue({ ...page, results: [] });
  await mount(first);
  expect(renderer.root.findAllByType("article")).toHaveLength(0);
  fixture.history.mockReturnValue({ entries: [entry(1), entry(2)] });
  fixture.list.mockReturnValue({ ...page, results: [result] });
  await act(() =>
    renderer.update(view({ ...first, progress: { ...first.progress!, stepId: "agent-2" } })),
  );
  expect(renderer.root.findByType("article").children).toEqual(["Update 2"]);
});
it.each(["following the run", "opening the cached result"])(
  "only labels a result current at Input after the refreshed list confirms it when %s",
  async (selection) => {
    const second = { ...result, resultId: "second", stepId: "agent-2" };
    const page = { relayUrl: "relay", threadId: "thread", generation: 1, nextCursor: null };
    const running: RepositoryWorkflowJob = {
      ...job,
      status: "running",
      progress: { ...job.progress!, status: "running", stepId: second.stepId },
    };
    await mount(running);
    const pending = deferred<void>();
    const unavailable = pending.promise.then(() => {
      throw new Error("List unavailable");
    });
    fixture.list.mockReturnValue(unavailable);
    await act(() =>
      renderer.update(
        view({
          ...running,
          status: "awaiting_input",
          progress: {
            ...running.progress!,
            status: "awaiting_input",
            stepId: "ask",
            checkpoint: {
              kind: "input",
              stepId: "ask",
              checkpointId: "ask",
              generation: 0,
              question: "Which branch?",
              role: "member",
            },
          },
        }),
      ),
    );
    const content = () => JSON.stringify(renderer.toJSON());
    expect(content()).toContain("Previously saved result");
    expect(content()).not.toContain("Latest result");
    expect(content()).not.toContain(" / Current");
    expect(fixture.target).toHaveBeenLastCalledWith(false);
    if (selection === "opening the cached result") {
      const cached = renderer.root
        .findAllByType("button")
        .find((button) => button.props.accessibilityState?.selected)!;
      await act(() => cached.props.onPress());
    }

    await act(() => pending.resolve());
    expect(content()).toContain("Could not read saved results.");
    expect(content()).not.toContain(" / Current");
    fixture.list.mockReturnValue({ ...page, results: [second, result] });
    await act(() => renderer.root.findByProps({ label: "Retry" }).props.onPress());
    if (selection === "opening the cached result") {
      expect(content()).toContain("Earlier result");
      expect(fixture.target).toHaveBeenLastCalledWith(false);
      await act(() =>
        renderer.root.findByProps({ label: "Return to current result" }).props.onPress(),
      );
    }
    expect(content()).toContain("Latest result");
    expect(content()).not.toContain("Previously saved result");
    const selected = renderer.root
      .findAllByType("button")
      .find((button) => button.props.accessibilityState?.selected);
    expect(selected?.findAllByType("span").map((span) => span.children.join(""))).toEqual([
      "agent-2",
      expect.stringContaining(" / Current"),
    ]);
    expect(fixture.target).toHaveBeenLastCalledWith(true);
  },
);
it("keeps the second conversation page when inspecting changes and returning", async () => {
  fixture.history.mockImplementation(({ after }: { after: number }) => ({
    entries: after ? [entry(201)] : Array.from({ length: 200 }, (_, i) => entry(i + 1)),
  }));
  await mount();
  await act(() => renderer.root.findByProps({ label: "Load more" }).props.onPress());
  await changeTab("changes");
  await changeTab("conversation");
  expect(fixture.history.mock.calls.map(([request]) => request.after)).toEqual([0, 200]);
  expect(renderer.root.findAllByType("article").at(-1)?.children).toEqual(["Update 201"]);
});
it("adds older results to the picker if tabs change while the page is loading", async () => {
  const older = { ...result, resultId: "older", stepId: "First Agent" };
  const page = deferred<{ results: (typeof result)[]; nextCursor: null }>();
  fixture.list.mockImplementation(({ before }: { before?: number }) =>
    before === 20
      ? page.promise
      : { relayUrl: "relay", threadId: "thread", generation: 1, results: [result], nextCursor: 20 },
  );
  await mount();
  await act(() => renderer.root.findByProps({ label: "Load older results" }).props.onPress());
  await changeTab("changes");
  expect(renderer.root.findByProps({ label: "Load older results" }).props.disabled).toBe(true);
  await act(async () => {
    page.resolve({ results: [older], nextCursor: null });
    await page.promise;
  });
  expect(renderer.root.findAllByProps({ label: "Load older results" })).toHaveLength(0);
  expect(JSON.stringify(renderer.toJSON())).toContain("First Agent");
});
it.each([
  { move: "switching to Changes", share: true },
  { move: "selecting another result", share: false },
])(
  "honors the attachment's selected result after $move during a download",
  async ({ move, share }) => {
    const file = {
      type: "file",
      id: "notes",
      name: "notes.txt",
      mimeType: "text/plain",
      sizeBytes: 1,
    } as const;
    const download = deferred<Uint8Array>();
    fixture.list.mockReturnValue({
      relayUrl: "relay",
      threadId: "thread",
      generation: 1,
      results: [result, { ...result, resultId: "older", stepId: "First Agent" }],
      nextCursor: null,
    });
    fixture.history.mockReturnValue({ entries: [entry(1), entry(2, [file])] });
    fixture.download.mockReturnValue(download.promise);
    await mount();
    await act(() => renderer.root.findByProps({ children: file.name }).props.onClick());
    if (move === "switching to Changes") {
      await changeTab("changes");
    } else {
      const older = renderer.root
        .findAllByType("button")
        .find((button) => button.props.accessibilityState?.selected === false)!;
      await act(() => older.props.onPress());
    }
    const bytes = Uint8Array.of(65);
    await act(async () => {
      download.resolve(bytes);
      await download.promise;
    });
    if (share)
      expect(fixture.share).toHaveBeenCalledWith({
        bytes,
        attachment: file,
        signal: expect.objectContaining({ aborted: false }),
      });
    else expect(fixture.share).not.toHaveBeenCalled();
  },
);
it("applies deletion confirmed while the user is inspecting another tab", async () => {
  const deletion = deferred<void>();
  fixture.remove.mockReturnValue(deletion.promise);
  await mount();
  const more = renderer.root
    .findAllByType("button")
    .find((b) => b.props.accessibilityState?.expanded === false)!;
  await act(() => more.props.onPress());
  await act(() =>
    renderer.root.findByProps({ label: "Delete thread permanently" }).props.onPress(),
  );
  expect(fixture.remove).toHaveBeenCalledTimes(1);
  await changeTab("changes");
  await act(async () => {
    deletion.resolve();
    await deletion.promise;
  });
  expect(fixture.refresh).toHaveBeenCalledTimes(1);
  expect(renderer.root.findAllByType("select")).toHaveLength(0);
  expect(JSON.stringify(renderer.toJSON())).toContain("Thread deletion requested");
});

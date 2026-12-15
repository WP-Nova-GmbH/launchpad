import { act, createElement, type PropsWithChildren } from "react";
import { create, type ReactTestInstance, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import type { Board } from "@t3tools/contracts/boards";
import { RelayRepositoryId } from "@t3tools/contracts/relay";
import {
  setWorkflowResponseDraft,
  setWorkflowSessionAccount,
  updateWorkflowDrafts,
  workflowSessionKey,
} from "@t3tools/client-runtime/relay/workflow-session";
import {
  boardEditorAtom,
  boardEditorKey,
  intakeFormOf,
  openBoardEditor,
  openIntakeEditor,
  setBoardEditorAccount,
  updateBoardEditors,
  updateBoardIntakeEditors,
} from "@t3tools/client-runtime/relay/board";
import { appAtomRegistry, AppAtomRegistryProvider } from "../../rpc/atomRegistry";
import { WorkflowWindowCloseGuard } from "./WorkflowWindowCloseGuard";

vi.mock("../ui/alert-dialog", () => {
  const part = ({ children }: PropsWithChildren) => <div>{children}</div>;
  return {
    AlertDialog: ({ open, children }: PropsWithChildren<{ open: boolean }>) =>
      open ? <section aria-label="Close window confirmation">{children}</section> : null,
    AlertDialogPopup: part,
    AlertDialogHeader: part,
    AlertDialogTitle: part,
    AlertDialogDescription: part,
    AlertDialogFooter: ({ children }: PropsWithChildren) => <footer>{children}</footer>,
  };
});
vi.mock("../ui/button", () => ({
  Button: (props: Record<string, unknown>) => createElement("button", props),
}));

const scope = {
  accountId: "account",
  organizationId: "org",
  repositoryId: RelayRepositoryId.make("repo"),
};
const editKey = boardEditorKey(scope);
const board: Board = {
  baseBranch: null,
  landingStageId: "todo",
  stages: [
    { stageId: "todo", name: "Todo", description: "", steps: [], routes: [], defaultRoute: null },
  ],
  intake: null,
  boardId: "board",
  organizationId: scope.organizationId,
  repositoryId: scope.repositoryId,
  revision: 1,
  copiedFromRepositoryId: null,
  createdAt: "2026-12-04T09:00:00.000Z",
  updatedAt: "2026-12-04T09:00:00.000Z",
};
const opened = openBoardEditor(undefined, board);
const edit = { ...opened, draft: { ...opened.draft, baseBranch: "release" } };

type CloseListener = (action?: "close" | "quit") => void;

let renderer: ReactTestRenderer | undefined;
let closeBlocked: CloseListener | undefined;
const confirmWindowClose = vi.fn<(decision?: "keep-open" | "quit") => Promise<void>>();
const setUnsavedWorkflowWork = vi.fn();
const confirm = vi.fn();

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  setWorkflowSessionAccount(appAtomRegistry, scope.accountId);
  setBoardEditorAccount(appAtomRegistry, scope.accountId);
  confirmWindowClose.mockReset();
  confirmWindowClose.mockResolvedValue(undefined);
  setUnsavedWorkflowWork.mockReset();
  confirm.mockReset();
});

afterEach(async () => {
  await act(() => renderer?.unmount());
  renderer = undefined;
  setWorkflowSessionAccount(appAtomRegistry, null);
  setBoardEditorAccount(appAtomRegistry, null);
  closeBlocked = undefined;
  vi.unstubAllGlobals();
});

async function mount(desktop = false) {
  const browserWindow = Object.assign(new EventTarget(), {
    confirm,
    desktopBridge: desktop
      ? {
          confirmWindowClose,
          setUnsavedWorkflowWork,
          onWindowCloseBlocked: (listener: CloseListener) => {
            closeBlocked = listener;
            return () => {
              closeBlocked = undefined;
            };
          },
        }
      : undefined,
  });
  vi.stubGlobal("window", browserWindow);
  await act(() => {
    renderer = create(
      <AppAtomRegistryProvider>
        <WorkflowWindowCloseGuard />
      </AppAtomRegistryProvider>,
    );
  });
  return browserWindow;
}

function addEdit() {
  updateBoardEditors(appAtomRegistry, scope.accountId, (editors) => ({
    ...editors,
    [editKey]: edit,
  }));
}

function dialog() {
  return renderer!.root.findAllByProps({ "aria-label": "Close window confirmation" })[0];
}

function content(node: ReactTestInstance): string {
  return node.children
    .map((child) => (typeof child === "string" ? child : content(child)))
    .join(" ");
}

async function click(label: string) {
  const button = dialog()!
    .findAllByType("button")
    .find((node) => content(node) === label)!;
  await act(() => button.props.onClick());
}

it.each([false, true])(
  "vetoes dirty non-close unloads without opening a dialog (desktop=%s)",
  async (desktop) => {
    const browserWindow = await mount(desktop);
    const cleanUnload = new Event("beforeunload", { cancelable: true });
    await act(() => browserWindow.dispatchEvent(cleanUnload));
    expect(cleanUnload.defaultPrevented).toBe(false);

    await act(() => addEdit());
    const dirtyUnload = new Event("beforeunload", { cancelable: true });
    await act(() => browserWindow.dispatchEvent(dirtyUnload));

    expect(dirtyUnload.defaultPrevented).toBe(true);
    expect(dialog()).toBeUndefined();
    expect(confirm).not.toHaveBeenCalled();
    expect(confirmWindowClose).not.toHaveBeenCalled();
  },
);

it("lists unsaved edits and keeps them when the user stays open", async () => {
  addEdit();
  await mount(true);
  expect(dialog()).toBeUndefined();

  await act(() => closeBlocked!());
  expect(content(dialog()!)).toContain("Close window with unsaved edits?");
  expect(content(dialog()!)).toContain("Unsaved board edits");

  await click("Keep window open");

  expect(dialog()).toBeUndefined();
  expect(appAtomRegistry.get(boardEditorAtom).editors[editKey]).toBe(edit);
  expect(confirmWindowClose).not.toHaveBeenCalled();

  await act(() => closeBlocked!());
  expect(content(dialog()!)).toContain("Unsaved board edits");
});

it("protects unsaved intake settings and lists them", async () => {
  const intake = openIntakeEditor(undefined, intakeFormOf(board, "grant"));
  const browserWindow = await mount(true);
  await act(() =>
    updateBoardIntakeEditors(appAtomRegistry, scope.accountId, () => ({
      [editKey]: { ...intake, draft: { ...intake.draft, teamId: "team" } },
    })),
  );
  const unload = new Event("beforeunload", { cancelable: true });
  browserWindow.dispatchEvent(unload);
  expect(unload.defaultPrevented).toBe(true);
  expect(setUnsavedWorkflowWork).toHaveBeenLastCalledWith(true);

  await act(() => closeBlocked!());
  expect(content(dialog()!)).toContain("Close window with unsaved edits?");
  expect(content(dialog()!)).toContain("Unsaved Linear intake settings");
});

it("keeps the same unsaved work when the user declines Quit and confirms Quit separately", async () => {
  await mount(true);
  expect(setUnsavedWorkflowWork).toHaveBeenLastCalledWith(false);
  await act(() => addEdit());
  expect(setUnsavedWorkflowWork).toHaveBeenLastCalledWith(true);

  await act(() => closeBlocked!("quit"));
  expect(content(dialog()!)).toContain("Quit Launchpad with unsaved edits?");
  await click("Keep window open");
  expect(confirmWindowClose).toHaveBeenLastCalledWith("keep-open");
  expect(appAtomRegistry.get(boardEditorAtom).editors[editKey]).toBe(edit);

  await act(() => closeBlocked!("quit"));
  await click("Quit Launchpad");
  expect(confirmWindowClose).toHaveBeenLastCalledWith("quit");
});

it("shows an unsent checkpoint response without exposing its text", async () => {
  const draftResponse = "Please change the private deployment note.";
  setWorkflowResponseDraft(appAtomRegistry, scope, "run", "checkpoint", draftResponse, {
    workflowName: "Triage Linear issues",
    stepTitle: "Review changes",
    kind: "review",
  });
  await mount(true);
  await act(() => closeBlocked!());

  const details = content(dialog()!);
  expect(details).toContain("Close window with an unsent response?");
  expect(details).toContain("Review feedback");
  expect(details).toContain("Review changes in Triage Linear issues");
  expect(details).not.toContain(draftResponse);
  expect(confirmWindowClose).not.toHaveBeenCalled();
});

it("lets the window close after a durable response receipt and protects a replacement draft", async () => {
  const jobKey = workflowSessionKey(scope, "run");
  const context = {
    workflowName: "Publish weekly updates",
    stepTitle: "Choose a date",
    kind: "input",
  } as const;
  const response = "2026-12-01";
  setWorkflowResponseDraft(appAtomRegistry, scope, "run", "checkpoint", response, context);
  const browserWindow = await mount(true);
  await act(() => closeBlocked!());
  expect(content(dialog()!)).toContain("Close window with an unsent response?");

  await act(() => {
    updateWorkflowDrafts(appAtomRegistry, scope.accountId, (state) => ({
      ...state,
      submitted: {
        [jobKey]: {
          checkpoint: {
            checkpointId: "checkpoint",
            operation: "input",
            userId: scope.accountId,
            text: response,
            acceptedPendingResponseId: "durable-response",
          },
        },
      },
    }));
  });

  const acknowledgedUnload = new Event("beforeunload", { cancelable: true });
  browserWindow.dispatchEvent(acknowledgedUnload);
  expect(acknowledgedUnload.defaultPrevented).toBe(false);
  expect(content(dialog()!)).toContain("Your workflow work is up to date.");

  await act(() => {
    setWorkflowResponseDraft(appAtomRegistry, scope, "run", "checkpoint", "2026-12-02", context);
  });
  const editedUnload = new Event("beforeunload", { cancelable: true });
  browserWindow.dispatchEvent(editedUnload);
  expect(editedUnload.defaultPrevented).toBe(true);
  expect(content(dialog()!)).toContain("Input answer");
  expect(confirmWindowClose).not.toHaveBeenCalled();
});

it("keeps drafts and offers an exit from the dialog if native close fails", async () => {
  addEdit();
  confirmWindowClose.mockRejectedValueOnce(new Error("Close request expired"));
  await mount(true);
  await act(() => closeBlocked!());

  await click("Close window");

  expect(content(dialog()!.findByType("footer"))).toContain("Could not close the window");
  await click("Keep window open");
  expect(dialog()).toBeUndefined();
  expect(appAtomRegistry.get(boardEditorAtom).editors[editKey]).toBe(edit);
});

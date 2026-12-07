import {
  EnvironmentId,
  ProjectId,
  type ThreadVmStartFrom,
  type VcsListRefsInput,
  type VcsRef,
} from "@t3tools/contracts";
import { act, type PropsWithChildren } from "react";
import { create, type ReactTestInstance, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

const fixture = vi.hoisted(() => ({
  listFiles: vi.fn(),
  refs: [] as VcsRef[],
}));

vi.mock("../../state/use-atom-command", () => ({ useAtomCommand: () => fixture.listFiles }));
vi.mock("../../state/threads", () => ({
  threadVmControls: { listMoveEnvironmentFiles: "listMoveEnvironmentFiles" },
}));
vi.mock("../../state/thread-move-submissions", () => ({
  vmEnvironmentFileMemory: { read: async () => [], write: async () => {} },
}));
vi.mock("../../state/queries", () => ({ useDebouncedValue: <A,>(value: A) => value }));
vi.mock("../../state/vcs", () => ({
  vcsEnvironment: { listRefs: (target: { input: VcsListRefsInput }) => target.input },
}));
vi.mock("../../state/query", () => ({
  useEnvironmentQuery: (input: VcsListRefsInput | null) => ({
    data: input
      ? { refs: fixture.refs.filter((ref) => ref.name.includes(input.query ?? "")) }
      : null,
    error: null,
  }),
}));
vi.mock("../ui/dialog", () => {
  const Pass = ({ children }: PropsWithChildren) => <>{children}</>;
  return {
    Dialog: Pass,
    DialogPopup: Pass,
    DialogHeader: Pass,
    DialogTitle: Pass,
    DialogDescription: Pass,
  };
});
vi.mock("../ui/select", () => {
  const Pass = ({ children }: PropsWithChildren) => <>{children}</>;
  return {
    Select: Pass,
    SelectTrigger: Pass,
    SelectValue: Pass,
    SelectPopup: () => null,
    SelectItem: () => null,
  };
});
vi.mock("../ui/radio-group", () => ({
  RadioGroup: ({ children }: PropsWithChildren) => <div role="radiogroup">{children}</div>,
  Radio: () => null,
}));

import { RadioGroup } from "../ui/radio-group";
import { NewPrivateVmDialog } from "./NewPrivateVmDialog";

const checkoutKey = "a".repeat(64);
const remoteRef = (branch: string, isDefault = false): VcsRef => ({
  name: `origin/${branch}`,
  isRemote: true,
  remoteName: "origin",
  current: false,
  isDefault,
  worktreePath: null,
});

let renderer: ReactTestRenderer | undefined;
const textOf = (node: ReactTestInstance): string =>
  node.children.map((child) => (typeof child === "string" ? child : textOf(child))).join("");
const button = (label: string) =>
  renderer!.root.findAllByType("button").find((node) => textOf(node) === label)!;
const choose = (group: number, value: string) =>
  act(async () => renderer!.root.findAllByType(RadioGroup)[group]!.props.onValueChange(value));
const typeName = (value: string) =>
  act(async () =>
    renderer!.root
      .findAllByType("input")[0]!
      .props.onChange({ target: { value }, currentTarget: { value }, nativeEvent: {} }),
  );
const status = () => renderer!.root.findAllByProps({ role: "status" }).map(textOf);

async function openDialog(initialStartFrom?: ThreadVmStartFrom) {
  const onConfirm = vi.fn();
  await act(async () => {
    renderer = create(
      <NewPrivateVmDialog
        environmentId={EnvironmentId.make("env")}
        target={{ projectId: ProjectId.make("project") }}
        cwd="/repo"
        sourceLabel="Laptop"
        localBranch="feature/local"
        uncommittedChanges={3}
        initialStartFrom={initialStartFrom}
        onCancel={() => {}}
        onConfirm={onConfirm}
      />,
    );
  });
  return onConfirm;
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  fixture.refs = [remoteRef("main", true), remoteRef("fix/existing")];
  fixture.listFiles.mockResolvedValue({ _tag: "Success", value: { files: [], checkoutKey } });
});
afterEach(() => {
  act(() => renderer?.unmount());
  renderer = undefined;
  vi.unstubAllGlobals();
});

it("waits for a start choice when there are no .env files to pick", async () => {
  const onConfirm = await openDialog();
  expect(onConfirm).not.toHaveBeenCalled();

  await choose(0, "new");
  expect(renderer!.root.findAllByType("input")[0]!.props.value).toMatch(/^t3code\/[0-9a-f]{8}$/);
  await typeName("fix/relay-timeout");
  await act(async () => button("Use private VM").props.onClick());
  expect(onConfirm).toHaveBeenLastCalledWith(
    { files: [], checkoutKey },
    { remoteBranch: "main", newBranch: "fix/relay-timeout" },
  );

  await choose(0, "local");
  await act(async () => button("Use private VM").props.onClick());
  expect(onConfirm).toHaveBeenLastCalledWith({ files: [], checkoutKey }, undefined);
});

it.each([
  ["fix/existing", "origin/fix/existing already exists. Pick it under An existing branch."],
  ["fix..x", "Enter a valid Git branch name."],
])("blocks a new branch named %j", async (name, reason) => {
  const onConfirm = await openDialog();
  await choose(0, "new");
  await typeName(name);
  expect(status()).toContain(reason);
  expect(button("Use private VM").props.disabled).toBe(true);
  await act(async () => button("Use private VM").props.onClick());
  expect(onConfirm).not.toHaveBeenCalled();
});

it("works on a pushed branch and shows that choice when reopened", async () => {
  const onConfirm = await openDialog();
  await choose(0, "existing");
  expect(button("Use private VM").props.disabled).toBe(true);
  await choose(1, "fix/existing");
  await act(async () => button("Use private VM").props.onClick());
  const startFrom = onConfirm.mock.lastCall![1];
  expect(startFrom).toEqual({ remoteBranch: "fix/existing" });

  act(() => renderer!.unmount());
  const reopened = await openDialog(startFrom);
  await act(async () => button("Use private VM").props.onClick());
  expect(reopened).toHaveBeenLastCalledWith({ files: [], checkoutKey }, startFrom);
});

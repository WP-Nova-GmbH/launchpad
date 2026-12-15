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
  lookupFailure: false,
}));

vi.mock("../../state/use-atom-command", () => ({ useAtomCommand: () => fixture.listFiles }));
vi.mock("../../state/threads", () => ({
  threadVmControls: { listMoveEnvironmentFiles: "listMoveEnvironmentFiles" },
}));
vi.mock("../../state/thread-move-submissions", () => ({
  vmEnvironmentFileMemory: { read: async () => [], write: async () => {} },
}));
vi.mock("../../state/queries", async (original) => ({
  ...(await original<typeof import("../../state/queries")>()),
  useDebouncedValue: <A,>(value: A) => value,
}));
vi.mock("../../state/vcs", async () => {
  const { dedupeRemoteBranchesWithLocalMatches } = await import("@t3tools/shared/git");
  const { Atom, AsyncResult } = await import("effect/unstable/reactivity");
  const Cause = await import("effect/Cause");
  return {
    vcsEnvironment: {
      listRefs: ({ input }: { input: VcsListRefsInput }) => {
        if (input.query === "feature" && fixture.lookupFailure)
          return Atom.make(AsyncResult.failure(Cause.fail(new Error("Offline"))));
        const refs = input.includeMatchingRemoteRefs
          ? fixture.refs
          : dedupeRemoteBranchesWithLocalMatches(fixture.refs);
        const matches = refs.filter((ref) => ref.isRemote && ref.name.includes(input.query ?? ""));
        const cursor = input.cursor ?? 0;
        const end = cursor + (input.limit ?? 100);
        return Atom.make(
          AsyncResult.success({
            refs: matches.slice(cursor, end),
            totalCount: matches.length,
            nextCursor: end < matches.length ? end : null,
            isRepo: true,
            hasPrimaryRemote: true,
          }),
        );
      },
    },
  };
});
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

const repository = { remoteName: "origin", canonicalKey: "github.com/test/project" };

async function openDialog(
  initialStartFrom?: ThreadVmStartFrom,
  binding: typeof repository | null = repository,
  selectedFiles: readonly string[] = [],
) {
  const onConfirm = vi.fn();
  await act(async () => {
    renderer = create(
      <NewPrivateVmDialog
        environmentId={EnvironmentId.make("env")}
        target={{ projectId: ProjectId.make("project") }}
        cwd="/repo"
        repository={binding}
        initialSelection={{ files: selectedFiles, checkoutKey }}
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
  fixture.lookupFailure = false;
  fixture.refs = [remoteRef("main", true), remoteRef("fix/existing")];
  fixture.listFiles.mockResolvedValue({ _tag: "Success", value: { files: [], checkoutKey } });
});

it.each([true, false])("offers a local main's pushed ref with newer branch=%s", async (other) => {
  const local = { ...remoteRef("main"), name: "main", isRemote: false, current: true };
  fixture.refs = [local, ...(other ? [remoteRef("feature")] : []), remoteRef("main", true)];
  const onConfirm = await openDialog();
  await choose(0, "new");
  await typeName("fix/issue");
  await act(async () => button("Use private VM").props.onClick());
  expect(onConfirm).toHaveBeenLastCalledWith(
    { files: [], checkoutKey },
    { remoteBranch: "main", newBranch: "fix/issue", repository },
  );
  await typeName("main");
  expect(status()).toContain("origin/main already exists. Pick it under An existing branch.");
  await choose(0, "existing");
  await typeName("main");
  expect(textOf(renderer!.root.findAllByType(RadioGroup)[1]!)).toContain("origin/main");
});

it("blocks a new branch when its name cannot be checked", async () => {
  fixture.lookupFailure = true;
  const onConfirm = await openDialog();
  await choose(0, "new");
  await typeName("feature");
  expect(status()).toContain("Could not check the branch name. Try again.");
  await act(async () => button("Use private VM").props.onClick());
  expect(onConfirm).not.toHaveBeenCalled();
});

it("ignores similar names and an exact match on a different remote", async () => {
  fixture.refs.push({ ...remoteRef("fix"), name: "fork/fix", remoteName: "fork" });
  const onConfirm = await openDialog();
  await choose(0, "new");
  await typeName("fix");
  await act(async () => button("Use private VM").props.onClick());
  expect(onConfirm).toHaveBeenLastCalledWith(
    { files: [], checkoutKey },
    { remoteBranch: "main", newBranch: "fix", repository },
  );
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
    { remoteBranch: "main", newBranch: "fix/relay-timeout", repository },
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
  expect(startFrom).toEqual({ remoteBranch: "fix/existing", repository });

  act(() => renderer!.unmount());
  const reopened = await openDialog(startFrom);
  await act(async () => button("Use private VM").props.onClick());
  expect(reopened).toHaveBeenLastCalledWith({ files: [], checkoutKey }, startFrom);
});

it("uses the project remote on later pages and allows stale tracking refs to be checked at launch", async () => {
  const upstream = { ...repository, remoteName: "upstream" };
  const pushed = (name: string, isDefault = false) => ({
    ...remoteRef(name, isDefault),
    name: `upstream/${name}`,
    remoteName: "upstream",
  });
  fixture.refs = [
    remoteRef("main", true),
    ...Array.from({ length: 205 }, (_, i) => remoteRef(`upstream/topic-${i}`)),
    pushed("release", true),
    ...Array.from({ length: 205 }, (_, i) => pushed(`topic-${i}`)),
    pushed("topic"),
  ];
  const onConfirm = await openDialog(undefined, upstream);
  await choose(0, "new");
  await typeName("topic");
  expect(status()).toContain("upstream/topic already exists. Pick it under An existing branch.");
  expect(button("Use private VM").props.disabled).toBe(true);
  await act(async () => button("Check on remote at launch").props.onClick());
  await act(async () => button("Use private VM").props.onClick());
  expect(onConfirm).toHaveBeenLastCalledWith(
    { files: [], checkoutKey },
    {
      repository: upstream,
      remoteBranch: "release",
      newBranch: "topic",
    },
  );
  await typeName("topic-2");
  expect(button("Use private VM").props.disabled).toBe(true);
  await choose(0, "existing");
  await typeName("topic");
  const matches = renderer!.root.findAllByType(RadioGroup)[1]!.findAllByType("label").map(textOf);
  expect(matches[0]).toBe("upstream/topic");
  await typeName("release");
  expect(textOf(renderer!.root.findAllByType(RadioGroup)[1]!)).toBe("upstream/release");
  await choose(1, "release");
  await act(async () => button("Use private VM").props.onClick());
  expect(onConfirm).toHaveBeenLastCalledWith(
    { files: [], checkoutKey },
    {
      repository: upstream,
      remoteBranch: "release",
    },
  );
});

it("keeps the selected files when reopening a conflicting branch and choosing a new name", async () => {
  const first = { repository, remoteBranch: "main", newBranch: "fix/existing" };
  fixture.listFiles.mockResolvedValue({
    _tag: "Success",
    value: { files: [".env", ".env.local"], checkoutKey },
  });
  const onConfirm = await openDialog(first, repository, [".env.local"]);
  expect(button("Use private VM").props.disabled).toBe(true);
  await typeName("fix/corrected");
  await act(async () => button("Use private VM").props.onClick());
  expect(onConfirm).toHaveBeenLastCalledWith(
    { files: [".env.local"], checkoutKey },
    { ...first, newBranch: "fix/corrected" },
  );
});

it("keeps local checkout available on an older source without offering branch starts", async () => {
  const onConfirm = await openDialog(undefined, null);
  expect(textOf(renderer!.root.findAllByType(RadioGroup)[0]!)).not.toContain("A new branch");
  await act(async () => button("Use private VM").props.onClick());
  expect(onConfirm).toHaveBeenLastCalledWith({ files: [], checkoutKey }, undefined);
});

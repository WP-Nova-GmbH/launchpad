import type { VcsRef } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  defaultBaseBranch,
  initialPrivateVmStart,
  matchesPrivateVmRepository,
  privateVmStartBranch,
  privateVmStartLabel,
  remoteBranchNames,
  resolvePrivateVmStart,
  type PrivateVmStartRemote,
} from "./PrivateVmStartFrom.logic";

const remoteRef = (remoteName: string, branch: string, isDefault = false): VcsRef => ({
  name: `${remoteName}/${branch}`,
  isRemote: true,
  remoteName,
  current: false,
  isDefault,
  worktreePath: null,
});

const repository = { canonicalKey: "github.com/test/repo", remoteName: "origin" };
const ready = (
  newBranchTaken: boolean | null = false,
): Extract<PrivateVmStartRemote, { kind: "ready" }> => ({
  kind: "ready",
  repository,
  defaultBase: "main",
  newBranchTaken,
});

describe("remote branches", () => {
  const refs = [
    remoteRef("fork", "experiment"),
    remoteRef("origin", "fix/relay-timeout"),
    remoteRef("origin", "main", true),
  ];

  it("lists only the branches of the selected remote", () => {
    expect(remoteBranchNames(refs, "fork")).toEqual(["experiment"]);
    expect(remoteBranchNames(refs, "origin")).toEqual(["fix/relay-timeout", "main"]);
  });

  it("requires reselection after either part of a remote binding changes", () => {
    const start = { remoteBranch: "main", repository };
    expect(matchesPrivateVmRepository(start, repository)).toBe(true);
    expect(matchesPrivateVmRepository(start, { ...repository, remoteName: "upstream" })).toBe(
      false,
    );
    expect(
      matchesPrivateVmRepository(start, { ...repository, canonicalKey: "github.com/test/fork" }),
    ).toBe(false);
    expect(matchesPrivateVmRepository({ remoteBranch: "main" }, repository)).toBe(false);
    expect(matchesPrivateVmRepository(start, null)).toBe(false);
  });

  it("starts new branches from the remote's default branch", () => {
    expect(defaultBaseBranch(refs, "origin")).toBe("main");
    expect(defaultBaseBranch([remoteRef("upstream", "trunk")], "upstream")).toBe("trunk");
    expect(defaultBaseBranch([], "origin")).toBeNull();
  });
});

describe("resolvePrivateVmStart", () => {
  it("restores each stored choice", () => {
    const suggested = "t3code/1a2b3c4d";
    expect(initialPrivateVmStart(undefined, suggested)).toMatchObject({
      choice: "local",
      newBranch: suggested,
    });
    expect(
      initialPrivateVmStart({ remoteBranch: "main", newBranch: "fix/a" }, suggested),
    ).toMatchObject({ choice: "new", newBranch: "fix/a", base: "main" });
    expect(initialPrivateVmStart({ remoteBranch: "fix/b" }, suggested)).toMatchObject({
      choice: "existing",
      newBranch: suggested,
      existing: "fix/b",
    });
  });

  it("starts from the local checkout without waiting for branches", () => {
    const local = initialPrivateVmStart(undefined, "t3code/1a2b3c4d");
    expect(resolvePrivateVmStart(local, { kind: "loading" })).toEqual({
      startFrom: undefined,
      blockedReason: null,
    });
  });

  it("starts a new branch from the default base unless another is chosen", () => {
    const state = initialPrivateVmStart({ remoteBranch: "main", newBranch: " fix/a " }, "");
    expect(resolvePrivateVmStart({ ...state, base: null }, ready())).toEqual({
      startFrom: { remoteBranch: "main", newBranch: "fix/a", repository },
      blockedReason: null,
    });
    expect(resolvePrivateVmStart({ ...state, base: "release" }, ready())).toEqual({
      startFrom: { remoteBranch: "release", newBranch: "fix/a", repository },
      blockedReason: null,
    });
  });

  it.each([
    ["", ready(), "Enter a name for the new branch."],
    ["fix..a", ready(), "Enter a valid Git branch name."],
    ["-fix", ready(), "Enter a valid Git branch name."],
    ["fix a", ready(), "Enter a valid Git branch name."],
    ["fix/a", ready(null), "Checking the branch name…"],
    ["fix/a", ready(true), "origin/fix/a already exists. Pick it under An existing branch."],
    ["fix/a", { kind: "loading" }, "Looking for pushed branches…"],
    ["fix/a", { kind: "unavailable", reason: "No remote." }, "No remote."],
  ] as const)("blocks the new branch %j with a reason", (name, remote, reason) => {
    const state = initialPrivateVmStart({ remoteBranch: "main", newBranch: name }, "");
    expect(resolvePrivateVmStart(state, remote)).toEqual({ blockedReason: reason });
  });

  it("blocks a new branch with no base to start from", () => {
    const state = initialPrivateVmStart({ remoteBranch: "main", newBranch: "fix/a" }, "");
    expect(
      resolvePrivateVmStart({ ...state, base: null }, { ...ready(), defaultBase: null }),
    ).toEqual({ blockedReason: "Choose a branch to start from." });
  });

  it("works on an existing branch once one is picked", () => {
    const state = initialPrivateVmStart({ remoteBranch: "fix/b" }, "t3code/1a2b3c4d");
    expect(resolvePrivateVmStart(state, ready())).toEqual({
      startFrom: { remoteBranch: "fix/b", repository },
      blockedReason: null,
    });
    expect(resolvePrivateVmStart({ ...state, existing: null }, ready())).toEqual({
      blockedReason: "Choose a branch to work on.",
    });
  });
});

it("names the branch a private VM starts on", () => {
  const newBranch = { remoteBranch: "main", newBranch: "fix/relay-timeout" };
  const existing = { remoteBranch: "fix/existing" };
  expect(privateVmStartBranch(undefined)).toBeUndefined();
  expect(privateVmStartBranch(newBranch)).toBe("fix/relay-timeout");
  expect(privateVmStartBranch(existing)).toBe("fix/existing");
  expect(privateVmStartLabel(newBranch)).toBe("New branch fix/relay-timeout from main");
  expect(privateVmStartLabel({ ...newBranch, repository })).toBe(
    "New branch fix/relay-timeout from origin/main",
  );
  expect(privateVmStartLabel(existing)).toBe("Branch fix/existing");
});

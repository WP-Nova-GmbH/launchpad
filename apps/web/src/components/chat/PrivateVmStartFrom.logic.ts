import { ThreadVmStartBranch, type ThreadVmStartFrom, type VcsRef } from "@t3tools/contracts";
import * as Schema from "effect/Schema";

export type PrivateVmStartChoice = "local" | "new" | "existing";
export type PrivateVmRepository = NonNullable<ThreadVmStartFrom["repository"]>;

export interface PrivateVmStartState {
  readonly choice: PrivateVmStartChoice;
  readonly newBranch: string;
  readonly base: string | null;
  readonly existing: string | null;
}

type NameCheck = boolean | null | "failed";

export type PrivateVmStartRemote =
  | { readonly kind: "loading" }
  | { readonly kind: "unavailable"; readonly reason: string }
  | {
      readonly kind: "ready";
      readonly repository: PrivateVmRepository;
      readonly defaultBase: string | null;
      readonly newBranchTaken: NameCheck;
    };

export type PrivateVmStartResolution =
  | { readonly startFrom: ThreadVmStartFrom | undefined; readonly blockedReason: null }
  | { readonly blockedReason: string };

export const isBranchName = Schema.is(ThreadVmStartBranch);

export function initialPrivateVmStart(
  startFrom: ThreadVmStartFrom | undefined,
  suggestedName: string,
): PrivateVmStartState {
  if (!startFrom) return { choice: "local", newBranch: suggestedName, base: null, existing: null };
  if (startFrom.newBranch !== undefined) {
    return {
      choice: "new",
      newBranch: startFrom.newBranch,
      base: startFrom.remoteBranch,
      existing: null,
    };
  }
  return {
    choice: "existing",
    newBranch: suggestedName,
    base: null,
    existing: startFrom.remoteBranch,
  };
}

export function matchesPrivateVmRepository(
  start: ThreadVmStartFrom,
  repository: PrivateVmRepository | null,
): boolean {
  return (
    repository !== null &&
    start.repository?.canonicalKey === repository.canonicalKey &&
    start.repository.remoteName === repository.remoteName
  );
}

export function remoteBranchNames(refs: ReadonlyArray<VcsRef>, remoteName: string): string[] {
  const prefix = `${remoteName}/`;
  return refs.flatMap((ref) =>
    ref.isRemote && ref.remoteName === remoteName && ref.name.startsWith(prefix)
      ? [ref.name.slice(prefix.length)]
      : [],
  );
}

export function defaultBaseBranch(refs: ReadonlyArray<VcsRef>, remoteName: string): string | null {
  const defaultRef = refs.find(
    (ref) => ref.isDefault && ref.isRemote && ref.remoteName === remoteName,
  );
  if (defaultRef) return defaultRef.name.slice(remoteName.length + 1);
  return remoteBranchNames(refs, remoteName)[0] ?? null;
}

function newBranchProblem(name: string, remoteName: string, taken: NameCheck): string | null {
  if (name.length === 0) return "Enter a name for the new branch.";
  if (!isBranchName(name)) return "Enter a valid Git branch name.";
  if (taken === null) return "Checking the branch name…";
  if (taken === "failed") return "Could not check the branch name. Try again.";
  if (taken) return `${remoteName}/${name} already exists. Pick it under An existing branch.`;
  return null;
}

export function resolvePrivateVmStart(
  state: PrivateVmStartState,
  remote: PrivateVmStartRemote,
): PrivateVmStartResolution {
  if (state.choice === "local") return { startFrom: undefined, blockedReason: null };
  if (remote.kind === "loading") return { blockedReason: "Looking for pushed branches…" };
  if (remote.kind === "unavailable") return { blockedReason: remote.reason };
  const { repository } = remote;
  if (state.choice === "existing") {
    return state.existing === null
      ? { blockedReason: "Choose a branch to work on." }
      : { startFrom: { remoteBranch: state.existing, repository }, blockedReason: null };
  }
  const base = state.base ?? remote.defaultBase;
  if (base === null) return { blockedReason: "Choose a branch to start from." };
  const name = state.newBranch.trim();
  const problem = newBranchProblem(
    name,
    repository.remoteName,
    name === base || remote.newBranchTaken,
  );
  return problem === null
    ? { startFrom: { remoteBranch: base, newBranch: name, repository }, blockedReason: null }
    : { blockedReason: problem };
}

export function privateVmStartBranch(startFrom: ThreadVmStartFrom | undefined) {
  return startFrom ? (startFrom.newBranch ?? startFrom.remoteBranch) : undefined;
}

export function privateVmStartLabel(startFrom: ThreadVmStartFrom) {
  const branch = startFrom.repository
    ? `${startFrom.repository.remoteName}/${startFrom.remoteBranch}`
    : startFrom.remoteBranch;
  return startFrom.newBranch === undefined
    ? `Branch ${branch}`
    : `New branch ${startFrom.newBranch} from ${branch}`;
}

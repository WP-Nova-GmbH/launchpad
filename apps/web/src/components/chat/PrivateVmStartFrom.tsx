import type { EnvironmentId, ThreadVmStartFrom } from "@t3tools/contracts";
import { buildTemporaryWorktreeBranchName } from "@t3tools/shared/git";
import { useId, useState } from "react";

import { randomHex } from "../../lib/utils";
import { useDebouncedValue } from "../../state/queries";
import { useEnvironmentQuery } from "../../state/query";
import { vcsEnvironment } from "../../state/vcs";
import { Input } from "../ui/input";
import { Radio, RadioGroup } from "../ui/radio-group";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import {
  defaultBaseBranch,
  initialPrivateVmStart,
  isBranchName,
  primaryRemoteName,
  remoteBranchExists,
  remoteBranchNames,
  resolvePrivateVmStart,
  type PrivateVmStartChoice,
  type PrivateVmStartRemote,
  type PrivateVmStartState,
} from "./PrivateVmStartFrom.logic";

const BRANCH_LIST_LIMIT = 100;
const BRANCH_NAME_CHECK_LIMIT = 200;
const BRANCH_SEARCH_DEBOUNCE_MS = 200;
const START_CHOICES: ReadonlyArray<PrivateVmStartChoice> = ["local", "new", "existing"];

interface BranchSource {
  readonly environmentId: EnvironmentId;
  readonly cwd: string;
}

export type PrivateVmStart = ReturnType<typeof usePrivateVmStartFrom>;

export function usePrivateVmStartFrom(
  props: BranchSource & { readonly initial: ThreadVmStartFrom | undefined },
) {
  const [state, setState] = useState(() =>
    initialPrivateVmStart(props.initial, buildTemporaryWorktreeBranchName(randomHex)),
  );
  const [search, setSearch] = useState("");
  const listing = useEnvironmentQuery(
    vcsEnvironment.listRefs({
      environmentId: props.environmentId,
      input: { cwd: props.cwd, refKind: "remote", refresh: true, limit: BRANCH_LIST_LIMIT },
    }),
  );
  const refs = listing.data?.refs ?? [];
  const remoteName = primaryRemoteName(refs);
  const branches = remoteName === null ? [] : remoteBranchNames(refs, remoteName);
  const newBranchTaken = useNewBranchTaken(
    props,
    state.choice === "new" ? remoteName : null,
    state.newBranch.trim(),
  );
  const found = useBranchSearch(
    props,
    state.choice === "existing" ? remoteName : null,
    branches,
    search,
  );
  const remote: PrivateVmStartRemote = listing.error
    ? { kind: "unavailable", reason: listing.error }
    : listing.data === null
      ? { kind: "loading" }
      : remoteName === null
        ? { kind: "unavailable", reason: "This checkout has no pushed branches to start from." }
        : {
            kind: "ready",
            name: remoteName,
            defaultBase: defaultBaseBranch(refs, remoteName),
            newBranchTaken,
          };
  return {
    state,
    update: (patch: Partial<PrivateVmStartState>) => setState((prev) => ({ ...prev, ...patch })),
    remote,
    branches,
    search,
    setSearch,
    found,
    resolution: resolvePrivateVmStart(state, remote),
  };
}

function useNewBranchTaken(source: BranchSource, remoteName: string | null, name: string) {
  const settled = useDebouncedValue(name, BRANCH_SEARCH_DEBOUNCE_MS);
  const checkable = remoteName !== null && settled === name && isBranchName(name);
  const lookup = useEnvironmentQuery(
    checkable
      ? vcsEnvironment.listRefs({
          environmentId: source.environmentId,
          input: {
            cwd: source.cwd,
            refKind: "remote",
            query: name,
            limit: BRANCH_NAME_CHECK_LIMIT,
          },
        })
      : null,
  );
  if (!checkable) return null;
  if (lookup.error) return false;
  return lookup.data ? remoteBranchExists(lookup.data.refs, remoteName, name) : null;
}

function useBranchSearch(
  source: BranchSource,
  remoteName: string | null,
  listed: ReadonlyArray<string>,
  search: string,
) {
  const query = search.trim();
  const settled = useDebouncedValue(query, BRANCH_SEARCH_DEBOUNCE_MS);
  const result = useEnvironmentQuery(
    remoteName !== null && settled.length > 0
      ? vcsEnvironment.listRefs({
          environmentId: source.environmentId,
          input: { cwd: source.cwd, refKind: "remote", query: settled, limit: BRANCH_LIST_LIMIT },
        })
      : null,
  );
  if (query.length === 0) return { branches: listed, pending: false };
  return {
    branches:
      remoteName !== null && result.data ? remoteBranchNames(result.data.refs, remoteName) : [],
    pending: settled !== query || (result.data === null && result.error === null),
  };
}

export function PrivateVmStartFrom({
  start,
  localBranch,
  uncommittedChanges,
  disabled,
}: {
  start: PrivateVmStart;
  localBranch: string | null;
  uncommittedChanges: number;
  disabled?: boolean | undefined;
}) {
  const labelId = useId();
  const { state, remote } = start;
  const remoteName = remote.kind === "ready" ? remote.name : "origin";
  const base = state.base ?? (remote.kind === "ready" ? remote.defaultBase : null);
  return (
    <div className="space-y-3">
      <p id={labelId} className="text-sm font-medium">
        Start from
      </p>
      <RadioGroup
        aria-labelledby={labelId}
        value={state.choice}
        disabled={disabled}
        onValueChange={(value) => {
          const choice = START_CHOICES.find((option) => option === value);
          if (choice) start.update({ choice });
        }}
      >
        <StartOption
          value="local"
          title="Your local checkout"
          detail={[localBranch ?? "Current checkout", changeCount(uncommittedChanges)]
            .filter(Boolean)
            .join(" · ")}
        />
        <StartOption
          value="new"
          title="A new branch"
          detail={`Clean start from ${base ? `${remoteName}/${base}` : "a pushed branch"}`}
        />
        <StartOption
          value="existing"
          title="An existing branch"
          detail="Work on a branch that's already pushed"
        />
      </RadioGroup>
      {state.choice === "new" ? (
        <NewBranchFields start={start} remoteName={remoteName} base={base} disabled={disabled} />
      ) : null}
      {state.choice === "existing" ? (
        <ExistingBranchFields start={start} remoteName={remoteName} disabled={disabled} />
      ) : null}
      {state.choice !== "local" ? (
        <p className="text-xs text-muted-foreground">
          {uncommittedChanges > 0
            ? `Your ${changeCount(uncommittedChanges)} stay on this machine.`
            : "Uncommitted changes stay on this machine."}
        </p>
      ) : null}
    </div>
  );
}

function changeCount(count: number) {
  if (count === 0) return null;
  return count === 1 ? "1 uncommitted change" : `${count} uncommitted changes`;
}

function StartOption(props: { value: PrivateVmStartChoice; title: string; detail: string }) {
  return (
    <label className="flex cursor-pointer items-start gap-3 rounded-lg border border-border px-3 py-2.5 focus-within:ring-2 focus-within:ring-ring has-[[data-checked]]:border-primary has-[[data-disabled]]:cursor-not-allowed has-[[data-disabled]]:opacity-60">
      <Radio value={props.value} />
      <span className="grid min-w-0 gap-0.5">
        <span className="text-sm font-medium">{props.title}</span>
        <span className="truncate text-xs text-muted-foreground">{props.detail}</span>
      </span>
    </label>
  );
}

function NewBranchFields({
  start,
  remoteName,
  base,
  disabled,
}: {
  start: PrivateVmStart;
  remoteName: string;
  base: string | null;
  disabled?: boolean | undefined;
}) {
  const id = useId();
  const options =
    base && !start.branches.includes(base) ? [base, ...start.branches] : start.branches;
  return (
    <div className="grid gap-3 sm:grid-cols-2">
      <div className="grid min-w-0 gap-1.5">
        <label htmlFor={`${id}-name`} className="text-xs font-medium">
          Name
        </label>
        <Input
          id={`${id}-name`}
          value={start.state.newBranch}
          font="mono"
          spellCheck={false}
          autoComplete="off"
          disabled={disabled}
          onChange={(event) => start.update({ newBranch: event.target.value })}
        />
      </div>
      <div className="grid min-w-0 gap-1.5">
        <span id={`${id}-base`} className="text-xs font-medium">
          From
        </span>
        <Select
          value={base}
          disabled={disabled || options.length === 0}
          onValueChange={(value) => {
            if (typeof value === "string") start.update({ base: value });
          }}
        >
          <SelectTrigger aria-labelledby={`${id}-base`}>
            <SelectValue>{base ? `${remoteName}/${base}` : "No pushed branches"}</SelectValue>
          </SelectTrigger>
          <SelectPopup align="start" alignItemWithTrigger={false}>
            {options.map((branch) => (
              <SelectItem key={branch} value={branch}>
                <span className="font-mono text-xs">
                  {remoteName}/{branch}
                </span>
              </SelectItem>
            ))}
          </SelectPopup>
        </Select>
      </div>
    </div>
  );
}

function ExistingBranchFields({
  start,
  remoteName,
  disabled,
}: {
  start: PrivateVmStart;
  remoteName: string;
  disabled?: boolean | undefined;
}) {
  const { branches, pending } = start.found;
  return (
    <div className="space-y-2">
      <Input
        type="search"
        aria-label="Search pushed branches"
        placeholder="Search branches"
        value={start.search}
        spellCheck={false}
        autoComplete="off"
        disabled={disabled}
        onChange={(event) => start.setSearch(event.target.value)}
      />
      <div className="max-h-48 overflow-y-auto rounded-md border border-border p-2.5">
        {branches.length === 0 ? (
          <p role="status" className="text-xs text-muted-foreground">
            {pending || start.remote.kind === "loading"
              ? "Looking for branches…"
              : "No pushed branches match."}
          </p>
        ) : (
          <RadioGroup
            aria-label="Pushed branch"
            value={start.state.existing}
            disabled={disabled}
            onValueChange={(value) => {
              if (typeof value === "string") start.update({ existing: value });
            }}
          >
            {branches.map((branch) => (
              <label key={branch} className="flex cursor-pointer items-center gap-2">
                <Radio value={branch} />
                <span className="min-w-0 truncate font-mono text-xs">
                  {remoteName}/{branch}
                </span>
              </label>
            ))}
          </RadioGroup>
        )}
      </div>
    </div>
  );
}

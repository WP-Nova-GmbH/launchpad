import type { EnvironmentId, ThreadVmStartFrom } from "@t3tools/contracts";
import { buildTemporaryWorktreeBranchName } from "@t3tools/shared/git";
import { useEffect, useId, useState } from "react";

import { randomHex } from "../../lib/utils";
import { useDebouncedValue, usePaginatedBranches } from "../../state/queries";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Radio, RadioGroup } from "../ui/radio-group";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import {
  defaultBaseBranch,
  initialPrivateVmStart,
  isBranchName,
  matchesPrivateVmRepository,
  remoteBranchNames,
  resolvePrivateVmStart,
  type PrivateVmRepository,
  type PrivateVmStartChoice,
  type PrivateVmStartRemote,
  type PrivateVmStartState,
} from "./PrivateVmStartFrom.logic";

const BRANCH_LIST_LIMIT = 100;
const BRANCH_SEARCH_DEBOUNCE_MS = 200;
const START_CHOICES: ReadonlyArray<PrivateVmStartChoice> = ["local", "new", "existing"];

interface BranchSource {
  readonly environmentId: EnvironmentId;
  readonly cwd: string;
  readonly repository: PrivateVmRepository | null;
}

export type PrivateVmStart = ReturnType<typeof usePrivateVmStartFrom>;

export function usePrivateVmStartFrom(
  props: BranchSource & { readonly initial: ThreadVmStartFrom | undefined },
) {
  const { repository } = props;
  const [state, setState] = useState(() =>
    initialPrivateVmStart(
      props.initial && matchesPrivateVmRepository(props.initial, repository)
        ? props.initial
        : undefined,
      buildTemporaryWorktreeBranchName(randomHex),
    ),
  );
  const [search, setSearch] = useState("");
  const [checkAtLaunch, setCheckAtLaunch] = useState(false);
  const listing = usePushedBranches(props, "");
  const query = state.choice === "existing" ? search.trim() : "";
  const settled = useDebouncedValue(query, BRANCH_SEARCH_DEBOUNCE_MS);
  const results = usePushedBranches(props, settled || null);
  const name = state.newBranch.trim();
  const settledName = useDebouncedValue(name, BRANCH_SEARCH_DEBOUNCE_MS);
  const checkable = state.choice === "new" && name === settledName && isBranchName(name);
  const lookup = usePushedBranches(props, checkable ? name : null);
  const taken = lookup.pending || !checkable ? null : lookup.error ? "failed" : lookup.exact;
  const remote: PrivateVmStartRemote = listing.error
    ? { kind: "unavailable", reason: listing.error }
    : listing.pending
      ? { kind: "loading" }
      : !repository || listing.branches.length === 0
        ? { kind: "unavailable", reason: "This checkout has no pushed branches to start from." }
        : {
            kind: "ready",
            repository,
            defaultBase: defaultBaseBranch(listing.refs, repository.remoteName),
            newBranchTaken: checkAtLaunch ? false : taken,
          };
  return {
    state,
    update: (patch: Partial<PrivateVmStartState>) => {
      setCheckAtLaunch(false);
      setState((prev) => ({ ...prev, ...patch }));
    },
    repository,
    remote,
    branches: listing.branches,
    search,
    setSearch,
    found: query ? { ...results, pending: results.pending || query !== settled } : listing,
    checkAtLaunch: !checkAtLaunch && taken ? () => setCheckAtLaunch(true) : null,
    resolution: resolvePrivateVmStart(state, remote),
  };
}

function usePushedBranches(source: BranchSource, query: string | null) {
  const remote = source.repository?.remoteName;
  const enabled = remote !== undefined && query !== null;
  const page = usePaginatedBranches({
    environmentId: enabled ? source.environmentId : null,
    cwd: source.cwd,
    query: query?.slice(0, 256) || (remote ? `${remote}/`.slice(0, 256) : null),
    pushedOnly: true,
  });
  const names = remote ? remoteBranchNames(page.refs, remote) : [];
  const exact = query !== null && names.includes(query);
  const more =
    page.data?.nextCursor != null &&
    !page.error &&
    (query ? !exact : names.length < BRANCH_LIST_LIMIT);
  const { loadNext, isFetchingNextPage } = page;
  useEffect(() => {
    if (more && !isFetchingNextPage) loadNext();
  }, [more, isFetchingNextPage, loadNext]);
  return {
    branches: (exact ? [query, ...names.filter((name) => name !== query)] : names).slice(
      0,
      BRANCH_LIST_LIMIT,
    ),
    refs: page.refs,
    exact,
    error: page.error,
    pending: enabled && !page.error && (!page.data || more),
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
  const remoteName = start.repository?.remoteName;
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
        {remoteName && (
          <>
            <StartOption
              value="new"
              title="A new branch"
              detail={`Clean start from ${base ? `${remoteName}/${base}` : "a pushed branch"}`}
            />
            <StartOption
              value="existing"
              title="An existing branch"
              detail={`Work on a branch already pushed to ${remoteName}`}
            />
          </>
        )}
      </RadioGroup>
      {state.choice === "new" && remoteName ? (
        <NewBranchFields start={start} remoteName={remoteName} base={base} disabled={disabled} />
      ) : null}
      {state.choice === "existing" && remoteName ? (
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
        {start.checkAtLaunch && start.state.newBranch.trim() !== base ? (
          <Button size="xs" variant="secondary" disabled={disabled} onClick={start.checkAtLaunch}>
            Check on remote at launch
          </Button>
        ) : null}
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
  const { branches, pending, error } = start.found;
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
            {error ??
              (pending || start.remote.kind === "loading"
                ? "Looking for branches…"
                : "No pushed branches match.")}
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

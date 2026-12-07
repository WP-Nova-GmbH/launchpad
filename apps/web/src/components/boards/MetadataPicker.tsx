import * as Effect from "effect/Effect";
import { useCallback, useEffectEvent, useLayoutEffect, useRef, useState } from "react";
import type {
  WorkflowSourceError,
  WorkflowSourceMetadataPage,
  WorkflowSourceMetadataQuery,
} from "@t3tools/contracts/relay";
import { WorkflowSources } from "@t3tools/client-runtime/relay";
import type { WorkflowScope } from "@t3tools/client-runtime/relay/workflow-session";
import { CheckIcon, ChevronDownIcon, PlusIcon } from "lucide-react";
import { useWorkflowSources } from "../../cloud/workflowSources";
import { Button } from "../ui/button";
import {
  Combobox,
  ComboboxTrigger,
  ComboboxPopup,
  ComboboxSearchInput,
  ComboboxList,
  ComboboxItem,
  ComboboxEmpty,
  ComboboxStatus,
} from "../ui/combobox";

type MetadataPage = WorkflowSourceMetadataPage & { cursor: string | null };
const mergeMetadataPage = (previous: MetadataPage | null, page: MetadataPage) =>
  previous && page.cursor
    ? {
        ...page,
        items: [
          ...new Map([...previous.items, ...page.items].map((item) => [item.id, item])).values(),
        ],
      }
    : page;

const discardMetadataOnError = (code: WorkflowSourceError["code"] | undefined) =>
  code === "reconnect_required" || code === "invalid_input" || code === "conflict";

type MetadataKind = WorkflowSourceMetadataQuery["kind"];

function useMetadataPage(
  scope: WorkflowScope,
  {
    grantId,
    kind,
    teamId,
    cursor,
  }: { grantId: string; kind: MetadataKind; teamId: string | undefined; cursor: string | null },
) {
  const read = useCallback(
    (client: WorkflowSources.Client, token: string) =>
      client
        .metadata(token, scope.repositoryId, {
          grantId,
          kind,
          ...(teamId ? { teamId } : {}),
          ...(cursor ? { cursor } : {}),
        })
        .pipe(Effect.map((page) => ({ ...page, cursor }))),
    [scope.repositoryId, grantId, kind, teamId, cursor],
  );
  return useWorkflowSources(scope.accountId, read, {
    mergeSnapshot: mergeMetadataPage,
    discardSnapshotOnError: discardMetadataOnError,
  });
}

function useMetadataOptions({
  scope,
  grantId,
  teamId,
  kind,
  value,
  selectedName,
  refreshSource,
  onReconnectRequired,
}: {
  scope: WorkflowScope;
  grantId: string;
  teamId: string | undefined;
  kind: MetadataKind;
  value: string;
  selectedName: string | undefined;
  refreshSource: () => Promise<void>;
  onReconnectRequired: () => void;
}) {
  const [cursor, setCursor] = useState<string | null>(null);
  const searchInput = useRef<HTMLInputElement>(null);
  const {
    snapshot: page,
    error,
    errorCode,
    loading,
    refresh,
  } = useMetadataPage(scope, { grantId, kind, teamId, cursor });
  const reconnectRequired = errorCode === "reconnect_required";
  const reportReconnectRequired = useEffectEvent(onReconnectRequired);
  useLayoutEffect(() => {
    if (reconnectRequired) reportReconnectRequired();
  }, [reconnectRequired]);
  const recheckSource =
    errorCode === "conflict" || (cursor !== null && errorCode === "invalid_input");
  const nextCursor = page?.nextCursor;
  const savedOption = kind === "teams" ? "Saved team" : "Saved status";
  const name = selectedName ?? page?.items.find((item) => item.id === value)?.name;
  const items = page?.items ?? [];
  const loadOptions = async () => {
    searchInput.current?.focus({ preventScroll: true });
    if (recheckSource) await refreshSource();
    if (!error && nextCursor) {
      setCursor(nextCursor);
    } else if (!page && cursor) {
      setCursor(null);
    } else {
      await refresh();
    }
  };
  return {
    loaded: !!page,
    cursor,
    error,
    pending: loading || (!error && page?.cursor !== cursor),
    nextCursor,
    reconnectRequired,
    recheckSource,
    savedOption,
    name,
    options:
      page && value && !items.some((item) => item.id === value)
        ? [{ id: value, name: name ?? savedOption }, ...items]
        : items,
    searchInput,
    loadOptions,
  };
}

export function MetadataPicker({
  scope,
  grantId,
  teamId,
  kind,
  label,
  placeholder,
  value,
  addedIds,
  excludedIds,
  selectedName,
  onChoose,
  disabled = false,
  checkingAccess,
  refreshSource,
  onReconnectRequired,
}: {
  scope: WorkflowScope;
  grantId: string;
  teamId?: string;
  kind: MetadataKind;
  label: string;
  placeholder?: string;
  value: string;
  addedIds?: ReadonlyArray<string>;
  excludedIds?: ReadonlyArray<string>;
  selectedName?: string | undefined;
  onChoose: (id: string) => void;
  disabled?: boolean;
  checkingAccess: boolean;
  refreshSource: () => Promise<void>;
  onReconnectRequired: () => void;
}) {
  const [query, setQuery] = useState("");
  const metadata = useMetadataOptions({
    scope,
    grantId,
    teamId,
    kind,
    value,
    selectedName,
    refreshSource,
    onReconnectRequired,
  });
  const { name, savedOption } = metadata;
  const options = excludedIds
    ? metadata.options.filter((item) => !excludedIds.includes(item.id))
    : metadata.options;
  const addingLabels = kind === "labels";
  return (
    <div className={addingLabels ? "min-w-0" : "grid min-w-0 gap-1"}>
      {addingLabels ? null : <p className="text-sm font-medium">{label}</p>}
      <Combobox
        items={options}
        value={options.find((item) => item.id === value) ?? null}
        inputValue={query}
        onInputValueChange={setQuery}
        itemToStringLabel={(item) => item.name}
        isItemEqualToValue={(a, b) => a.id === b.id}
        disabled={disabled}
        onValueChange={(item) => {
          if (!checkingAccess && item) onChoose(item.id);
        }}
      >
        <MetadataPickerTrigger
          label={label}
          addingLabels={addingLabels}
          text={name ?? (value ? savedOption : (placeholder ?? `Choose ${label.toLowerCase()}`))}
        />
        <MetadataPickerPopup
          metadata={metadata}
          optionLabel={kind === "states" ? "statuses" : kind}
          query={query}
          value={value}
          addedIds={addedIds}
          locked={disabled || checkingAccess}
          checkingAccess={checkingAccess}
        />
      </Combobox>
    </div>
  );
}

function MetadataPickerTrigger({
  label,
  addingLabels,
  text,
}: {
  label: string;
  addingLabels: boolean;
  text: string;
}) {
  return (
    <ComboboxTrigger
      render={
        addingLabels ? (
          <Button type="button" variant="ghost" size="compact" />
        ) : (
          <Button type="button" variant="outline" />
        )
      }
      aria-label={label}
    >
      {addingLabels ? (
        <>
          <PlusIcon aria-hidden />
          {label}
        </>
      ) : (
        <>
          <span className="min-w-0 flex-1 truncate text-left">{text}</span>
          <ChevronDownIcon aria-hidden />
        </>
      )}
    </ComboboxTrigger>
  );
}

function MetadataPickerPopup({
  metadata,
  optionLabel,
  query,
  value,
  addedIds,
  locked,
  checkingAccess,
}: {
  metadata: ReturnType<typeof useMetadataOptions>;
  optionLabel: string;
  query: string;
  value: string;
  addedIds: ReadonlyArray<string> | undefined;
  locked: boolean;
  checkingAccess: boolean;
}) {
  const { loaded, nextCursor, searchInput } = metadata;
  return (
    <ComboboxPopup>
      <ComboboxSearchInput
        ref={searchInput}
        aria-label={`Search loaded ${optionLabel}`}
        placeholder={`Search loaded ${optionLabel}…`}
      />
      <ComboboxEmpty>
        {loaded
          ? nextCursor
            ? "No matches in loaded options"
            : query.trim()
              ? `No matching ${optionLabel}`
              : `No ${optionLabel} available`
          : null}
      </ComboboxEmpty>
      <ComboboxList>
        {(item: { id: string; name: string }) => {
          const added = addedIds?.includes(item.id) ?? false;
          return (
            <ComboboxItem
              key={item.id}
              value={item}
              disabled={added || checkingAccess}
              aria-label={added ? `${item.name}, already added` : undefined}
            >
              <span className="min-w-0 flex-1 truncate">{item.name}</span>
              {added || item.id === value ? <CheckIcon aria-hidden /> : null}
            </ComboboxItem>
          );
        }}
      </ComboboxList>
      <MetadataPickerFooter metadata={metadata} optionLabel={optionLabel} locked={locked} />
    </ComboboxPopup>
  );
}

function MetadataPickerFooter({
  metadata: {
    loaded,
    cursor,
    error,
    pending,
    nextCursor,
    reconnectRequired,
    recheckSource,
    loadOptions,
  },
  optionLabel,
  locked,
}: {
  metadata: ReturnType<typeof useMetadataOptions>;
  optionLabel: string;
  locked: boolean;
}) {
  const action = recheckSource ? "Reload" : error ? "Retry" : "Load more";
  return (
    <div
      className={`flex shrink-0 flex-wrap items-center justify-between ${pending || error || nextCursor ? "border-t border-border/70" : ""}`}
    >
      <ComboboxStatus>
        {pending ? (
          error ? (
            "Retrying…"
          ) : (
            `Loading ${loaded ? "more " : ""}${optionLabel}…`
          )
        ) : error ? (
          <span className="text-warning-foreground">
            {recheckSource
              ? `Reload ${optionLabel} to refresh the options.`
              : `Couldn’t load ${cursor ? "more " : ""}${optionLabel}`}
          </span>
        ) : null}
      </ComboboxStatus>
      {!pending && !reconnectRequired && (error || nextCursor) ? (
        <div className="ml-auto px-3 py-2">
          <Button
            type="button"
            size="xs"
            variant="outline"
            disabled={locked}
            aria-label={`${action}${action === "Retry" ? " loading" : ""} ${optionLabel}`}
            onClick={() => void loadOptions()}
          >
            {action}
          </Button>
        </div>
      ) : null}
    </div>
  );
}

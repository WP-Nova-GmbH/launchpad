import { useAtomRefresh, useAtomValue } from "@effect/atom-react";
import type { EnvironmentId } from "@t3tools/contracts";
import type {
  RelayRepositoryEnvFiles,
  RelayUpdateRepositoryEnvFiles,
} from "@t3tools/contracts/relay";
import * as Cause from "effect/Cause";
import * as Option from "effect/Option";
import { AsyncResult } from "effect/unstable/reactivity";
import { useMemo, useState } from "react";
import { projectEnvironment } from "~/state/projects";
import { Button } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Switch } from "../ui/switch";
import { WorkflowAlert } from "../workflows/WorkflowAlert";
import {
  type ImportFile,
  importChanges,
  importFilesMutation,
  planImport,
  setImportKeyKind,
} from "./envFileImportPlan";

/** A checkout of the repository on this client's own machine. */
export interface EnvFileCheckout {
  readonly environmentId: EnvironmentId;
  readonly cwd: string;
}

type ImportProps = {
  readonly record: RelayRepositoryEnvFiles;
  readonly disabled: boolean;
  readonly saving: boolean;
  readonly onImport: (
    mutation: Extract<RelayUpdateRepositoryEnvFiles["mutation"], { kind: "importFiles" }>,
  ) => void;
  readonly onCancel: () => void;
};

/** Checkouts in different environments (such as WSL) can share a folder path. */
const checkoutKey = (checkout: EnvFileCheckout) =>
  JSON.stringify([checkout.environmentId, checkout.cwd]);

const changeLabels = {
  new: "new",
  updated: "updated",
  replaced: "replaced",
  unchanged: "unchanged",
} as const;

/**
 * Reads untracked `.env*` files from a checkout on this machine and imports the chosen ones,
 * merging keys into env files the repository already has. With several checkouts of the
 * repository, the user picks which one to read.
 */
export function EnvFileImport({
  checkouts,
  ...props
}: { readonly checkouts: ReadonlyArray<EnvFileCheckout> } & ImportProps) {
  const [chosenKey, setChosenKey] = useState(checkouts[0] && checkoutKey(checkouts[0]));
  const checkout =
    checkouts.find((candidate) => checkoutKey(candidate) === chosenKey) ?? checkouts[0];
  if (!checkout) return null;
  return (
    <section aria-label="Import from checkout" className="space-y-3">
      <div className="space-y-1">
        <h3 className="text-sm font-medium">Import from this machine's checkout</h3>
        {checkouts.length > 1 ? (
          <Select
            value={checkoutKey(checkout)}
            disabled={props.saving}
            onValueChange={(value) => {
              if (typeof value === "string") setChosenKey(value);
            }}
          >
            <SelectTrigger size="sm" className="w-full" aria-label="Checkout">
              <SelectValue>{checkout.cwd}</SelectValue>
            </SelectTrigger>
            <SelectPopup alignItemWithTrigger={false}>
              {checkouts.map((candidate) => (
                <SelectItem
                  key={checkoutKey(candidate)}
                  hideIndicator
                  value={checkoutKey(candidate)}
                >
                  {candidate.cwd}
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
        ) : (
          <p className="wrap-anywhere text-xs text-muted-foreground">{checkout.cwd}</p>
        )}
      </div>
      {/* Choices belong to one checkout's files, so switching starts over. */}
      <CheckoutImport key={checkoutKey(checkout)} checkout={checkout} {...props} />
    </section>
  );
}

function CheckoutImport({
  checkout,
  record,
  disabled,
  saving,
  onImport,
  onCancel,
}: { readonly checkout: EnvFileCheckout } & ImportProps) {
  const atom = projectEnvironment.findEnvFiles({
    environmentId: checkout.environmentId,
    input: { cwd: checkout.cwd },
  });
  const result = useAtomValue(atom);
  const rescan = useAtomRefresh(atom);
  const found = Option.getOrNull(AsyncResult.value(result));
  const failure = result._tag === "Failure" ? Cause.squash(result.cause) : null;
  const planned = useMemo(
    () => (found ? planImport(found.files, record.files) : []),
    [found, record.files],
  );
  // Kind switches and ticks the user made; everything else follows the plan.
  const [kinds, setKinds] = useState<
    ReadonlyArray<{ path: string; name: string; kind: "variable" | "secret" }>
  >([]);
  const [ticked, setTicked] = useState<ReadonlyMap<string, boolean>>(new Map());
  const files = kinds.reduce(
    (current, { path, name, kind }) => setImportKeyKind(current, path, name, kind),
    planned,
  );
  const chosen = new Set(
    files
      .filter((file) => importChanges(file) && (ticked.get(file.path) ?? true))
      .map(({ path }) => path),
  );
  const mutation = importFilesMutation(files, chosen, record.files);

  return (
    <>
      {failure ? (
        <WorkflowAlert
          title="Could not read the checkout"
          actions={
            <Button variant="outline" size="sm" onClick={() => rescan()}>
              Try again
            </Button>
          }
        >
          {failure instanceof Error ? failure.message : "Launchpad could not read the env files."}
        </WorkflowAlert>
      ) : !found ? (
        <p role="status" className="text-sm text-muted-foreground">
          Looking for env files…
        </p>
      ) : files.length === 0 ? (
        <p className="text-sm text-muted-foreground">
          No untracked .env files were found in this checkout.
        </p>
      ) : (
        <>
          <p className="text-sm text-muted-foreground">
            Keys from the checkout update or add to saved env files. Saved keys that aren't in the
            checkout stay as they are.
          </p>
          <ul className="space-y-3">
            {files.map((file) => (
              <ImportFileRow
                key={file.path}
                file={file}
                chosen={chosen.has(file.path)}
                disabled={disabled}
                onChoose={(value) => setTicked((current) => new Map(current).set(file.path, value))}
                onKind={(name, kind) =>
                  setKinds((current) => [
                    ...current.filter((item) => item.path !== file.path || item.name !== name),
                    { path: file.path, name, kind },
                  ])
                }
              />
            ))}
          </ul>
          {found.truncated ? (
            <WorkflowAlert title="Some env files were left out" variant="warning">
              Together they are larger than a repository's env files can hold (256 KiB).
            </WorkflowAlert>
          ) : null}
        </>
      )}
      <div className="flex flex-wrap justify-end gap-2">
        <Button type="button" variant="ghost" size="sm" disabled={saving} onClick={onCancel}>
          Cancel import
        </Button>
        <Button
          type="button"
          size="sm"
          disabled={disabled || !mutation}
          onClick={() => mutation && onImport(mutation)}
        >
          {saving ? "Importing…" : `Import ${chosen.size} ${chosen.size === 1 ? "file" : "files"}`}
        </Button>
      </div>
    </>
  );
}

const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? "" : "s"}`;

/** What importing the file does to the saved one, leaving out what doesn't happen. */
function mergeSummary(file: ImportFile) {
  const count = (change: ImportFile["keys"][number]["change"]) =>
    file.keys.filter((key) => key.change === change).length;
  const updated = count("updated");
  const added = count("new");
  // Saved secret values are never shown, so a replaced one may hold the same value.
  const replaced = count("replaced");
  const parts = [
    updated > 0 ? `${updated} updated` : null,
    added > 0 ? `${added} new` : null,
    replaced > 0 ? `replaces ${plural(replaced, "secret")}` : null,
    file.kept > 0 ? `keeps ${file.kept} saved` : null,
  ].filter((part) => part !== null);
  return `Merges into the saved file: ${parts.join(", ")}.`;
}

function ImportFileRow({
  file,
  chosen,
  disabled,
  onChoose,
  onKind,
}: {
  readonly file: ImportFile;
  readonly chosen: boolean;
  readonly disabled: boolean;
  readonly onChoose: (chosen: boolean) => void;
  readonly onKind: (name: string, kind: "variable" | "secret") => void;
}) {
  const changes = importChanges(file);
  return (
    <li className="space-y-2 rounded-lg border p-3">
      <div className="flex items-start gap-2">
        <Checkbox
          aria-label={`Import ${file.path}`}
          checked={chosen}
          disabled={disabled || !changes}
          onCheckedChange={(value) => onChoose(value === true)}
        />
        <div className="min-w-0 flex-1 space-y-0.5">
          <code className="wrap-anywhere text-xs">{file.path}</code>
          <p className="text-xs text-muted-foreground">
            {file.issue
              ? file.issue
              : !changes
                ? "Nothing to import."
                : file.existing
                  ? mergeSummary(file)
                  : `New env file with ${plural(file.keys.length, "key")}.`}
          </p>
        </div>
      </div>
      {changes ? (
        <ul className="space-y-1 ps-6">
          {file.keys.map((key) => (
            <li key={key.name} className="flex min-h-7 items-center gap-2 text-xs">
              <code className="min-w-0 flex-1 truncate">{key.name}</code>
              <span className="text-muted-foreground">{changeLabels[key.change]}</span>
              {key.change === "new" ? (
                <Switch
                  size="sm"
                  aria-label={`Secret ${key.name} in ${file.path}`}
                  checked={key.kind === "secret"}
                  disabled={disabled || !chosen || key.value === ""}
                  onCheckedChange={(value) => onKind(key.name, value ? "secret" : "variable")}
                />
              ) : (
                <span className="w-16 text-end text-muted-foreground">
                  {key.kind === "secret" ? "secret" : "plain"}
                </span>
              )}
            </li>
          ))}
        </ul>
      ) : null}
    </li>
  );
}

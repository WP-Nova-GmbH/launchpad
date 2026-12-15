import { useAuth } from "@clerk/react";
import type { GitStatusEntry } from "@pierre/trees";
import { ManagedRelayTenancy } from "@t3tools/client-runtime/relay";
import {
  RELAY_ENV_SECRET_MASK_MIN_LENGTH,
  type RelayOrganizationId,
  type RelayRepositoryEnvFiles,
  type RelayRepositoryId,
  type RelayUpdateRepositoryEnvFiles,
} from "@t3tools/contracts/relay";
import * as Effect from "effect/Effect";
import { DownloadIcon, GitForkIcon, InfoIcon, PlusIcon, XIcon } from "lucide-react";
import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { resolveRelayClerkTokenOptions } from "../../cloud/publicConfig";
import { runtime } from "../../lib/runtime";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Label } from "../ui/label";
import { Sheet, SheetDescription, SheetHeader, SheetPopup, SheetTitle } from "../ui/sheet";
import { Switch } from "../ui/switch";
import { Textarea } from "../ui/textarea";
import { WorkflowAlert } from "../workflows/WorkflowAlert";
import {
  draftFromFile,
  emptyRow,
  fileIssue,
  type EnvDraftRow,
  type EnvFileDraft,
  isDraftChanged,
  mergeEnvFileDraft,
  mergePastedKeys,
  newPathIssue,
  rowIssues,
  saveFileMutation,
  toggleSecret,
} from "./envFileDraft";
import { useLocalEnvironmentIds } from "../../state/environments";
import { useProjects } from "../../state/entities";
import { EnvFileImport, type EnvFileCheckout } from "./EnvFileImport";
import { EnvFileTree } from "./EnvFileTree";
import { parseEnvFileText } from "./envFileText";

interface Scope {
  readonly accountId: string;
  readonly organizationId: RelayOrganizationId;
  readonly repositoryId: RelayRepositoryId;
  readonly repositoryName: string;
  /** The repository's canonical keys; with them, a checkout on this machine can be imported. */
  readonly canonicalKeys?: ReadonlyArray<string>;
}

type SheetState = {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly finalFocus?: React.ComponentProps<typeof SheetPopup>["finalFocus"];
  /** Opens straight into importing from this machine's checkout, when there is one. */
  readonly startWithImport?: boolean;
};

/**
 * Projects for the repository on this client's own machine: its primary environment and
 * desktop-local ones such as WSL. Shorter folders come first, so a main checkout precedes
 * worktrees and subfolders inside it.
 */
function useLocalCheckouts(
  canonicalKeys: ReadonlyArray<string> | undefined,
): ReadonlyArray<EnvFileCheckout> {
  const localEnvironmentIds = useLocalEnvironmentIds();
  const projects = useProjects();
  return useMemo(() => {
    if (!canonicalKeys?.length) return [];
    return projects
      .filter(
        (candidate) =>
          localEnvironmentIds.has(candidate.environmentId) &&
          candidate.repositoryIdentity &&
          canonicalKeys.includes(candidate.repositoryIdentity.canonicalKey),
      )
      .map(({ environmentId, workspaceRoot }) => ({ environmentId, cwd: workspaceRoot }))
      .toSorted((a, b) => a.cwd.length - b.cwd.length || a.cwd.localeCompare(b.cwd));
  }, [canonicalKeys, localEnvironmentIds, projects]);
}

const scopeKey = (scope: Scope) =>
  JSON.stringify([scope.accountId, scope.organizationId, scope.repositoryId]);

type Failure = "access" | "changed" | "invalid" | "limit" | "unknown";
const errorMessages = {
  access: "You no longer have access to this repository's env files.",
  invalid: "The relay rejected this file. Check its keys and values and try again.",
  limit:
    "A repository's env files can hold at most 256 KiB of paths, keys and values together. Remove some before saving.",
  saveUnconfirmed: "Could not confirm the change. Reload the latest files before trying again.",
  loadFailed: "Could not load the env files.",
};

class EnvFilesError extends Error {
  constructor(readonly failure: Failure) {
    super(failure);
  }
}

type Request = (
  signal: AbortSignal,
  update?: RelayUpdateRepositoryEnvFiles,
) => Promise<RelayRepositoryEnvFiles>;

export function EnvFilesButton(scope: Scope) {
  const { getToken, userId } = useAuth();
  const [open, setOpen] = useState(false);
  if (scope.accountId !== userId) return null;
  return (
    <>
      <Button type="button" variant="outline" size="sm" onClick={() => setOpen(true)}>
        Env files
      </Button>
      <ScopedEnvFilesSheet
        key={scopeKey(scope)}
        scope={scope}
        getToken={getToken}
        open={open}
        onOpenChange={setOpen}
      />
    </>
  );
}

/** Offers importing a newly registered repository's env files from this machine's checkout. */
export function EnvFilesImportButton(scope: Scope) {
  const { getToken, userId } = useAuth();
  const [open, setOpen] = useState(false);
  const checkouts = useLocalCheckouts(scope.canonicalKeys);
  if (scope.accountId !== userId || checkouts.length === 0) return null;
  return (
    <>
      <Button type="button" variant="outline" size="sm" onClick={() => setOpen(true)}>
        Import env files
      </Button>
      <ScopedEnvFilesSheet
        key={scopeKey(scope)}
        scope={scope}
        getToken={getToken}
        open={open}
        onOpenChange={setOpen}
        startWithImport
      />
    </>
  );
}

function ScopedEnvFilesSheet({
  scope,
  getToken,
  open,
  onOpenChange,
  finalFocus,
  startWithImport = false,
}: {
  readonly scope: Scope;
  readonly getToken: ReturnType<typeof useAuth>["getToken"];
} & SheetState) {
  const { accountId, organizationId, repositoryId, repositoryName } = scope;
  const checkouts = useLocalCheckouts(scope.canonicalKeys);
  const request = useCallback<Request>(
    async (signal, update) => {
      const clerkToken = await getToken(resolveRelayClerkTokenOptions());
      signal.throwIfAborted();
      if (!clerkToken) throw new EnvFilesError("access");
      return runtime.runPromise(
        ManagedRelayTenancy.ManagedRelayTenancyClient.pipe(
          Effect.flatMap((client) =>
            Effect.gen(function* () {
              // The Clerk token may resolve after the signed-in account changes.
              const membership = yield* client.getOrganization({ clerkToken });
              if (
                membership.userId !== accountId ||
                membership.organization.organizationId !== organizationId
              )
                return yield* Effect.fail(new EnvFilesError("access"));
              const result = update
                ? yield* client.updateRepositoryEnvFiles({
                    clerkToken,
                    repositoryId,
                    payload: update,
                  })
                : yield* client.getRepositoryEnvFiles({ clerkToken, repositoryId });
              if (result.repositoryId !== repositoryId || result.organizationId !== organizationId)
                return yield* Effect.fail(new EnvFilesError("access"));
              if (update && result.revision !== update.expectedRevision + 1)
                return yield* Effect.fail(new EnvFilesError("unknown"));
              return result;
            }),
          ),
          Effect.mapError((cause) => {
            if (cause instanceof EnvFilesError) return cause;
            const error =
              cause._tag === "ManagedRelayRequestFailedError" ? cause.relayError : undefined;
            switch (error?._tag) {
              case "RelayAuthInvalidError":
              case "RelayTenancyForbiddenError":
              case "RelayTenancyNotFoundError":
                return new EnvFilesError("access");
              case "RelayTenancyConflictError":
                return new EnvFilesError("changed");
              case "RelayTenancyInvalidError":
                return new EnvFilesError(error.reason === "env_files_limit" ? "limit" : "invalid");
              default:
                return new EnvFilesError("unknown");
            }
          }),
        ),
        { signal },
      );
    },
    [accountId, getToken, organizationId, repositoryId],
  );

  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetPopup size="wide" finalFocus={finalFocus}>
        <SheetHeader>
          <div className="pe-8">
            <SheetTitle>Env files</SheetTitle>
          </div>
          <SheetDescription>
            <GitForkIcon aria-hidden className="me-1.5 inline size-3.5 align-[-2px]" />
            <span className="wrap-anywhere">{repositoryName}</span>
            <span className="ms-2 border-s ps-2">Workflow VMs</span>
          </SheetDescription>
        </SheetHeader>
        {open ? (
          <EnvFilesEditor
            request={request}
            checkouts={checkouts}
            startWithImport={startWithImport}
          />
        ) : null}
      </SheetPopup>
    </Sheet>
  );
}

function EnvFilesEditor({
  request,
  checkouts,
  startWithImport,
}: {
  readonly request: Request;
  readonly checkouts: ReadonlyArray<EnvFileCheckout>;
  readonly startWithImport: boolean;
}) {
  const pathFieldId = useId();
  const [record, setRecord] = useState<RelayRepositoryEnvFiles | null>(null);
  const [importing, setImporting] = useState(startWithImport);
  // Drafts are kept per file so switching files never loses edits; unchanged drafts are harmless.
  const [drafts, setDrafts] = useState<ReadonlyMap<string, EnvFileDraft>>(new Map());
  const [selectedPath, setSelectedPath] = useState<string | null>(null);
  const [newPath, setNewPath] = useState<string | null>(null);
  const [pending, setPending] = useState<"load" | "save" | null>("load");
  const [error, setError] = useState<keyof typeof errorMessages | "changed" | null>(null);
  const [needsReload, setNeedsReload] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const active = useRef<AbortController | null>(null);
  const selectedRef = useRef(selectedPath);
  useEffect(() => {
    selectedRef.current = selectedPath;
  }, [selectedPath]);

  const savedByPath = useMemo(
    () => new Map(record?.files.map((file) => [file.path, file]) ?? []),
    [record],
  );
  // Every keystroke replaces `drafts`; key the tree inputs by content so typing never resets it.
  const pathsKey = [...new Set([...savedByPath.keys(), ...drafts.keys()])].sort().join("\n");
  const paths = useMemo(() => (pathsKey ? pathsKey.split("\n") : []), [pathsKey]);
  const statusesKey = JSON.stringify(
    [...drafts.values()].flatMap((draft): ReadonlyArray<GitStatusEntry> => {
      const saved = savedByPath.get(draft.path);
      if (!saved) return [{ path: draft.path, status: "added" }];
      return isDraftChanged(draft, saved) ? [{ path: draft.path, status: "modified" }] : [];
    }),
  );
  const statuses = useMemo<ReadonlyArray<GitStatusEntry>>(
    () => JSON.parse(statusesKey),
    [statusesKey],
  );

  const select = useCallback(
    (path: string, files: ReadonlyMap<string, RelayRepositoryEnvFiles["files"][number]>) => {
      // Set now, so code later in the same update sees this selection.
      selectedRef.current = path;
      setSelectedPath(path);
      setNotice(null);
      setDrafts((current) => {
        const saved = files.get(path);
        if (current.has(path) || !saved) return current;
        return new Map(current).set(path, draftFromFile(saved));
      });
    },
    [],
  );

  const run = useCallback(
    async (update?: RelayUpdateRepositoryEnvFiles) => {
      if (active.current) return;
      const operation = new AbortController();
      active.current = operation;
      setPending(update ? "save" : "load");
      setError(null);
      setNotice(null);
      try {
        const result = await request(operation.signal, update);
        if (operation.signal.aborted) return;
        const files = new Map(result.files.map((file) => [file.path, file]));
        setRecord(result);
        setNeedsReload(false);
        const mutation = update?.mutation;
        const previous = new Map(record?.files.map((file) => [file.path, file]) ?? []);
        const written =
          mutation?.kind === "saveFile"
            ? [mutation.path]
            : mutation?.kind === "importFiles"
              ? mutation.files.map(({ path }) => path)
              : [];
        setDrafts((current) => {
          const next = new Map(current);
          for (const path of written) next.delete(path);
          if (mutation?.kind === "deleteFile") next.delete(mutation.path);
          if (!mutation && record?.revision !== result.revision) {
            for (const [path, draft] of next) {
              const merged = mergeEnvFileDraft(draft, previous.get(path), files.get(path));
              if (merged) next.set(path, merged);
              else next.delete(path);
            }
          }
          for (const path of written) {
            const saved = files.get(path);
            if (saved) next.set(path, draftFromFile(saved));
          }
          return next;
        });
        if (mutation?.kind === "saveFile") setNotice(`Saved ${mutation.path}.`);
        if (mutation?.kind === "deleteFile") setNotice(`Deleted ${mutation.path}.`);
        if (mutation?.kind === "importFiles") {
          setImporting(false);
          // Selecting clears the notice, so open the first imported file before announcing.
          if (written[0]) select(written[0], files);
          setNotice(
            `Imported ${written.length} ${written.length === 1 ? "env file" : "env files"}.`,
          );
        }
        const current = selectedRef.current;
        if (mutation?.kind === "deleteFile" ? current === mutation.path : current === null) {
          const first = result.files[0]?.path;
          if (first) select(first, files);
          else setSelectedPath(null);
        }
      } catch (cause) {
        if (operation.signal.aborted) return;
        const failure = cause instanceof EnvFilesError ? cause.failure : "unknown";
        if (failure === "access") {
          setRecord(null);
          setDrafts(new Map());
          setError("access");
        } else if (failure === "changed") {
          setNeedsReload(true);
          setError("changed");
        } else if (failure === "unknown") {
          setNeedsReload(true);
          setError(update ? "saveUnconfirmed" : "loadFailed");
        } else setError(failure);
      } finally {
        if (active.current === operation) {
          active.current = null;
          setPending(null);
        }
      }
    },
    [record, request, select],
  );

  const loadRef = useRef(run);
  useEffect(() => {
    void loadRef.current();
    return () => {
      const operation = active.current;
      active.current = null;
      operation?.abort();
    };
  }, []);

  const disabled = pending !== null || needsReload;
  const submit = (mutation: RelayUpdateRepositoryEnvFiles["mutation"]) => {
    if (mutation.kind !== "importFiles" && drafts.get(mutation.path)?.conflict) return;
    if (record && !disabled) void run({ expectedRevision: record.revision, mutation });
  };
  const draft = selectedPath === null ? undefined : drafts.get(selectedPath);
  const pathIssue = newPath === null ? undefined : newPathIssue(newPath, paths);

  const recovery =
    error || needsReload ? (
      <WorkflowAlert
        title={error === "changed" ? "Env files changed" : "Could not update env files"}
        actions={
          needsReload ? (
            <Button
              variant="outline"
              size="sm"
              disabled={pending !== null}
              onClick={() => void run()}
            >
              Reload files
            </Button>
          ) : undefined
        }
      >
        {error === "changed"
          ? "Someone else changed these files. Reload them before saving again; your edits stay."
          : error
            ? errorMessages[error]
            : null}
      </WorkflowAlert>
    ) : null;

  return (
    <>
      <div className="flex min-h-0 flex-1 max-sm:flex-col">
        <div className="flex w-60 shrink-0 flex-col border-e max-sm:max-h-56 max-sm:w-full max-sm:border-e-0 max-sm:border-b">
          <div className="flex min-h-10 items-center justify-between gap-2 border-b px-3">
            <span className="text-xs font-medium">Files</span>
            <div className="flex gap-1">
              {checkouts.length > 0 ? (
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  aria-label="Import from checkout"
                  disabled={disabled || record === null || importing}
                  onClick={() => {
                    // Importing replaces the files it touches, so unsaved edits come first. A
                    // disabled button could not say why, so the click explains it instead.
                    if (statuses.length > 0) {
                      setNotice("Save or discard your edits before importing.");
                      return;
                    }
                    setImporting(true);
                    setNewPath(null);
                    setNotice(null);
                  }}
                >
                  <DownloadIcon aria-hidden />
                  Import
                </Button>
              ) : null}
              <Button
                type="button"
                variant="ghost"
                size="sm"
                aria-label="Add env file"
                disabled={disabled || record === null || newPath !== null || importing}
                onClick={() => setNewPath("")}
              >
                <PlusIcon aria-hidden />
                File
              </Button>
            </div>
          </div>
          {newPath !== null ? (
            <div className="space-y-1.5 border-b p-3">
              <Label htmlFor={pathFieldId}>New file path</Label>
              <Input
                id={pathFieldId}
                nativeInput
                size="sm"
                autoFocus
                autoComplete="off"
                spellCheck={false}
                placeholder="apps/web/.env"
                aria-invalid={(newPath !== "" && pathIssue !== undefined) || undefined}
                aria-describedby={`${pathFieldId}-hint`}
                value={newPath}
                onChange={(event) => setNewPath(event.currentTarget.value)}
              />
              <p
                id={`${pathFieldId}-hint`}
                className={
                  newPath !== "" && pathIssue
                    ? "text-xs text-destructive"
                    : "text-xs text-muted-foreground"
                }
              >
                {newPath !== "" && pathIssue ? pathIssue : "Relative to the repository root."}
              </p>
              <div className="flex justify-end gap-2">
                <Button type="button" variant="ghost" size="sm" onClick={() => setNewPath(null)}>
                  Cancel
                </Button>
                <Button
                  type="button"
                  size="sm"
                  disabled={pathIssue !== undefined}
                  onClick={() => {
                    const path = newPath;
                    setDrafts((current) =>
                      new Map(current).set(path, { path, rows: [emptyRow()] }),
                    );
                    setSelectedPath(path);
                    setNewPath(null);
                    setNotice(null);
                  }}
                >
                  Add file
                </Button>
              </div>
            </div>
          ) : null}
          {paths.length > 0 ? (
            <EnvFileTree
              paths={paths}
              statuses={statuses}
              selectedPath={selectedPath}
              onSelect={(path) => {
                setImporting(false);
                select(path, savedByPath);
              }}
            />
          ) : record ? (
            <p className="p-3 text-sm text-muted-foreground">No env files yet.</p>
          ) : null}
        </div>
        <div className="min-h-0 min-w-0 flex-1 space-y-3 overflow-y-auto px-4 py-3">
          {pending === "load" ? (
            <p role="status" className="text-sm text-muted-foreground">
              Loading env files…
            </p>
          ) : null}
          {notice ? (
            <p role="status" className="text-sm text-muted-foreground">
              {notice}
            </p>
          ) : null}
          {recovery}
          {importing && checkouts.length > 0 && record ? (
            <EnvFileImport
              checkouts={checkouts}
              record={record}
              disabled={disabled}
              saving={pending === "save"}
              onImport={submit}
              onCancel={() => setImporting(false)}
            />
          ) : draft ? (
            <EnvFileEditor
              key={draft.path}
              draft={draft}
              saved={savedByPath.get(draft.path)}
              disabled={disabled}
              saving={pending === "save"}
              onChange={(next) => setDrafts((current) => new Map(current).set(next.path, next))}
              onDiscard={() => {
                const saved = savedByPath.get(draft.path);
                setDrafts((current) => {
                  const next = new Map(current);
                  if (saved) next.set(draft.path, draftFromFile(saved));
                  else next.delete(draft.path);
                  return next;
                });
                if (!saved) setSelectedPath(null);
                setNotice(null);
              }}
              onSave={() => submit(saveFileMutation(draft))}
              onDelete={() => submit({ kind: "deleteFile", path: draft.path })}
            />
          ) : record && pending === null ? (
            <p className="text-sm text-muted-foreground">
              {paths.length > 0
                ? "Select a file to edit its keys."
                : "Add a file such as .env or apps/web/.env. Every VM workflow run writes it into the checkout before setup."}
            </p>
          ) : null}
        </div>
      </div>
      <div className="flex shrink-0 items-start gap-2 border-t px-6 py-3 text-xs text-muted-foreground">
        <InfoIcon aria-hidden className="size-3.5 shrink-0" />
        <p>
          Every VM workflow run in this repository writes these files before setup, unless the
          repository commits a file at the same path. Runs keep the files they started with.
        </p>
      </div>
    </>
  );
}

function EnvFileEditor({
  draft,
  saved,
  disabled: busy,
  saving,
  onChange,
  onDiscard,
  onSave,
  onDelete,
}: {
  readonly draft: EnvFileDraft;
  readonly saved: RelayRepositoryEnvFiles["files"][number] | undefined;
  readonly disabled: boolean;
  readonly saving: boolean;
  readonly onChange: (draft: EnvFileDraft) => void;
  readonly onDiscard: () => void;
  readonly onSave: () => void;
  readonly onDelete: () => void;
}) {
  const pasteId = useId();
  const [paste, setPaste] = useState<string | null>(null);
  const [pasteError, setPasteError] = useState<string | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<typeof saved>();
  const confirmDelete = saved && deleteTarget === saved;
  const { conflict } = draft;
  const disabled = busy || !!conflict;
  const issues = rowIssues(draft.rows);
  const blocker = fileIssue(draft);
  const changed = isDraftChanged(draft, saved);
  const updateRow = (id: string, update: (row: EnvDraftRow) => EnvDraftRow) =>
    onChange({ ...draft, rows: draft.rows.map((row) => (row.id === id ? update(row) : row)) });

  return (
    <section aria-label={draft.path} className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <code className="wrap-anywhere text-sm">{draft.path}</code>
        {saved && !confirmDelete ? (
          <Button
            type="button"
            variant="ghost-destructive"
            size="sm"
            disabled={disabled}
            onClick={() => setDeleteTarget(saved)}
          >
            Delete file
          </Button>
        ) : null}
      </div>
      {conflict ? (
        <WorkflowAlert
          title={`Resolve changes to ${draft.path}`}
          variant="warning"
          actions={
            <>
              {!conflict.fileChanged ? (
                <Button
                  variant="outline"
                  size="sm"
                  disabled={busy}
                  onClick={() => onChange({ path: draft.path, rows: conflict.savedRows })}
                >
                  Use saved values
                </Button>
              ) : null}
              <Button
                size="sm"
                disabled={busy}
                onClick={() => onChange({ path: draft.path, rows: conflict.localRows })}
              >
                {saved ? "Apply my edits" : "Recreate file"}
              </Button>
            </>
          }
        >
          {!saved
            ? "Someone deleted this file. To recreate it, enter any saved secrets again."
            : conflict.fileChanged
              ? "Someone created this file. Apply your edits to the saved file or discard your draft."
              : `Choose which edits to keep for ${conflict.names.join(", ")}. Saved secrets may have changed. Other edits are kept either way.`}
        </WorkflowAlert>
      ) : null}
      {confirmDelete ? (
        <WorkflowAlert
          title={`Delete ${draft.path}?`}
          variant="warning"
          actions={
            <>
              <Button variant="ghost" size="sm" onClick={() => setDeleteTarget(undefined)}>
                Cancel
              </Button>
              <Button variant="destructive" size="sm" disabled={disabled} onClick={onDelete}>
                Delete file
              </Button>
            </>
          }
        >
          Future workflow runs will no longer write this file. Runs that already started keep it.
        </WorkflowAlert>
      ) : null}
      {draft.rows.length > 0 ? (
        <ul className="space-y-2">
          {draft.rows.map((row, index) => (
            <EnvKeyRow
              key={row.id}
              row={row}
              label={row.name || `key ${index + 1}`}
              issues={issues.get(row.id)}
              disabled={disabled}
              onChange={(update) => updateRow(row.id, update)}
              onRemove={() =>
                onChange({ ...draft, rows: draft.rows.filter((item) => item.id !== row.id) })
              }
            />
          ))}
        </ul>
      ) : null}
      {blocker ? (
        <p
          className={
            draft.rows.length > 0 ? "text-xs text-destructive" : "text-sm text-muted-foreground"
          }
        >
          {blocker}
        </p>
      ) : null}
      {paste !== null ? (
        <div className="space-y-1.5">
          <Label htmlFor={pasteId}>Paste .env lines</Label>
          <Textarea
            id={pasteId}
            size="sm"
            autoComplete="off"
            spellCheck={false}
            placeholder={"PORT=4000\nDATABASE_URL=postgres://…"}
            value={paste}
            disabled={disabled}
            onChange={(event) => {
              setPaste(event.currentTarget.value);
              setPasteError(null);
            }}
          />
          {pasteError ? <p className="text-xs text-destructive">{pasteError}</p> : null}
          <div className="flex justify-end gap-2">
            <Button type="button" variant="ghost" size="sm" onClick={() => setPaste(null)}>
              Cancel
            </Button>
            <Button
              type="button"
              size="sm"
              disabled={disabled || paste.trim() === ""}
              onClick={() => {
                const parsed = parseEnvFileText(paste);
                if (!parsed.entries?.length) {
                  setPasteError(parsed.error ?? "Paste at least one NAME=value entry.");
                  return;
                }
                onChange(mergePastedKeys(draft, parsed.entries));
                setPaste(null);
              }}
            >
              Add keys
            </Button>
          </div>
        </div>
      ) : null}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex gap-2">
          <Button
            type="button"
            variant="outline"
            size="sm"
            aria-label="Add key"
            disabled={disabled}
            onClick={() => onChange({ ...draft, rows: [...draft.rows, emptyRow()] })}
          >
            <PlusIcon aria-hidden />
            Key
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            disabled={disabled || paste !== null}
            onClick={() => setPaste("")}
          >
            Paste lines
          </Button>
        </div>
        <div className="flex gap-2">
          {changed ? (
            <Button type="button" variant="ghost" size="sm" disabled={saving} onClick={onDiscard}>
              {saved ? "Discard" : "Discard file"}
            </Button>
          ) : null}
          <Button
            type="button"
            size="sm"
            disabled={disabled || !changed || issues.size > 0 || blocker !== undefined}
            onClick={onSave}
          >
            {saving ? "Saving…" : "Save file"}
          </Button>
        </div>
      </div>
    </section>
  );
}

function EnvKeyRow({
  row,
  label,
  issues,
  disabled,
  onChange,
  onRemove,
}: {
  readonly row: EnvDraftRow;
  readonly label: string;
  readonly issues: { readonly name?: string; readonly value?: string } | undefined;
  readonly disabled: boolean;
  readonly onChange: (update: (row: EnvDraftRow) => EnvDraftRow) => void;
  readonly onRemove: () => void;
}) {
  const multiline = /\n/u.test(row.value);
  return (
    <li className="space-y-1">
      <div className="flex items-start gap-2">
        <div className="w-2/5 min-w-0">
          <Input
            nativeInput
            size="sm"
            autoComplete="off"
            spellCheck={false}
            placeholder="KEY"
            aria-label={`Key name for ${label}`}
            aria-invalid={issues?.name ? true : undefined}
            // A kept secret is stored under its name; replace it before renaming.
            readOnly={row.keep}
            disabled={disabled}
            value={row.name}
            onChange={(event) => {
              const name = event.currentTarget.value;
              onChange((current) => ({ ...current, name }));
            }}
          />
        </div>
        <div className="min-w-0 flex-1">
          {row.keep ? (
            <div className="flex min-h-8 items-center justify-between gap-2">
              <span className="text-sm text-muted-foreground">Saved secret</span>
              <Button
                type="button"
                variant="ghost"
                size="sm"
                aria-label={`Replace ${label}`}
                disabled={disabled}
                onClick={() => onChange((current) => ({ ...current, keep: false, value: "" }))}
              >
                Replace
              </Button>
            </div>
          ) : row.kind === "secret" && multiline ? (
            // A password field cannot hold line breaks, so a pasted multiline secret is only cleared.
            <div className="flex min-h-8 items-center justify-between gap-2">
              <span className="text-sm text-muted-foreground">Multiline secret pasted</span>
              <Button
                type="button"
                variant="ghost"
                size="sm"
                aria-label={`Clear secret value for ${label}`}
                disabled={disabled}
                onClick={() => onChange((current) => ({ ...current, value: "" }))}
              >
                Clear
              </Button>
            </div>
          ) : row.kind === "secret" ? (
            <Input
              nativeInput
              size="sm"
              type="password"
              autoComplete="new-password"
              aria-label={`Secret value for ${label}`}
              aria-invalid={issues?.value ? true : undefined}
              disabled={disabled}
              value={row.value}
              onChange={(event) => {
                const value = event.currentTarget.value;
                onChange((current) => ({ ...current, value }));
              }}
              onPaste={(event) => {
                // Password fields drop line breaks, so take multiline secrets from the clipboard.
                const pasted = event.clipboardData.getData("text").replace(/\r\n?/gu, "\n");
                if (!pasted.includes("\n")) return;
                event.preventDefault();
                onChange((current) => ({ ...current, value: pasted }));
              }}
            />
          ) : multiline ? (
            <Textarea
              size="sm"
              autoComplete="off"
              spellCheck={false}
              aria-label={`Value for ${label}`}
              aria-invalid={issues?.value ? true : undefined}
              disabled={disabled}
              value={row.value}
              onChange={(event) => {
                const value = event.currentTarget.value;
                onChange((current) => ({ ...current, value }));
              }}
            />
          ) : (
            <Input
              nativeInput
              size="sm"
              autoComplete="off"
              spellCheck={false}
              aria-label={`Value for ${label}`}
              aria-invalid={issues?.value ? true : undefined}
              disabled={disabled}
              value={row.value}
              onChange={(event) => {
                const value = event.currentTarget.value;
                onChange((current) => ({ ...current, value }));
              }}
              onPaste={(event) => {
                // A single-line field drops line breaks, so insert multiline text here; the
                // row then switches to a multiline field.
                const pasted = event.clipboardData.getData("text").replace(/\r\n?/gu, "\n");
                if (!pasted.includes("\n")) return;
                event.preventDefault();
                const { selectionStart, selectionEnd, value } = event.currentTarget;
                const start = selectionStart ?? value.length;
                const next = value.slice(0, start) + pasted + value.slice(selectionEnd ?? start);
                onChange((current) => ({ ...current, value: next }));
              }}
            />
          )}
        </div>
        <div className="flex min-h-8 items-center gap-1">
          <Switch
            size="sm"
            aria-label={`Secret ${label}`}
            checked={row.kind === "secret"}
            disabled={disabled}
            onCheckedChange={() => onChange(toggleSecret)}
          />
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            aria-label={`Remove ${label}`}
            disabled={disabled}
            onClick={onRemove}
          >
            <XIcon aria-hidden />
          </Button>
        </div>
      </div>
      {issues?.name || issues?.value ? (
        <p className="text-xs text-destructive">{issues.name ?? issues.value}</p>
      ) : row.kind === "secret" &&
        !row.keep &&
        row.value !== "" &&
        row.value.length < RELAY_ENV_SECRET_MASK_MIN_LENGTH ? (
        <p className="text-xs text-muted-foreground">
          Run output won't hide secrets shorter than {RELAY_ENV_SECRET_MASK_MIN_LENGTH} characters.
        </p>
      ) : null}
    </li>
  );
}

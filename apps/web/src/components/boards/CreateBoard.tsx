import { boardRequestError, type PolledStore } from "@t3tools/client-runtime/relay/board";
import type { WorkflowScope } from "@t3tools/client-runtime/relay/workflow-session";
import type { BoardSnapshot, BoardSource, CreateBoard } from "@t3tools/contracts/boards";
import { CopyIcon, KanbanIcon, PlusIcon } from "lucide-react";
import { useState } from "react";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Spinner } from "../ui/spinner";
import { WorkflowAlert } from "../workflows/WorkflowAlert";
import { useBoardSources, type BoardCall } from "./boardHooks";

export function NoBoard({
  scope,
  call,
  store,
  canEdit,
}: {
  scope: WorkflowScope;
  call: BoardCall;
  store: PolledStore<BoardSnapshot>;
  canEdit: boolean;
}) {
  const [pending, setPending] = useState<CreateBoard | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [copying, setCopying] = useState(false);
  const create = async (payload: CreateBoard) => {
    setPending(payload);
    setError(null);
    try {
      const created = await call((client, token) =>
        client.createBoard({ clerkToken: token, repositoryId: scope.repositoryId, payload }),
      );
      store.update(() => created);
      setCopying(false);
      void store.refresh();
    } catch (cause) {
      setError(boardRequestError(cause, "Could not create the board. Try again."));
    } finally {
      setPending(null);
    }
  };
  return (
    <div className="flex flex-col items-start gap-4 rounded-xl border border-dashed p-6">
      <div className="flex items-start gap-3">
        <KanbanIcon aria-hidden className="mt-0.5 size-5 shrink-0 text-muted-foreground" />
        <div className="space-y-1">
          <h2 className="text-sm font-semibold">This repository has no board yet</h2>
          <p className="text-sm text-muted-foreground">
            {canEdit
              ? "A board moves Linear issues through stages. Start with Todo and Done, or copy the stages of another repository's board."
              : "A repository maintainer or organization admin can create one."}
          </p>
        </div>
      </div>
      {error && !copying ? (
        <WorkflowAlert title="Could not create the board">{error}</WorkflowAlert>
      ) : null}
      {canEdit ? (
        <div className="flex flex-wrap gap-2">
          <Button disabled={pending !== null} onClick={() => void create({ kind: "empty" })}>
            <PlusIcon aria-hidden />
            Create board
          </Button>
          <Button
            variant="outline"
            disabled={pending !== null}
            onClick={() => {
              setError(null);
              setCopying(true);
            }}
          >
            <CopyIcon aria-hidden />
            Copy from repository
          </Button>
        </div>
      ) : null}
      <CopyBoardDialog
        open={copying}
        accountId={scope.accountId}
        repositoryId={scope.repositoryId}
        copyingFrom={pending?.kind === "copy" ? pending.repositoryId : null}
        error={copying ? error : null}
        onClose={() => {
          setCopying(false);
          setError(null);
        }}
        onCopy={(repositoryId) => void create({ kind: "copy", repositoryId })}
      />
    </div>
  );
}

function CopyBoardDialog({
  open,
  accountId,
  repositoryId,
  copyingFrom,
  error,
  onClose,
  onCopy,
}: {
  open: boolean;
  accountId: string;
  repositoryId: string;
  copyingFrom: string | null;
  error: string | null;
  onClose: () => void;
  onCopy: (repositoryId: string) => void;
}) {
  const { sources, error: loadError, refresh } = useBoardSources(open ? accountId : null);
  const choices = sources?.filter((source) => source.repositoryId !== repositoryId) ?? null;
  return (
    <Dialog open={open} onOpenChange={(next) => (next ? undefined : onClose())}>
      <DialogPopup>
        <DialogHeader>
          <DialogTitle>Copy a board</DialogTitle>
          <DialogDescription>
            The copy gets the same stages, steps and routes. Intake starts off and cards are not
            copied.
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <CopySources
            choices={choices}
            loadError={loadError}
            copyingFrom={copyingFrom}
            onRetry={() => void refresh()}
            onCopy={onCopy}
          />
          {error ? (
            <p role="alert" className="mt-3 text-sm text-destructive-foreground">
              {error}
            </p>
          ) : null}
        </DialogPanel>
        <DialogFooter>
          <Button variant="outline" onClick={onClose}>
            Cancel
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}

function CopySources({
  choices,
  loadError,
  copyingFrom,
  onRetry,
  onCopy,
}: {
  choices: ReadonlyArray<BoardSource> | null;
  loadError: string | null;
  copyingFrom: string | null;
  onRetry: () => void;
  onCopy: (repositoryId: string) => void;
}) {
  if (loadError)
    return (
      <WorkflowAlert
        title="Could not load boards"
        actions={
          <Button variant="outline" size="sm" onClick={onRetry}>
            Retry
          </Button>
        }
      >
        {loadError}
      </WorkflowAlert>
    );
  if (choices === null) return <Spinner />;
  if (choices.length === 0)
    return (
      <p className="text-sm text-muted-foreground">
        No other repository you can see has a board yet.
      </p>
    );
  return (
    <ul className="flex flex-col divide-y rounded-lg border">
      {choices.map((source) => (
        <li
          key={source.repositoryId}
          className="flex items-center justify-between gap-3 px-3 py-2 text-sm"
        >
          <span className="min-w-0">
            <span className="block truncate font-medium">{source.repositoryName}</span>
            <span className="text-xs text-muted-foreground">
              {source.stageCount === 1 ? "1 stage" : `${source.stageCount} stages`}
            </span>
          </span>
          <Button
            size="sm"
            variant="outline"
            disabled={copyingFrom !== null}
            onClick={() => onCopy(source.repositoryId)}
          >
            {copyingFrom === source.repositoryId ? (
              <>
                <Spinner aria-hidden />
                Copying…
              </>
            ) : (
              "Copy"
            )}
          </Button>
        </li>
      ))}
    </ul>
  );
}

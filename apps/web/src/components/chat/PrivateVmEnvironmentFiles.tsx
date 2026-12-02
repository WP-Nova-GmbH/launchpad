import type {
  EnvironmentId,
  ThreadVmMoveEnvironmentFilesInput,
  ThreadVmMoveEnvironmentFilesResult,
} from "@t3tools/contracts";
import { ChevronDownIcon, FileLock2Icon } from "lucide-react";
import { useEffect, useId, useState } from "react";

import { threadVmControls } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
import { Dialog, DialogDescription, DialogHeader, DialogPopup, DialogTitle } from "../ui/dialog";

export function DraftPrivateVmEnvironmentFilesDialog(
  props: Omit<Parameters<typeof PrivateVmEnvironmentFiles>[0], "actionLabel">,
) {
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) props.onCancel();
      }}
    >
      <DialogPopup showCloseButton={false}>
        <DialogHeader>
          <DialogTitle>New private VM</DialogTitle>
          <DialogDescription>Starts when you send your first message.</DialogDescription>
        </DialogHeader>
        <div className="px-6 pb-6">
          <PrivateVmEnvironmentFiles {...props} actionLabel="Use private VM" />
        </div>
      </DialogPopup>
    </Dialog>
  );
}

export function PrivateVmEnvironmentFiles({
  environmentId,
  target,
  initialSelection,
  actionLabel,
  disabled,
  onCancel,
  onConfirm,
}: {
  environmentId: EnvironmentId;
  target: ThreadVmMoveEnvironmentFilesInput;
  initialSelection?: ThreadVmMoveEnvironmentFilesResult;
  actionLabel: string;
  disabled?: boolean;
  onCancel: () => void;
  onConfirm: (selection: ThreadVmMoveEnvironmentFilesResult) => void;
}) {
  const listFiles = useAtomCommand(threadVmControls.listMoveEnvironmentFiles, {
    reportFailure: false,
  });
  const [listing, setListing] = useState<ThreadVmMoveEnvironmentFilesResult | null>();
  const [checked, setChecked] = useState(() => new Set<string>());
  const files = listing?.files ?? [];
  const selected = files.filter((file) => checked.has(file));
  const allSelected = selected.length === files.length;
  const loading = listing === undefined;
  const itemId = useId();
  const threadId = "threadId" in target ? target.threadId : undefined;
  const projectId = "projectId" in target ? target.projectId : undefined;

  useEffect(() => {
    if (!loading) return;
    let active = true;
    void listFiles({ environmentId, input: threadId ? { threadId } : { projectId: projectId! } })
      .then((result) => {
        if (!active) return;
        const next = result._tag === "Success" ? result.value : null;
        setChecked(
          new Set(
            next && initialSelection?.checkoutKey === next.checkoutKey
              ? initialSelection.files
              : [],
          ),
        );
        setListing(next);
      })
      .catch(() => {
        if (active) setListing(null);
      });
    return () => {
      active = false;
    };
  }, [environmentId, initialSelection, listFiles, loading, projectId, threadId]);

  return (
    <div className="space-y-3">
      {listing === undefined ? (
        <p role="status" className="text-sm text-muted-foreground">
          Looking for .env files…
        </p>
      ) : listing === null ? (
        <p role="status" className="text-sm text-muted-foreground">
          Couldn’t list .env files. Retry the check or update the source machine’s server.
        </p>
      ) : files.length === 0 ? (
        <p role="status" className="text-sm text-muted-foreground">
          No ignored .env files found in this checkout.
        </p>
      ) : (
        <details className="group border-y border-border">
          <summary className="flex min-h-11 cursor-pointer list-none items-center gap-2 rounded-md px-2 py-2 text-sm hover:bg-muted/60 [&::-webkit-details-marker]:hidden">
            <FileLock2Icon className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
            <span className="flex-1 font-medium">Copy ignored .env files</span>
            <span aria-live="polite" className="text-right text-xs text-muted-foreground">
              {selected.length
                ? `${selected.length} of ${files.length} selected`
                : "Keep on source"}
            </span>
            <ChevronDownIcon
              className="size-4 shrink-0 text-muted-foreground group-open:rotate-180"
              aria-hidden="true"
            />
          </summary>
          <fieldset className="min-w-0 pb-2 ps-6 pe-2">
            <legend className="sr-only">Files to copy to the VM</legend>
            <label className="flex min-h-10 items-center gap-2 border-b border-border px-2 text-sm font-medium hover:bg-muted/60">
              <Checkbox
                aria-labelledby={`${itemId}-all`}
                checked={allSelected}
                indeterminate={selected.length > 0 && !allSelected}
                disabled={disabled}
                onCheckedChange={(includeAll) => setChecked(new Set(includeAll ? files : []))}
              />
              <span id={`${itemId}-all`}>
                Select all {files.length} {files.length === 1 ? "file" : "files"}
              </span>
            </label>
            <div className="max-h-48 overflow-y-auto p-0.5">
              {files.map((file, index) => {
                const labelId = `${itemId}-${index}`;
                return (
                  <label
                    key={file}
                    className="flex min-h-10 items-center gap-2 rounded-md px-2 py-1.5 hover:bg-muted/60"
                  >
                    <Checkbox
                      aria-labelledby={labelId}
                      checked={checked.has(file)}
                      disabled={disabled}
                      onCheckedChange={(includeFile) => {
                        setChecked((previous) => {
                          const next = new Set(previous);
                          if (includeFile) next.add(file);
                          else next.delete(file);
                          return next;
                        });
                      }}
                    />
                    <span id={labelId} className="min-w-0 break-all font-mono text-xs">
                      {file}
                    </span>
                  </label>
                );
              })}
            </div>
          </fieldset>
        </details>
      )}
      <div className="flex flex-wrap justify-end gap-2">
        <Button type="button" size="sm" variant="ghost" onClick={onCancel}>
          Cancel
        </Button>
        {listing === null ? (
          <Button type="button" size="sm" disabled={disabled} onClick={() => setListing(undefined)}>
            Retry file check
          </Button>
        ) : (
          <Button
            type="button"
            size="sm"
            disabled={disabled || listing === undefined}
            onClick={() => {
              if (listing) onConfirm({ ...listing, files: selected });
            }}
          >
            {actionLabel}
          </Button>
        )}
      </div>
    </div>
  );
}

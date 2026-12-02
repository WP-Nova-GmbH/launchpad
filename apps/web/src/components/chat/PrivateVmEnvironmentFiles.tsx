import type {
  EnvironmentId,
  ProjectId,
  ThreadVmMoveEnvironmentFilesInput,
  ThreadVmMoveEnvironmentFilesResult,
} from "@t3tools/contracts";
import { threadVmMoveEnvironmentFileListingFailure } from "@t3tools/client-runtime/relay/threadMoveSubmission";
import { useEffect, useEffectEvent, useId, useState } from "react";

import { vmEnvironmentFileMemory } from "../../state/thread-move-submissions";
import { threadVmControls } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
import { Dialog, DialogDescription, DialogHeader, DialogPopup, DialogTitle } from "../ui/dialog";

export function DraftPrivateVmEnvironmentFilesDialog(
  props: Omit<Parameters<typeof PrivateVmEnvironmentFiles>[0], "actionLabel" | "cancelLabel">,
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
  projectId = "projectId" in target ? target.projectId : undefined,
  sourceLabel,
  initialSelection,
  actionLabel,
  cancelLabel = "Cancel",
  disabled,
  reselect = false,
  onCancel,
  onConfirm,
}: {
  environmentId: EnvironmentId;
  target: ThreadVmMoveEnvironmentFilesInput;
  /** Remembers the choice for this project. */
  projectId?: ProjectId | undefined;
  /** The machine that keeps every file the user leaves unchecked. */
  sourceLabel: string;
  initialSelection?: ThreadVmMoveEnvironmentFilesResult;
  actionLabel: string;
  cancelLabel?: string;
  disabled?: boolean;
  reselect?: boolean;
  onCancel: () => void;
  /**
   * A first move continues automatically when the checkout has no ignored .env files.
   * `null` moves without a file selection; the server then keeps every ignored file local.
   */
  onConfirm: (selection: ThreadVmMoveEnvironmentFilesResult | null) => void;
}) {
  const listFiles = useAtomCommand(threadVmControls.listMoveEnvironmentFiles, {
    reportFailure: false,
  });
  const [listing, setListing] = useState<ThreadVmMoveEnvironmentFilesResult | null>();
  const [failure, setFailure] =
    useState<ReturnType<typeof threadVmMoveEnvironmentFileListingFailure>>();
  const [checked, setChecked] = useState(() => new Set<string>());
  const files = listing?.files ?? [];
  const selected = files.filter((file) => checked.has(file));
  const allSelected = selected.length === files.length;
  const loading = listing === undefined;
  const itemId = useId();
  const threadId = "threadId" in target ? target.threadId : undefined;
  const targetProjectId = "projectId" in target ? target.projectId : undefined;
  const confirm = useEffectEvent(onConfirm);

  useEffect(() => {
    if (!loading) return;
    let active = true;
    void (async () => {
      const result = await listFiles({
        environmentId,
        input: threadId ? { threadId } : { projectId: targetProjectId! },
      });
      if (result._tag === "Failure") {
        if (!active) return;
        setFailure(threadVmMoveEnvironmentFileListingFailure(result.cause));
        setListing(null);
        return;
      }
      const next = result.value;
      // Nothing to choose: continue as if the user confirmed an empty choice.
      if (next.files.length === 0 && !reselect) {
        if (active) confirm(next);
        return;
      }
      const preselected =
        initialSelection?.checkoutKey === next.checkoutKey
          ? initialSelection.files
          : projectId
            ? await vmEnvironmentFileMemory.read(environmentId, projectId, next.files)
            : [];
      if (!active) return;
      setChecked(new Set(preselected));
      setFailure(undefined);
      setListing(next);
    })().catch(() => {
      if (!active) return;
      setFailure(threadVmMoveEnvironmentFileListingFailure(undefined));
      setListing(null);
    });
    return () => {
      active = false;
    };
  }, [
    environmentId,
    initialSelection,
    listFiles,
    loading,
    projectId,
    reselect,
    targetProjectId,
    threadId,
  ]);

  return (
    <div className="space-y-3">
      {reselect && (
        <p className="text-sm text-muted-foreground">
          Git-tracked and other non-ignored .env files will be copied.
        </p>
      )}
      {listing === null ? (
        <p role="status" className="text-sm text-muted-foreground">
          {failure?.message}
        </p>
      ) : listing === undefined ? (
        <p role="status" className="text-sm text-muted-foreground">
          Looking for .env files…
        </p>
      ) : files.length > 0 ? (
        <fieldset className="min-w-0 space-y-2">
          <div className="flex items-baseline justify-between gap-2">
            <legend className="text-sm font-medium">Copy ignored .env files</legend>
            <span aria-live="polite" className="text-right text-xs text-muted-foreground">
              {selected.length
                ? `${selected.length} of ${files.length} selected`
                : `Stays on ${sourceLabel}`}
            </span>
          </div>
          <p className="text-xs text-muted-foreground">
            Other Git-ignored files, like dependencies and build output, stay on {sourceLabel}.
          </p>
          <div className="border-y border-border">
            {files.length > 1 ? (
              <label className="flex min-h-10 items-center gap-2 border-b border-border px-2 text-sm font-medium hover:bg-muted/60">
                <Checkbox
                  aria-labelledby={`${itemId}-all`}
                  checked={allSelected}
                  indeterminate={selected.length > 0 && !allSelected}
                  disabled={disabled}
                  onCheckedChange={(includeAll) => setChecked(new Set(includeAll ? files : []))}
                />
                <span id={`${itemId}-all`}>Select all {files.length} files</span>
              </label>
            ) : null}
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
          </div>
        </fieldset>
      ) : (
        <p className="text-sm text-muted-foreground">There are no ignored .env files to choose.</p>
      )}
      <div className="flex flex-wrap justify-end gap-2">
        <Button type="button" size="sm" variant="ghost" onClick={onCancel}>
          {cancelLabel}
        </Button>
        {listing === null ? (
          <>
            <Button
              type="button"
              size="sm"
              variant={failure?.canMoveWithoutFiles ? "outline" : "default"}
              disabled={disabled}
              onClick={() => setListing(undefined)}
            >
              Retry file check
            </Button>
            {failure?.canMoveWithoutFiles ? (
              <Button type="button" size="sm" disabled={disabled} onClick={() => onConfirm(null)}>
                {reselect ? "Continue without ignored .env files" : "Continue without .env files"}
              </Button>
            ) : null}
          </>
        ) : (
          <Button
            type="button"
            size="sm"
            disabled={disabled || listing === undefined}
            onClick={() => {
              if (!listing) return;
              if (projectId) void vmEnvironmentFileMemory.write(environmentId, projectId, selected);
              onConfirm({ ...listing, files: selected });
            }}
          >
            {reselect && files.length === 0 ? "Continue" : actionLabel}
          </Button>
        )}
      </div>
    </div>
  );
}

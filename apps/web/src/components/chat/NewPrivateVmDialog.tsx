import type { ThreadVmMoveEnvironmentFilesResult, ThreadVmStartFrom } from "@t3tools/contracts";

import { Dialog, DialogDescription, DialogHeader, DialogPopup, DialogTitle } from "../ui/dialog";
import { PrivateVmEnvironmentFiles } from "./PrivateVmEnvironmentFiles";
import { PrivateVmStartFrom, usePrivateVmStartFrom } from "./PrivateVmStartFrom";
import type { PrivateVmRepository } from "./PrivateVmStartFrom.logic";

export function NewPrivateVmDialog({
  cwd,
  repository,
  localBranch,
  uncommittedChanges,
  initialStartFrom,
  onConfirm,
  ...props
}: Omit<
  Parameters<typeof PrivateVmEnvironmentFiles>[0],
  "actionLabel" | "cancelLabel" | "autoConfirm" | "blockedReason" | "onConfirm"
> & {
  cwd: string;
  repository: PrivateVmRepository | null;
  localBranch: string | null;
  uncommittedChanges: number;
  initialStartFrom?: ThreadVmStartFrom | undefined;
  onConfirm: (
    selection: ThreadVmMoveEnvironmentFilesResult | null,
    startFrom: ThreadVmStartFrom | undefined,
  ) => void;
}) {
  const start = usePrivateVmStartFrom({
    environmentId: props.environmentId,
    cwd,
    repository,
    initial: initialStartFrom,
  });
  const { resolution } = start;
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
        <div className="space-y-5 px-6 pb-6">
          <PrivateVmStartFrom
            start={start}
            localBranch={localBranch}
            uncommittedChanges={uncommittedChanges}
            disabled={props.disabled}
          />
          <PrivateVmEnvironmentFiles
            {...props}
            actionLabel="Use private VM"
            autoConfirm={false}
            blockedReason={resolution.blockedReason}
            onConfirm={(selection) => {
              if (resolution.blockedReason === null) onConfirm(selection, resolution.startFrom);
            }}
          />
        </div>
      </DialogPopup>
    </Dialog>
  );
}

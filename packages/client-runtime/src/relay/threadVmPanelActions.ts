import type {
  RelayThreadVmBackupRecoveryCandidate,
  RelayThreadVmStatus,
} from "@t3tools/contracts/relay";
import { squashAtomCommandFailure, type AtomCommandResult } from "../state/runtime.ts";
import type { ThreadVmControlAction, ThreadVmPrimaryAction } from "./threadVmControls.ts";

export function currentThreadVmBackup(
  status: RelayThreadVmStatus | null,
  backup: RelayThreadVmBackupRecoveryCandidate | null,
) {
  return status &&
    backup?.available &&
    backup.generation === status.generation &&
    backup.sourceAllocationId === status.allocation?.allocationId &&
    backup.backupOperationId &&
    backup.capturedAt &&
    backup.nativeCheckpointOperationId
    ? {
        sourceAllocationId: backup.sourceAllocationId,
        backupOperationId: backup.backupOperationId,
        capturedAt: backup.capturedAt,
        nativeCheckpointOperationId: backup.nativeCheckpointOperationId,
      }
    : null;
}

const deletionUnconfirmed = "Couldn’t confirm the delete. Try again.";

export type ThreadVmPanelAction =
  | ThreadVmPrimaryAction
  | "open_preview"
  | "check_backup"
  | "restore_backup"
  | "confirm_reset"
  | "delete";

/** Actions target the displayed VM generation. A closed dialog ignores outstanding preview and backup reads. */
export async function runThreadVmPanelAction(
  action: ThreadVmPanelAction,
  panel: {
    status: RelayThreadVmStatus | null;
    selectedBackup: ReturnType<typeof currentThreadVmBackup>;
    busy: boolean;
    currentDialogRevision: () => number;
    openConfirmation: (kind: string) => void;
    setError: (error: string | null) => void;
    setBusy: (busy: boolean) => void;
    setBackup: (backup: RelayThreadVmBackupRecoveryCandidate | null) => void;
    readPreview: () => Promise<AtomCommandResult<{ url: string }, unknown>>;
    openLink: (url: string) => Promise<unknown>;
    readBackup: (
      generation: number,
      allocationId: string,
    ) => Promise<AtomCommandResult<RelayThreadVmBackupRecoveryCandidate | null, unknown>>;
    randomUUID: () => string;
    run: (action: ThreadVmControlAction) => void;
    deleteThread: () => Promise<AtomCommandResult<unknown, unknown>>;
    closeConfirmation: () => void;
    refresh: () => void;
  },
) {
  const { status, selectedBackup, run, randomUUID } = panel;
  const allocationRequest = (generation: number) => ({
    operationId: randomUUID(),
    allocationId: randomUUID(),
    expectedGeneration: generation,
  });

  switch (action) {
    case "open_preview": {
      if (panel.busy) return;
      const openedAt = panel.currentDialogRevision();
      panel.setBusy(true);
      panel.setError(null);
      try {
        const result = await panel.readPreview();
        if (panel.currentDialogRevision() !== openedAt) return;
        if (result._tag === "Failure") {
          const failure = squashAtomCommandFailure(result);
          panel.setError(
            failure instanceof Error ? failure.message : "The VM preview could not be opened.",
          );
          return;
        }
        await panel.openLink(result.value.url);
      } catch {
        if (panel.currentDialogRevision() === openedAt)
          panel.setError("The VM preview could not be opened.");
      } finally {
        panel.setBusy(false);
      }
      return;
    }
    case "check_backup": {
      if (panel.busy || !status || !status.allocation) return;
      panel.openConfirmation("backup");
      const openedAt = panel.currentDialogRevision();
      panel.setBusy(true);
      panel.setError(null);
      panel.setBackup(null);
      try {
        const result = await panel.readBackup(status.generation, status.allocation.allocationId);
        if (result._tag === "Failure") throw squashAtomCommandFailure(result);
        if (panel.currentDialogRevision() !== openedAt) return;
        panel.setBackup(result.value);
      } catch (cause) {
        if (panel.currentDialogRevision() === openedAt)
          panel.setError(
            cause instanceof Error ? cause.message : "Could not check the saved backup.",
          );
      } finally {
        panel.setBusy(false);
      }
      return;
    }
    case "restore":
      if (!status?.savedDisk?.operationId) return;
      run({
        type: "restore",
        payload: {
          ...allocationRequest(status.generation),
          savedDiskOperationId: status.savedDisk.operationId,
        },
      });
      return;
    case "confirm_reset":
      if (!status) return;
      if (!status.repository) {
        panel.setError("This thread has no retained repository upload to reset from.");
        return;
      }
      run({
        type: "reset",
        payload: {
          ...allocationRequest(status.generation),
          canonicalKey: status.repository.canonicalKey,
          branch: status.repository.branch,
          revision: status.repository.revision,
        },
      });
      return;
    case "delete": {
      if (panel.busy || !status) return;
      const openedAt = panel.currentDialogRevision();
      panel.setBusy(true);
      panel.setError(null);
      try {
        const result = await panel.deleteThread();
        if (panel.currentDialogRevision() !== openedAt) return;
        if (result._tag === "Success") return panel.closeConfirmation();
        const failure = squashAtomCommandFailure(result);
        panel.setError(failure instanceof Error ? failure.message : deletionUnconfirmed);
      } catch {
        if (panel.currentDialogRevision() === openedAt) panel.setError(deletionUnconfirmed);
      } finally {
        panel.setBusy(false);
      }
      return;
    }
    case "restore_backup":
      if (status && selectedBackup)
        run({
          type: "restore_backup",
          payload: {
            ...allocationRequest(status.generation),
            backup: selectedBackup,
          },
        });
      return;
    case "check":
      return panel.refresh();
    case "resume":
    case "cancel_setup":
      return run({ type: action });
    case "cancel_restore":
      if (status?.restore) run({ type: action, operationId: status.restore.operationId });
      return;
    case "cancel_reset":
      if (status?.reset) run({ type: action, operationId: status.reset.operationId });
      return;
    case "reset":
    case "sign_in":
    case "replace":
      return panel.openConfirmation(action === "replace" ? "replacement" : action);
  }
}

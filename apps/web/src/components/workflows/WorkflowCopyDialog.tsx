import { matchesWorkflowRepository, workflowRepositoryRemote } from "@t3tools/client-runtime/relay";
import type { WorkflowEditorDraft } from "@t3tools/client-runtime/relay/workflow-session";
import type { RelayRepositoryId, RelayRepositorySummary } from "@t3tools/contracts/relay";
import type { RepositoryWorkflow } from "@t3tools/contracts/workflows";
import { CheckIcon, FolderGit2Icon, GitBranchIcon, MonitorIcon } from "lucide-react";
import { useId, useState } from "react";
import { Button } from "../ui/button";
import {
  Combobox,
  ComboboxEmpty,
  ComboboxItem,
  ComboboxList,
  ComboboxPopup,
  ComboboxSearchInput,
  ComboboxTrigger,
} from "../ui/combobox";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { SelectButton } from "../ui/select";
import { WorkflowAlert } from "./WorkflowAlert";

export function WorkflowCopyDialog({
  source,
  sourceRepositoryId,
  repositories,
  destination,
  existingDraft,
  checkoutIssue,
  onRefreshCheckouts,
  busy,
  error,
  onSelectDestination,
  onOpenDestinationDraft,
  onClose,
  onCopy,
}: {
  source: RepositoryWorkflow;
  sourceRepositoryId: RelayRepositoryId;
  repositories: ReadonlyArray<RelayRepositorySummary>;
  destination: RelayRepositorySummary | undefined;
  existingDraft: WorkflowEditorDraft | undefined;
  checkoutIssue: "missing" | "unavailable" | null;
  onRefreshCheckouts: () => void;
  busy: boolean;
  error: string | null;
  onSelectDestination: (id: RelayRepositoryId) => void;
  onOpenDestinationDraft: () => void;
  onClose: () => void;
  onCopy: () => void;
}) {
  const [query, setQuery] = useState("");
  const labelId = useId();
  const identityId = useId();
  const selected = destination?.repository;
  const sameRepository = selected?.repositoryId === sourceRepositoryId;
  const retainedDraft = existingDraft?.baseline ? undefined : existingDraft;
  const save = existingDraft?.operation;
  const recovery = save?.state === "uncertain";
  const draftName = existingDraft?.definition.name.trim() || "the existing draft";
  const vm = source.definition.target.kind === "vm";
  const showTargetNote = selected && !sameRepository && !retainedDraft && !save && !checkoutIssue;
  const matches = repositories.filter(({ repository }) =>
    matchesWorkflowRepository(repository, query),
  );
  const identity = (
    <span id={identityId} className="flex min-w-0 items-center gap-2 py-1">
      <FolderGit2Icon aria-hidden className="size-4 shrink-0 text-muted-foreground" />
      <span className="min-w-0 flex-1">
        <span className="block wrap-anywhere whitespace-normal font-medium">
          {selected?.name ?? "Choose a repository"}
        </span>
        {selected?.canonicalKeys[0] ? (
          <span className="block wrap-anywhere whitespace-normal text-xs text-muted-foreground">
            {selected.canonicalKeys[0]}
          </span>
        ) : null}
      </span>
      {sameRepository ? (
        <span className="max-w-24 shrink-0 whitespace-normal text-right text-xs text-muted-foreground">
          Current repository
        </span>
      ) : null}
    </span>
  );

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <DialogPopup>
        <DialogHeader>
          <DialogTitle>Copy workflow</DialogTitle>
          <DialogDescription>
            Latest saved version of{" "}
            <strong className="font-medium text-foreground">{source.definition.name}</strong>
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <div role="group" aria-labelledby={labelId} className="space-y-1.5">
            <p id={labelId} className="text-sm font-medium">
              Destination repository
            </p>
            {repositories.length > 1 || (!selected && repositories.length > 0) ? (
              <Combobox
                items={matches}
                filter={null}
                value={destination ?? null}
                disabled={busy}
                autoHighlight
                inputValue={query}
                onInputValueChange={setQuery}
                onOpenChange={(open) => {
                  if (open) setQuery("");
                }}
                itemToStringLabel={({ repository }) => repository.name}
                isItemEqualToValue={(option, value) =>
                  option.repository.repositoryId === value.repository.repositoryId
                }
                onValueChange={(option) => {
                  if (option) onSelectDestination(option.repository.repositoryId);
                }}
              >
                <ComboboxTrigger
                  aria-labelledby={`${labelId} ${identityId}`}
                  render={<SelectButton />}
                >
                  {identity}
                </ComboboxTrigger>
                <ComboboxPopup aria-labelledby={labelId} className="w-(--anchor-width)">
                  <ComboboxSearchInput
                    aria-label="Search destination repositories"
                    placeholder="Search by name or remote path"
                    autoComplete="off"
                    spellCheck={false}
                  />
                  <ComboboxList aria-label="Destination repositories">
                    {(option: RelayRepositorySummary) => {
                      const { repository } = option;
                      return (
                        <ComboboxItem key={repository.repositoryId} value={option}>
                          <FolderGit2Icon aria-hidden />
                          <span className="grid min-w-0 flex-1 wrap-anywhere">
                            <span className="font-medium">{repository.name}</span>
                            <span className="text-xs text-muted-foreground">
                              {workflowRepositoryRemote(repository, query)}
                            </span>
                          </span>
                          {repository.repositoryId === sourceRepositoryId ? (
                            <span className="max-w-24 text-right text-xs text-muted-foreground">
                              Current repository
                            </span>
                          ) : null}
                          {repository.repositoryId === selected?.repositoryId ? (
                            <CheckIcon aria-hidden />
                          ) : null}
                        </ComboboxItem>
                      );
                    }}
                  </ComboboxList>
                  <ComboboxEmpty>No repositories match your search.</ComboboxEmpty>
                  <span role="status" className="sr-only">
                    {matches.length === 1
                      ? "1 repository found."
                      : matches.length > 1
                        ? `${matches.length} repositories found.`
                        : null}
                  </span>
                </ComboboxPopup>
              </Combobox>
            ) : selected ? (
              <div className="rounded-lg border px-3 py-1 text-sm">{identity}</div>
            ) : (
              <p className="text-sm text-muted-foreground">
                No destination repositories available.
              </p>
            )}
          </div>
          <div role="status" className={showTargetNote ? undefined : "sr-only"}>
            {showTargetNote ? (
              <p className="flex items-start gap-2 text-sm text-muted-foreground">
                {vm ? (
                  <GitBranchIcon aria-hidden className="mt-0.5 size-4 shrink-0" />
                ) : (
                  <MonitorIcon aria-hidden className="mt-0.5 size-4 shrink-0" />
                )}
                {vm
                  ? "The VM draft starts from the destination’s default branch."
                  : "Review the execution target in the destination draft."}
              </p>
            ) : null}
          </div>
          {retainedDraft || save ? (
            <WorkflowAlert
              title={
                recovery
                  ? existingDraft?.saveRecovery === "retryable"
                    ? "Destination draft wasn't saved"
                    : existingDraft?.saveRecovery === "conflict"
                      ? "Destination workflow changed"
                      : "Destination draft’s save is unconfirmed"
                  : "This repository already has a draft"
              }
              variant="warning"
            >
              {save?.state === "pending" ? (
                "Wait for the existing draft to finish saving before copying here."
              ) : recovery ? (
                <>
                  Open <strong className="font-medium">{draftName}</strong>{" "}
                  {existingDraft?.saveRecovery === "retryable"
                    ? "to retry its save."
                    : existingDraft?.saveRecovery === "conflict"
                      ? "to review the newer saved version."
                      : "to check whether its last save succeeded."}
                </>
              ) : (
                <>
                  Replacing <strong className="font-medium">{draftName}</strong> discards its
                  unsaved changes.
                </>
              )}
            </WorkflowAlert>
          ) : selected ? (
            <p className="text-sm text-muted-foreground">
              {sameRepository
                ? "The copy opens as an unsaved draft with automatic triggering off."
                : "Automatic triggering starts off."}
            </p>
          ) : null}
          {checkoutIssue ? (
            <WorkflowAlert
              title={
                checkoutIssue === "missing"
                  ? "Machine checkout required"
                  : "Could not load Machine checkouts"
              }
              variant="warning"
              actions={
                <Button size="sm" variant="outline" disabled={busy} onClick={onRefreshCheckouts}>
                  {checkoutIssue === "missing" ? "Refresh checkouts" : "Retry loading checkouts"}
                </Button>
              }
            >
              {checkoutIssue === "missing"
                ? "Enroll an organization machine with a checkout in the destination repository first."
                : "This workflow needs a Machine checkout in the destination repository."}
            </WorkflowAlert>
          ) : null}
          {error ? <WorkflowAlert title="Could not copy workflow">{error}</WorkflowAlert> : null}
        </DialogPanel>
        <DialogFooter>
          <Button variant="ghost" onClick={onClose}>
            {retainedDraft && !save ? "Keep existing draft" : "Cancel"}
          </Button>
          {recovery ? (
            <Button disabled={busy || !destination} onClick={onOpenDestinationDraft}>
              Open destination draft
            </Button>
          ) : (
            <Button
              variant={retainedDraft && !save ? "destructive" : "default"}
              disabled={busy || !destination || !!save || !!checkoutIssue}
              onClick={onCopy}
            >
              {busy ? "Reading saved workflow…" : retainedDraft ? "Replace draft" : "Create draft"}
            </Button>
          )}
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}

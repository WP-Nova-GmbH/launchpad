import { useAtomValue } from "@effect/atom-react";
import {
  addStage,
  boardDraftError,
  boardDraftOf,
  boardEditorAtom,
  boardEditorDirty,
  boardEditorKey,
  boardRequestError,
  isBoardConflict,
  moveStage,
  normalizedBoardDraft,
  openBoardEditor,
  reloadBoardEditor,
  removeStage,
  setBaseBranch,
  setLandingStage,
  settleBoardSave,
  updateBoardEditors,
  type BoardDraft,
  type BoardEditor as BoardEditorEntry,
  type PolledStore,
} from "@t3tools/client-runtime/relay/board";
import type { WorkflowScope } from "@t3tools/client-runtime/relay/workflow-session";
import { BOARD_MAX_STAGES, type Board, type BoardSnapshot } from "@t3tools/contracts/boards";
import type { WorkflowVmModelCatalog } from "@t3tools/contracts/workflows";
import { ArrowDownIcon, ArrowUpIcon, PlusIcon, Trash2Icon } from "lucide-react";
import { useEffect, useId, useState } from "react";
import { cn, randomUUID } from "../../lib/utils";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { workflowVmModelState } from "../settings/workflowModels";
import { Button } from "../ui/button";
import { Label } from "../ui/label";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Spinner } from "../ui/spinner";
import { WorkflowAlert } from "../workflows/WorkflowAlert";
import { WorkflowVmBaseBranch } from "../workflows/WorkflowVmBaseBranch";
import type { BoardCall } from "./boardHooks";
import { StageEditor, stageDefinition } from "./StageEditor";

function useVmModels(call: BoardCall, repositoryId: WorkflowScope["repositoryId"]) {
  const [models, setModels] = useState<WorkflowVmModelCatalog | null>(null);
  useEffect(() => {
    let current = true;
    call((client, token) => client.readWorkflowCatalog({ clerkToken: token, repositoryId })).then(
      (catalog) => {
        if (current) setModels(catalog.vmAuthoring?.models ?? null);
      },
      () => undefined,
    );
    return () => {
      current = false;
    };
  }, [call, repositoryId]);
  return models;
}

export function useBoardEditorEntry(scope: WorkflowScope, board: Board | null) {
  const key = boardEditorKey(scope);
  const state = useAtomValue(boardEditorAtom);
  useEffect(() => {
    if (!board) return;
    updateBoardEditors(appAtomRegistry, scope.accountId, (editors) => {
      const next = openBoardEditor(editors[key], board);
      return next === editors[key] ? editors : { ...editors, [key]: next };
    });
  }, [board, key, scope.accountId]);
  const entry = state.accountId === scope.accountId ? state.editors[key] : undefined;
  const change = (update: (entry: BoardEditorEntry) => BoardEditorEntry) =>
    updateBoardEditors(appAtomRegistry, scope.accountId, (editors) => {
      const current = editors[key];
      return current ? { ...editors, [key]: update(current) } : editors;
    });
  return { entry, change };
}

type EditorChange = ReturnType<typeof useBoardEditorEntry>["change"];

async function saveBoardDraft({
  scope,
  call,
  store,
  entry,
  change,
}: {
  scope: WorkflowScope;
  call: BoardCall;
  store: PolledStore<BoardSnapshot>;
  entry: BoardEditorEntry;
  change: EditorChange;
}) {
  const { repositoryId } = scope;
  change((current) => ({ ...current, saving: true, error: null }));
  try {
    const saved = await call((client, token) =>
      client.saveBoard({
        clerkToken: token,
        repositoryId,
        payload: {
          expectedRevision: entry.baseline.revision,
          definition: normalizedBoardDraft(entry.draft),
        },
      }),
    );
    const savedBoard = saved.board;
    if (savedBoard)
      change((current) => settleBoardSave(current, { kind: "saved", board: savedBoard }));
    store.update(() => saved);
    void store.refresh();
  } catch (cause) {
    const error = boardRequestError(cause, "Could not save the board. Try again.");
    if (!isBoardConflict(cause)) {
      change((current) => settleBoardSave(current, { kind: "refused", error }));
      return;
    }
    const latest = await call((client, token) =>
      client.readBoard({ clerkToken: token, repositoryId }),
    ).then(
      (snapshot) => snapshot.board,
      () => null,
    );
    change((current) => settleBoardSave(current, { kind: "stale", latest, error }));
  }
}

export function BoardEditor({
  scope,
  call,
  store,
  board,
}: {
  scope: WorkflowScope;
  call: BoardCall;
  store: PolledStore<BoardSnapshot>;
  board: Board;
}) {
  const vmModels = useVmModels(call, scope.repositoryId);
  const { entry, change } = useBoardEditorEntry(scope, board);
  const [selectedStageId, setSelectedStageId] = useState<string | null>(null);
  if (!entry) return <Spinner />;
  const { draft, saving } = entry;
  const selected =
    draft.stages.find((stage) => stage.stageId === selectedStageId) ?? draft.stages[0];
  const edit = (next: BoardDraft) =>
    change((current) => ({ ...current, draft: next, error: null }));
  const problem = boardDraftError(draft, (stage) => {
    const { issues } = workflowVmModelState(stageDefinition(stage, draft.baseBranch), vmModels);
    return issues[0]?.detail ?? null;
  });
  const dirty = boardEditorDirty(entry);
  const save = () => {
    if (saving || problem || !dirty) return;
    void saveBoardDraft({ scope, call, store, entry, change });
  };
  return (
    <form
      noValidate
      className="flex flex-col gap-4"
      onSubmit={(event) => {
        event.preventDefault();
        save();
      }}
    >
      <EditorStatus
        entry={entry}
        problem={problem}
        dirty={dirty}
        onReload={(keep) => change((current) => reloadBoardEditor(current, keep))}
      />
      <div className="grid gap-4 md:grid-cols-[minmax(0,16rem)_minmax(0,1fr)]">
        <StageList
          draft={draft}
          selectedStageId={selected?.stageId ?? null}
          disabled={saving}
          onSelect={setSelectedStageId}
          onChange={edit}
        />
        {selected ? (
          <div className="min-w-0 rounded-xl border p-4">
            <StageEditor
              key={selected.stageId}
              organizationId={scope.organizationId}
              draft={draft}
              stage={selected}
              vmModels={vmModels}
              disabled={saving}
              onChange={edit}
            />
          </div>
        ) : null}
      </div>
      <BoardWideSettings draft={draft} disabled={saving} onChange={edit} />
      <EditorActions
        dirty={dirty}
        saving={saving}
        blocked={problem !== null}
        onDiscard={() =>
          change((current) => ({ ...current, draft: boardDraftOf(current.baseline), error: null }))
        }
      />
    </form>
  );
}

function EditorActions({
  dirty,
  saving,
  blocked,
  onDiscard,
}: {
  dirty: boolean;
  saving: boolean;
  blocked: boolean;
  onDiscard: () => void;
}) {
  return (
    <div className="flex flex-wrap items-center justify-end gap-2 border-t pt-3">
      <Button type="button" variant="outline" disabled={!dirty || saving} onClick={onDiscard}>
        Discard changes
      </Button>
      <Button type="submit" disabled={!dirty || saving || blocked}>
        {saving ? "Saving…" : "Save board"}
      </Button>
    </div>
  );
}

function EditorStatus({
  entry,
  problem,
  dirty,
  onReload,
}: {
  entry: BoardEditorEntry;
  problem: string | null;
  dirty: boolean;
  onReload: (keepEdits: boolean) => void;
}) {
  if (entry.latest)
    return (
      <WorkflowAlert
        title="This board changed since you started editing"
        variant="warning"
        actions={
          <>
            <Button type="button" size="sm" onClick={() => onReload(true)}>
              Reload and keep my edits
            </Button>
            <Button type="button" size="sm" variant="outline" onClick={() => onReload(false)}>
              Reload and discard my edits
            </Button>
          </>
        }
      >
        Keeping your edits puts them on top of the latest board, so saving again replaces the other
        changes with yours.
      </WorkflowAlert>
    );
  if (entry.error)
    return <WorkflowAlert title="Could not save the board">{entry.error}</WorkflowAlert>;
  if (problem && dirty)
    return (
      <WorkflowAlert title="Fix this before saving" variant="warning" announce={false}>
        {problem}
      </WorkflowAlert>
    );
  return null;
}

function StageList({
  draft,
  selectedStageId,
  disabled,
  onSelect,
  onChange,
}: {
  draft: BoardDraft;
  selectedStageId: string | null;
  disabled: boolean;
  onSelect: (stageId: string) => void;
  onChange: (draft: BoardDraft) => void;
}) {
  return (
    <section aria-labelledby="board-stages" className="flex min-w-0 flex-col gap-2">
      <div className="flex items-center justify-between gap-2">
        <h2 id="board-stages" className="text-sm font-medium">
          Stages
        </h2>
        <Button
          type="button"
          size="xs"
          variant="outline"
          disabled={disabled || draft.stages.length >= BOARD_MAX_STAGES}
          onClick={() => {
            const stageId = randomUUID();
            onChange(addStage(draft, stageId));
            onSelect(stageId);
          }}
        >
          <PlusIcon aria-hidden />
          Add stage
        </Button>
      </div>
      <ol className="flex flex-col gap-1">
        {draft.stages.map((stage, index) => (
          <StageListItem
            key={stage.stageId}
            draft={draft}
            stage={stage}
            index={index}
            selected={stage.stageId === selectedStageId}
            disabled={disabled}
            onSelect={onSelect}
            onChange={onChange}
          />
        ))}
      </ol>
    </section>
  );
}

function StageListItem({
  draft,
  stage,
  index,
  selected,
  disabled,
  onSelect,
  onChange,
}: {
  draft: BoardDraft;
  stage: BoardDraft["stages"][number];
  index: number;
  selected: boolean;
  disabled: boolean;
  onSelect: (stageId: string) => void;
  onChange: (draft: BoardDraft) => void;
}) {
  return (
    <li
      className={cn(
        "flex items-center gap-1 rounded-md border ps-2.5",
        selected && "border-ring bg-accent",
      )}
    >
      <button
        type="button"
        aria-pressed={selected}
        onClick={() => onSelect(stage.stageId)}
        className="min-w-0 flex-1 cursor-pointer truncate py-1.5 text-left text-sm outline-none focus-visible:underline"
      >
        {stage.name || "Untitled stage"}
        <span className="ms-2 text-xs text-muted-foreground">
          {stage.steps.length === 0 ? "Holding" : `${stage.steps.length} steps`}
        </span>
      </button>
      <Button
        type="button"
        size="icon-xs"
        variant="ghost"
        aria-label={`Move ${stage.name} earlier`}
        disabled={disabled || index === 0}
        onClick={() => onChange(moveStage(draft, stage.stageId, -1))}
      >
        <ArrowUpIcon aria-hidden />
      </Button>
      <Button
        type="button"
        size="icon-xs"
        variant="ghost"
        aria-label={`Move ${stage.name} later`}
        disabled={disabled || index === draft.stages.length - 1}
        onClick={() => onChange(moveStage(draft, stage.stageId, 1))}
      >
        <ArrowDownIcon aria-hidden />
      </Button>
      <Button
        type="button"
        size="icon-xs"
        variant="ghost-destructive"
        aria-label={`Remove ${stage.name}`}
        disabled={disabled || draft.stages.length === 1}
        onClick={() => onChange(removeStage(draft, stage.stageId))}
      >
        <Trash2Icon aria-hidden />
      </Button>
    </li>
  );
}

function BoardWideSettings({
  draft,
  disabled,
  onChange,
}: {
  draft: BoardDraft;
  disabled: boolean;
  onChange: (draft: BoardDraft) => void;
}) {
  const id = useId();
  const landing = draft.stages.find((stage) => stage.stageId === draft.landingStageId);
  return (
    <section
      aria-labelledby={`${id}-board`}
      className="grid gap-4 rounded-xl border p-4 md:grid-cols-2"
    >
      <h2 id={`${id}-board`} className="text-sm font-medium md:col-span-2">
        Board
      </h2>
      <div className="grid content-start gap-1.5">
        <Label id={`${id}-landing`}>Landing stage</Label>
        <Select
          value={draft.landingStageId}
          disabled={disabled}
          onValueChange={(value) => {
            if (typeof value === "string") onChange(setLandingStage(draft, value));
          }}
        >
          <SelectTrigger aria-labelledby={`${id}-landing`}>
            <SelectValue>{landing?.name ?? "Choose a stage"}</SelectValue>
          </SelectTrigger>
          <SelectPopup>
            {draft.stages.map((stage) => (
              <SelectItem key={stage.stageId} value={stage.stageId}>
                {stage.name || "Untitled stage"}
              </SelectItem>
            ))}
          </SelectPopup>
        </Select>
        <p className="text-xs text-muted-foreground">New cards from Linear start here.</p>
      </div>
      <WorkflowVmBaseBranch
        id={`${id}-branch`}
        baseBranch={draft.baseBranch}
        disabled={disabled}
        registerField={() => undefined}
        onChange={(branch) => onChange(setBaseBranch(draft, branch))}
      />
    </section>
  );
}

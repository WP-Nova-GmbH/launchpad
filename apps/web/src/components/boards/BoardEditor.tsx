import { useAtomValue } from "@effect/atom-react";
import {
  boardDraftOf,
  boardDraftProblem,
  boardEditorAtom,
  boardEditorDirty,
  boardEditorKey,
  boardRequestError,
  isBoardConflict,
  normalizedBoardDraft,
  openBoardEditor,
  reloadBoardEditor,
  setBaseBranch,
  setLandingStage,
  settleBoardSave,
  updateBoardEditors,
  type BoardDraft,
  type BoardDraftProblem,
  type BoardEditor as BoardEditorEntry,
  type PolledStore,
} from "@t3tools/client-runtime/relay/board";
import type { WorkflowScope } from "@t3tools/client-runtime/relay/workflow-session";
import type { Board, BoardSnapshot } from "@t3tools/contracts/boards";
import type { WorkflowVmModelCatalog } from "@t3tools/contracts/workflows";
import { useEffect, useId, useState } from "react";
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
import { StageList } from "./StageList";
import { useFieldFocus, type RegisterField } from "./useFieldFocus";

function useVmModels(call: BoardCall, repositoryId: WorkflowScope["repositoryId"]) {
  const [models, setModels] = useState<WorkflowVmModelCatalog | null>(null);
  useEffect(() => {
    let current = true;
    call((client, token) => client.readVmModels({ clerkToken: token, repositoryId })).then(
      (catalog) => {
        if (current) setModels(catalog);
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

const draftProblem = (draft: BoardDraft, vmModels: WorkflowVmModelCatalog | null) =>
  boardDraftProblem(
    draft,
    (stage) =>
      workflowVmModelState(stageDefinition(stage, draft.baseBranch), vmModels).issues[0] ?? null,
  );

const problemFields = ({ stageId, stepId }: BoardDraftProblem) =>
  stepId
    ? [`step:${stepId}:model`, `step:${stepId}:title`, `stage:${stageId}:select`]
    : [`stage:${stageId}:select`];

type Selection = { readonly stageId: string | null; readonly stepId: string | null };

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
  const [selection, setSelection] = useState<Selection>({ stageId: null, stepId: null });
  const { registerField, requestFocus } = useFieldFocus();
  const problemId = useId();
  if (!entry) return <Spinner />;
  const { draft, saving } = entry;
  const selected =
    draft.stages.find((stage) => stage.stageId === selection.stageId) ?? draft.stages[0];
  const edit = (next: BoardDraft) =>
    change((current) => ({ ...current, draft: next, error: null }));
  const problem = draftProblem(draft, vmModels);
  const dirty = boardEditorDirty(entry);
  const shownProblem = dirty && !entry.latest && !entry.error ? problem : null;
  const save = () => {
    if (saving || problem || !dirty) return;
    void saveBoardDraft({ scope, call, store, entry, change });
  };
  const showProblem = (shown: BoardDraftProblem) => {
    setSelection({ stageId: shown.stageId, stepId: shown.stepId });
    requestFocus(...problemFields(shown));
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
        problem={shownProblem}
        problemId={problemId}
        onShowProblem={showProblem}
        onReload={(keep) => change((current) => reloadBoardEditor(current, keep))}
      />
      <div className="grid gap-4 md:grid-cols-[minmax(0,16rem)_minmax(0,1fr)]">
        <StageList
          draft={draft}
          selectedStageId={selected?.stageId ?? null}
          problemStageId={shownProblem?.stageId ?? null}
          disabled={saving}
          registerField={registerField}
          onSelect={(stageId) => setSelection({ stageId, stepId: null })}
          onChange={edit}
        />
        {selected ? (
          <div className="min-w-0 rounded-xl border p-4">
            <StageEditor
              key={selected.stageId}
              organizationId={scope.organizationId}
              draft={draft}
              stage={selected}
              selectedStepId={selection.stepId}
              vmModels={vmModels}
              disabled={saving}
              registerField={registerField}
              onSelectStep={(stepId) => setSelection({ stageId: selected.stageId, stepId })}
              onChange={edit}
            />
          </div>
        ) : null}
      </div>
      <BoardWideSettings
        draft={draft}
        disabled={saving}
        registerField={registerField}
        onChange={edit}
      />
      <EditorActions
        dirty={dirty}
        saving={saving}
        blocked={problem !== null}
        describedBy={shownProblem ? problemId : undefined}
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
  describedBy,
  onDiscard,
}: {
  dirty: boolean;
  saving: boolean;
  blocked: boolean;
  describedBy: string | undefined;
  onDiscard: () => void;
}) {
  return (
    <div className="flex flex-wrap items-center justify-end gap-2 border-t pt-3">
      <Button type="button" variant="outline" disabled={!dirty || saving} onClick={onDiscard}>
        Discard changes
      </Button>
      <Button type="submit" disabled={!dirty || saving || blocked} aria-describedby={describedBy}>
        {saving ? "Saving…" : "Save board"}
      </Button>
    </div>
  );
}

function EditorStatus({
  entry,
  problem,
  problemId,
  onShowProblem,
  onReload,
}: {
  entry: BoardEditorEntry;
  problem: BoardDraftProblem | null;
  problemId: string;
  onShowProblem: (problem: BoardDraftProblem) => void;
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
  if (problem)
    return (
      <WorkflowAlert
        title="Fix this before saving"
        variant="warning"
        announce={false}
        actions={
          problem.stageId ? (
            <Button
              type="button"
              size="sm"
              variant="outline"
              onClick={() => onShowProblem(problem)}
            >
              {problem.stepId ? "Show step" : "Show stage"}
            </Button>
          ) : null
        }
      >
        <span id={problemId}>{problem.message}</span>
      </WorkflowAlert>
    );
  return null;
}

function BoardWideSettings({
  draft,
  disabled,
  registerField,
  onChange,
}: {
  draft: BoardDraft;
  disabled: boolean;
  registerField: RegisterField;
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
        registerField={registerField}
        onChange={(branch) => onChange(setBaseBranch(draft, branch))}
      />
    </section>
  );
}

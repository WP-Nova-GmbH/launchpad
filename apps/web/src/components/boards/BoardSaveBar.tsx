import { useAtomValue } from "@effect/atom-react";
import {
  boardDraftOf,
  boardEditorAtom,
  boardEditorKey,
  changedBoard,
  changedIntake,
  discardIntakeDraft,
  intakeEditorDirty,
  intakeFormOf,
  intakeFormProblem,
  saveBoardSettings,
  settleBoardSave,
  settleIntakeSave,
  unsavedBoardParts,
  updateBoardIntakeEditors,
  type BoardEditor,
  type BoardIntakeEditor,
  type BoardSettingsCalls,
  type PolledStore,
} from "@t3tools/client-runtime/relay/board";
import type { WorkflowScope } from "@t3tools/client-runtime/relay/workflow-session";
import type { Board, BoardSnapshot } from "@t3tools/contracts/boards";
import { useId, useState } from "react";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { Button } from "../ui/button";
import type { BoardCall } from "./boardHooks";

export function changeIntakeEditor(
  scope: WorkflowScope,
  update: (editor: BoardIntakeEditor) => BoardIntakeEditor,
) {
  const key = boardEditorKey(scope);
  updateBoardIntakeEditors(appAtomRegistry, scope.accountId, (editors) => {
    const current = editors[key];
    return current ? { ...editors, [key]: update(current) } : editors;
  });
}

const settingsCalls = (
  call: BoardCall,
  repositoryId: WorkflowScope["repositoryId"],
): BoardSettingsCalls => ({
  saveBoard: (payload) =>
    call((client, token) => client.saveBoard({ clerkToken: token, repositoryId, payload })),
  readBoard: () => call((client, token) => client.readBoard({ clerkToken: token, repositoryId })),
  saveIntake: (payload) =>
    call((client, token) => client.saveBoardIntake({ clerkToken: token, repositoryId, payload })),
});

type BoardChange = (update: (entry: BoardEditor) => BoardEditor) => void;

export function useBoardSave({
  scope,
  call,
  store,
  board,
  entry,
  change,
  intakeGrantAvailable,
}: {
  scope: WorkflowScope;
  call: BoardCall;
  store: PolledStore<BoardSnapshot>;
  board: Board;
  entry: BoardEditor | undefined;
  change: BoardChange;
  intakeGrantAvailable: (grantId: string) => boolean;
}) {
  const state = useAtomValue(boardEditorAtom);
  const intake =
    state.accountId === scope.accountId ? state.intake[boardEditorKey(scope)] : undefined;
  const [notice, setNotice] = useState("");
  const [savedFirst, setSavedFirst] = useState(false);
  const save = async () => {
    setNotice("");
    if (changedBoard(entry)) change((current) => ({ ...current, saving: true, error: null }));
    if (changedIntake(intake))
      changeIntakeEditor(scope, (current) => ({ ...current, saving: true, error: null }));
    const result = await saveBoardSettings(settingsCalls(call, scope.repositoryId), {
      revision: board.revision,
      grantId: intake?.draft.grantId ?? "",
      board: entry,
      intake,
    });
    change((current) =>
      result.board ? settleBoardSave(current, result.board) : { ...current, saving: false },
    );
    changeIntakeEditor(scope, (current) =>
      result.intake ? settleIntakeSave(current, result.intake) : { ...current, saving: false },
    );
    const { snapshot } = result;
    if (snapshot) store.update(() => snapshot);
    void store.refresh();
    const failed = result.board?.kind === "stale" || result.board?.kind === "refused";
    setSavedFirst(result.board?.kind === "saved");
    if (!failed && result.intake?.kind !== "refused") setNotice("Changes saved.");
  };
  const discard = () => {
    change((current) => ({ ...current, draft: boardDraftOf(current.baseline), error: null }));
    changeIntakeEditor(scope, (current) =>
      discardIntakeDraft(current, intakeFormOf(board, current.baseline.grantId)),
    );
  };
  const intakeError = intake?.error ?? null;
  const boardError = entry?.latest ? null : (entry?.error ?? null);
  return {
    parts: unsavedBoardParts(entry, intake),
    saving: !!entry?.saving || !!intake?.saving,
    intakeProblem:
      intake && !intake.saving && intakeEditorDirty(intake)
        ? intakeFormProblem(intake.draft, intakeGrantAvailable(intake.draft.grantId))
        : null,
    error:
      boardError ??
      (intakeError && savedFirst
        ? `Board changes were saved, but Linear intake is still unsaved. ${intakeError}`
        : intakeError),
    notice,
    save,
    discard,
  };
}

export type SaveProblem = { readonly message: string; readonly show: (() => void) | null };

export function BoardSaveBar({
  parts,
  saving,
  problem,
  error,
  notice,
  onDiscard,
}: {
  parts: ReadonlyArray<string>;
  saving: boolean;
  problem: SaveProblem | null;
  error: string | null;
  notice: string;
  onDiscard: () => void;
}) {
  const problemId = useId();
  return (
    <>
      <p role="status" className="sr-only">
        {notice}
      </p>
      {parts.length > 0 || saving ? (
        <div className="sticky bottom-0 z-10 grid gap-2 border-t bg-background py-3">
          <div className="flex flex-wrap items-center gap-3">
            <p className="min-w-0 flex-1 text-sm">
              <span className="font-medium">
                {parts.length === 1 ? "1 unsaved change" : `${parts.length} unsaved changes`}
              </span>
              {parts.length > 0 ? (
                <span className="text-muted-foreground"> · {parts.join(", ")}</span>
              ) : null}
            </p>
            {problem ? (
              <p id={problemId} className="flex items-center gap-2 text-sm text-muted-foreground">
                {problem.message}
                {problem.show ? (
                  <Button size="xs" variant="outline" onClick={problem.show}>
                    Show
                  </Button>
                ) : null}
              </p>
            ) : null}
            <Button variant="outline" disabled={saving} onClick={onDiscard}>
              Discard
            </Button>
            <Button
              type="submit"
              disabled={saving || problem !== null}
              aria-describedby={problem ? problemId : undefined}
            >
              {saving ? "Saving…" : "Save"}
            </Button>
          </div>
          {error ? (
            <p role="alert" className="text-sm text-destructive-foreground">
              {error}
            </p>
          ) : null}
        </div>
      ) : null}
    </>
  );
}

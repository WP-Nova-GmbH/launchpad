import {
  changedBoard,
  changedIntake,
  discardBoardDraft,
  discardIntakeDraft,
  intakeFormProblem,
  saveBoardSettings,
  settleBoardSave,
  settleIntakeSave,
  unsavedBoardParts,
  type BoardEditor,
  type BoardSettingsCalls,
  type PolledStore,
} from "@t3tools/client-runtime/relay/board";
import type { WorkflowScope } from "@t3tools/client-runtime/relay/workflow-session";
import type { Board, BoardSnapshot } from "@t3tools/contracts/boards";
import { useId, useState } from "react";
import { Button } from "../ui/button";
import type { BoardCall } from "./boardHooks";
import { useIntakeEditorEntry, type BoardEditorChange } from "./editorEntries";
import type { SaveProblem } from "./saveProblem";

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
  change: BoardEditorChange;
  intakeGrantAvailable: (grantId: string) => boolean;
}) {
  const { editor: intake, change: changeIntake } = useIntakeEditorEntry(scope);
  const [notice, setNotice] = useState("");
  const [skippedIntake, setSkippedIntake] = useState(false);
  const [boardSavedLastTime, setBoardSavedLastTime] = useState(false);
  const intakeProblem =
    changedIntake(intake) && !intake.saving
      ? intakeFormProblem(intake.draft, intakeGrantAvailable(intake.draft.grantId))
      : null;
  const save = async () => {
    setNotice("");
    setSkippedIntake(false);
    const sentIntake = intakeProblem ? undefined : intake;
    if (changedBoard(entry)) change((current) => ({ ...current, saving: true, error: null }));
    if (changedIntake(sentIntake))
      changeIntake((current) => ({ ...current, saving: true, error: null }));
    const result = await saveBoardSettings(settingsCalls(call, scope.repositoryId), {
      latest: board,
      grantId: intake?.draft.grantId ?? "",
      board: entry,
      intake: sentIntake,
    });
    change((current) =>
      result.board ? settleBoardSave(current, result.board) : { ...current, saving: false },
    );
    changeIntake((current) =>
      result.intake ? settleIntakeSave(current, result.intake) : { ...current, saving: false },
    );
    const { snapshot } = result;
    if (snapshot) store.update(() => snapshot);
    if (result.board?.kind !== "stale") void store.refresh();
    const failed = result.board?.kind === "stale" || result.board?.kind === "refused";
    setBoardSavedLastTime(result.board?.kind === "saved");
    if (failed || result.intake?.kind === "refused") return;
    setSkippedIntake(!!intakeProblem);
    setNotice(
      intakeProblem ? "Board changes saved. Linear intake is still unsaved." : "Changes saved.",
    );
  };
  const discard = () => {
    setSkippedIntake(false);
    change((current) => discardBoardDraft(current, board));
    changeIntake((current) => discardIntakeDraft(current, board));
  };
  const intakeError = intake?.error ?? null;
  const boardError = entry?.latest ? null : (entry?.error ?? null);
  return {
    parts: unsavedBoardParts(entry, intake),
    saving: !!entry?.saving || !!intake?.saving,
    intakeProblem,
    error:
      boardError ??
      (intakeError && boardSavedLastTime
        ? `Board changes were saved, but Linear intake is still unsaved. ${intakeError}`
        : intakeError),
    notice,
    shownNotice: skippedIntake && !changedBoard(entry) && changedIntake(intake) ? notice : null,
    save,
    discard,
  };
}

export function BoardSaveBar({
  parts,
  saving,
  problem,
  error,
  notice,
  shownNotice,
  onDiscard,
}: {
  parts: ReadonlyArray<string>;
  saving: boolean;
  problem: SaveProblem | null;
  error: string | null;
  notice: string;
  shownNotice: string | null;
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
              disabled={saving || problem?.blocksSave}
              aria-describedby={problem ? problemId : undefined}
            >
              {saving ? "Saving…" : problem?.skipsIntake ? "Save without intake" : "Save"}
            </Button>
          </div>
          {shownNotice ? <p className="text-sm text-muted-foreground">{shownNotice}</p> : null}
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

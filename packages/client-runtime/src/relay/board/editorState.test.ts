import { describe, expect, it } from "vite-plus/test";
import { renameStage, setStageSteps } from "./draft.ts";
import {
  boardEditorDirty,
  discardBoardDraft,
  hasUnsavedBoardWork,
  openBoardEditor,
  reloadBoardEditor,
  settleBoardSave,
} from "./editorState.ts";
import { agentStep, stage, testBoard } from "./testBoard.ts";

const board = testBoard([stage("todo"), stage("done")]);
const newer = { ...board, revision: board.revision + 1, baseBranch: "main" };

describe("board editor state", () => {
  it("keeps unsaved edits when the board refreshes underneath them", () => {
    const opened = openBoardEditor(undefined, board);
    expect(boardEditorDirty(opened)).toBe(false);
    expect(openBoardEditor(opened, newer).baseline).toBe(newer);
    const edited = { ...opened, draft: renameStage(opened.draft, "todo", "Backlog") };
    expect(boardEditorDirty(edited)).toBe(true);
    expect(openBoardEditor(edited, newer)).toBe(edited);
    expect(
      hasUnsavedBoardWork({ accountId: "a", editors: { one: opened, two: edited }, intake: {} }),
    ).toBe(true);
    expect(hasUnsavedBoardWork({ accountId: "a", editors: { one: opened }, intake: {} })).toBe(
      false,
    );
    expect(boardEditorDirty({ ...opened, saving: true })).toBe(true);
  });

  it("is clean again after a holding stage gains and loses a step", () => {
    const opened = openBoardEditor(undefined, board);
    const working = { ...opened, draft: setStageSteps(opened.draft, "todo", [agentStep]) };
    expect(boardEditorDirty(working)).toBe(true);
    const holding = { ...working, draft: setStageSteps(working.draft, "todo", []) };
    expect(holding.draft.stages[0]?.routes).toEqual(["done"]);
    expect(boardEditorDirty(holding)).toBe(false);
    expect(openBoardEditor(holding, newer).baseline).toBe(newer);
    expect(
      boardEditorDirty({ ...holding, draft: renameStage(holding.draft, "todo", "Todo ") }),
    ).toBe(true);
  });

  it("moves unsaved edits onto a newer revision that only changed intake", () => {
    const edited = {
      ...openBoardEditor(undefined, board),
      draft: renameStage(board, "todo", "Backlog"),
    };
    const intakeSaved = { ...board, revision: board.revision + 1 };
    const moved = openBoardEditor(edited, intakeSaved);
    expect(moved.baseline).toBe(intakeSaved);
    expect(moved.draft).toBe(edited.draft);
    expect(boardEditorDirty(moved)).toBe(true);
    expect(openBoardEditor(moved, board)).toBe(moved);
    expect(openBoardEditor(edited, newer)).toBe(edited);
  });

  it("drops a stale save's conflict once a newer board reverts what conflicted", () => {
    const edited = {
      ...openBoardEditor(undefined, board),
      draft: renameStage(board, "todo", "Backlog"),
    };
    const changed = { ...board, revision: 5, stages: [stage("todo"), stage("later")] };
    const stale = settleBoardSave(edited, { kind: "stale", latest: changed, error: "Changed" });
    expect(openBoardEditor(stale, { ...board, revision: 4 }).latest).toBe(changed);
    const reverted = { ...board, revision: 6 };
    const moved = openBoardEditor(stale, reverted);
    expect(moved).toMatchObject({ baseline: reverted, latest: null, error: null });
    expect(moved.draft).toBe(edited.draft);
    expect(reloadBoardEditor(moved, true)).toBe(moved);
  });

  it("offers a stale save the latest board, keeping or dropping the edits on request", () => {
    const edited = {
      ...openBoardEditor(undefined, board),
      draft: renameStage(board, "todo", "Backlog"),
      saving: true,
    };
    const stale = settleBoardSave(edited, { kind: "stale", latest: newer, error: "Changed" });
    expect(stale).toMatchObject({ saving: false, error: "Changed", latest: newer });
    const kept = reloadBoardEditor(stale, true);
    expect(kept.baseline).toBe(newer);
    expect(kept.draft.stages[0]?.name).toBe("Backlog");
    expect(kept.latest).toBeNull();
    const dropped = reloadBoardEditor(stale, false);
    expect(boardEditorDirty(dropped)).toBe(false);
    expect(reloadBoardEditor(edited, true)).toBe(edited);
    const saved = settleBoardSave(edited, { kind: "saved", board: newer });
    expect(boardEditorDirty(saved)).toBe(false);
    expect(settleBoardSave(edited, { kind: "refused", error: "Todo holds cards." })).toMatchObject({
      error: "Todo holds cards.",
      saving: false,
      draft: edited.draft,
    });
  });

  it("discards edits onto the newest board, dropping a stale save's conflict", () => {
    const edited = {
      ...openBoardEditor(undefined, board),
      draft: renameStage(board, "todo", "Backlog"),
    };
    const stale = settleBoardSave(edited, { kind: "stale", latest: newer, error: "Changed" });
    const discarded = discardBoardDraft(stale, board);
    expect(discarded).toMatchObject({ baseline: newer, latest: null, error: null });
    expect(boardEditorDirty(discarded)).toBe(false);
    expect(discardBoardDraft(edited, board).draft.stages[0]?.name).toBe("Todo");
    expect(discardBoardDraft({ ...edited, baseline: newer }, board).baseline).toBe(newer);
    expect(discardBoardDraft(edited, newer).baseline).toBe(newer);
  });
});

import type { BoardIntake } from "@t3tools/contracts/boards";
import { describe, expect, it } from "vite-plus/test";
import { hasUnsavedBoardWork } from "./editorState.ts";
import {
  discardIntakeDraft,
  intakeDraftStatus,
  intakeEditorDirty,
  intakeFormOf,
  intakeFormProblem,
  openIntakeEditor,
  settleIntakeSave,
} from "./intakeDraft.ts";
import { stage, testBoard } from "./testBoard.ts";

const intake: BoardIntake = {
  enabled: true,
  grantId: "grant",
  teamId: "team",
  stateId: "triage",
  labelIds: ["bug"],
  inProgressStateId: null,
  workspaceId: "workspace",
  effectiveAfter: null,
  backfill: null,
  needsGrant: false,
};
const board = { ...testBoard([stage("todo"), stage("done")]), intake };
const stagesSaved = { ...board, revision: board.revision + 1 };
const intakeChanged = {
  ...board,
  revision: board.revision + 2,
  intake: { ...intake, labelIds: ["bug", "agent"] },
};
const form = (value: typeof board) => intakeFormOf(value, "fallback");

describe("intake draft", () => {
  it("keeps a person's edits across board revisions and follows the board when clean", () => {
    const opened = openIntakeEditor(undefined, form(board));
    expect(intakeEditorDirty(opened)).toBe(false);
    expect(openIntakeEditor(opened, form(stagesSaved))).toBe(opened);
    expect(openIntakeEditor(opened, form(intakeChanged)).draft.labelIds).toEqual(["bug", "agent"]);
    const edited = { ...opened, draft: { ...opened.draft, enabled: false } };
    expect(intakeEditorDirty(edited)).toBe(true);
    expect(openIntakeEditor(edited, form(intakeChanged))).toBe(edited);
    expect(hasUnsavedBoardWork({ accountId: "a", editors: {}, intake: { one: edited } })).toBe(
      true,
    );
    expect(hasUnsavedBoardWork({ accountId: "a", editors: {}, intake: { one: opened } })).toBe(
      false,
    );
  });

  it("keeps the draft and the reason after a refused save, and resets only on a save or discard", () => {
    const opened = openIntakeEditor(undefined, form(board));
    const saving = { ...opened, draft: { ...opened.draft, teamId: "platform" }, saving: true };
    const stale = settleIntakeSave(saving, { kind: "refused", error: "This board changed." });
    const refreshed = openIntakeEditor(stale, form(intakeChanged));
    expect(refreshed).toMatchObject({ saving: false, error: "This board changed." });
    expect(refreshed.draft.teamId).toBe("platform");
    const discarded = discardIntakeDraft(refreshed, intakeChanged);
    expect(discarded).toMatchObject({ saving: false, error: null });
    expect(discarded.draft).toMatchObject({ teamId: "team", labelIds: ["bug", "agent"] });
    expect(intakeEditorDirty(discarded)).toBe(false);
    const saved = settleIntakeSave(
      { ...refreshed, saving: true },
      { kind: "saved", saved: refreshed.draft },
    );
    expect(saved).toMatchObject({ error: null, draft: refreshed.draft });
    expect(intakeEditorDirty(saved)).toBe(false);
  });

  it("reports the draft's On or Off while it is edited, and the saved state otherwise", () => {
    const granted = () => true;
    const opened = openIntakeEditor(
      undefined,
      form({ ...board, intake: { ...intake, enabled: false } }),
    );
    expect(intakeDraftStatus({ ...intake, enabled: false }, opened, granted)).toBe("off");
    const turnedOn = { ...opened, draft: { ...opened.draft, enabled: true } };
    expect(intakeDraftStatus({ ...intake, enabled: false }, turnedOn, granted)).toBe("on");
    expect(intakeDraftStatus({ ...intake, enabled: false }, turnedOn, () => false)).toBe(
      "needs_grant",
    );
    expect(intakeDraftStatus({ ...intake, needsGrant: true }, undefined, granted)).toBe(
      "needs_grant",
    );
    const turnedOff = { ...turnedOn, baseline: turnedOn.draft, draft: opened.draft };
    expect(intakeDraftStatus(intake, turnedOff, granted)).toBe("off");
    expect(intakeDraftStatus(null, undefined, granted)).toBe("missing");
  });

  it("names the first missing choice that keeps intake from saving", () => {
    const saved = form(board);
    expect(intakeFormProblem(saved, true)).toBeNull();
    expect(intakeFormProblem(saved, false)).toEqual({
      message: "Choose a Linear workspace.",
      field: "grantId",
    });
    expect(intakeFormProblem({ ...saved, enabled: false }, false)).toBeNull();
    expect(intakeFormProblem({ ...saved, teamId: "", stateId: "" }, true)).toEqual({
      message: "Choose a team.",
      field: "teamId",
    });
    expect(intakeFormProblem({ ...saved, stateId: "" }, true)).toEqual({
      message: "Choose an intake status.",
      field: "stateId",
    });
    expect(intakeFormProblem({ ...saved, inProgressStateId: "triage" }, true)).toEqual({
      message: "Choose an In Progress status other than the intake status.",
      field: "inProgressStateId",
    });
  });

  it("starts a board without intake on the first granted workspace", () => {
    expect(intakeFormOf({ ...board, intake: null }, "grant-2")).toEqual({
      enabled: false,
      grantId: "grant-2",
      teamId: "",
      stateId: "",
      labelIds: [],
      inProgressStateId: null,
    });
  });
});

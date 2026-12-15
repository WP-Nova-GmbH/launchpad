import type { SaveBoard, SaveBoardIntake } from "@t3tools/contracts/boards";
import { WorkflowConflictError, WorkflowInvalidError } from "@t3tools/contracts/workflows";
import { describe, expect, it, vi } from "vite-plus/test";
import { ManagedRelayRequestFailedError } from "../managedRelay.ts";
import {
  addStage,
  describeStage,
  moveStage,
  removeStage,
  renameStage,
  setBaseBranch,
  setLandingStage,
  setStageRoutes,
  type BoardDraft,
} from "./draft.ts";
import { openBoardEditor, type BoardEditor } from "./editorState.ts";
import {
  intakeFormOf,
  openIntakeEditor,
  type BoardIntakeEditor,
  type IntakeForm,
} from "./intakeDraft.ts";
import { saveBoardSettings, unsavedBoardParts } from "./settingsSave.ts";
import { snapshot, stage, testBoard } from "./testBoard.ts";

const board = testBoard([stage("todo"), stage("implement", ["done"]), stage("done")]);
const filledIntake = { enabled: true, teamId: "team", stateId: "todo-state", labelIds: ["agent"] };

const at = (revision: number) => ({ ...board, revision });

const boardEditor = (change: (draft: BoardDraft) => BoardDraft = (draft) => draft): BoardEditor => {
  const editor = openBoardEditor(undefined, board);
  return { ...editor, draft: change(editor.draft) };
};

const intakeEditor = (patch: Partial<IntakeForm> = {}): BoardIntakeEditor => {
  const editor = openIntakeEditor(undefined, intakeFormOf(board, "grant"));
  return { ...editor, draft: { ...editor.draft, ...patch } };
};

const failure = (cause: WorkflowConflictError | WorkflowInvalidError) =>
  new ManagedRelayRequestFailedError({ action: "saveBoard", cause });

const relay = () => ({
  saveBoard: vi.fn(({ expectedRevision, definition }: SaveBoard) =>
    Promise.resolve(
      snapshot(board.stages, [], {
        board: { ...board, ...definition, revision: expectedRevision + 1 },
      }),
    ),
  ),
  readBoard: vi.fn(() =>
    Promise.resolve(snapshot(board.stages, [], { board: { ...board, revision: 9 } })),
  ),
  saveIntake: vi.fn(({ expectedRevision, intake }: SaveBoardIntake) =>
    Promise.resolve(
      snapshot(board.stages, [], {
        board: {
          ...board,
          revision: expectedRevision + 1,
          intake: {
            ...intake,
            workspaceId: "workspace",
            effectiveAfter: null,
            backfill: null,
            needsGrant: false,
          },
        },
      }),
    ),
  ),
});

describe("saving board settings", () => {
  it("saves the stages first, then intake on the revision that save returned", async () => {
    const calls = relay();
    const result = await saveBoardSettings(calls, {
      latest: at(3),
      grantId: "grant",
      board: boardEditor((draft) => renameStage(draft, "implement", "  Build ")),
      intake: intakeEditor(filledIntake),
    });
    expect(calls.saveBoard.mock.calls[0]?.[0]).toMatchObject({ expectedRevision: 3 });
    expect(calls.saveBoard.mock.calls[0]?.[0].definition.stages[1]?.name).toBe("Build");
    expect(calls.saveIntake.mock.calls[0]?.[0]).toMatchObject({
      expectedRevision: 4,
      intake: { grantId: "grant", ...filledIntake },
    });
    expect(result.board).toMatchObject({ kind: "saved", board: { revision: 4 } });
    expect(result.intake).toMatchObject({ kind: "saved", saved: filledIntake });
    expect(result.snapshot?.board?.revision).toBe(5);
  });

  it("saves only the parts that changed", async () => {
    const intakeOnly = relay();
    const intake = await saveBoardSettings(intakeOnly, {
      latest: at(7),
      grantId: "grant",
      board: boardEditor(),
      intake: intakeEditor(filledIntake),
    });
    expect(intakeOnly.saveBoard).not.toHaveBeenCalled();
    expect(intakeOnly.saveIntake.mock.calls[0]?.[0].expectedRevision).toBe(7);
    expect(intake.board).toBeNull();

    const stagesOnly = relay();
    const stages = await saveBoardSettings(stagesOnly, {
      latest: at(3),
      grantId: "grant",
      board: boardEditor((draft) => setBaseBranch(draft, "main")),
      intake: intakeEditor(),
    });
    expect(stagesOnly.saveIntake).not.toHaveBeenCalled();
    expect(stages.intake).toBeNull();
    expect(stages.snapshot?.board?.revision).toBe(4);

    const nothing = relay();
    expect(
      await saveBoardSettings(nothing, {
        latest: at(3),
        grantId: "grant",
        board: undefined,
        intake: undefined,
      }),
    ).toEqual({ board: null, intake: null, snapshot: null });
  });

  it("keeps the intake the relay saved, not the form that was sent", async () => {
    const calls = relay();
    const answer = relay().saveIntake;
    calls.saveIntake.mockImplementationOnce((payload) =>
      answer({ ...payload, intake: { ...payload.intake, labelIds: ["agent", "ready"] } }),
    );
    const result = await saveBoardSettings(calls, {
      latest: at(3),
      grantId: "grant",
      board: boardEditor(),
      intake: intakeEditor({ ...filledIntake, labelIds: ["ready", "agent"] }),
    });
    expect(result.intake).toMatchObject({ kind: "saved", saved: { labelIds: ["agent", "ready"] } });
  });

  it("stops before intake when the stages are refused or were changed by someone else", async () => {
    const input = {
      latest: at(3),
      grantId: "grant",
      board: boardEditor((draft) => renameStage(draft, "todo", "Inbox")),
      intake: intakeEditor(filledIntake),
    };
    const refused = relay();
    refused.saveBoard.mockRejectedValueOnce(
      failure(new WorkflowInvalidError({ message: "Todo still holds cards." })),
    );
    expect(await saveBoardSettings(refused, input)).toEqual({
      board: { kind: "refused", error: "Todo still holds cards." },
      intake: null,
      snapshot: null,
    });
    expect(refused.saveIntake).not.toHaveBeenCalled();

    const stale = relay();
    stale.saveBoard.mockRejectedValueOnce(
      failure(new WorkflowConflictError({ message: "This board changed." })),
    );
    const staleResult = await saveBoardSettings(stale, input);
    expect(staleResult.board).toMatchObject({
      kind: "stale",
      error: "This board changed.",
      latest: { revision: 9 },
    });
    expect(staleResult.snapshot?.board?.revision).toBe(9);
    expect(staleResult.intake).toBeNull();
    expect(stale.saveIntake).not.toHaveBeenCalled();

    const unreadable = relay();
    unreadable.saveBoard.mockRejectedValueOnce(
      failure(new WorkflowConflictError({ message: "This board changed." })),
    );
    unreadable.readBoard.mockRejectedValueOnce(new Error("offline"));
    expect(await saveBoardSettings(unreadable, input)).toMatchObject({
      board: { kind: "stale", latest: null },
      snapshot: null,
    });
  });

  it("reports an intake failure after the stages saved, keeping the stage save", async () => {
    const calls = relay();
    calls.saveIntake.mockRejectedValueOnce(
      failure(new WorkflowInvalidError({ message: "Linear access was revoked." })),
    );
    const result = await saveBoardSettings(calls, {
      latest: at(3),
      grantId: "grant",
      board: boardEditor((draft) => renameStage(draft, "done", "Shipped")),
      intake: intakeEditor(filledIntake),
    });
    expect(result.board).toMatchObject({ kind: "saved", board: { revision: 4 } });
    expect(result.intake).toEqual({ kind: "refused", error: "Linear access was revoked." });
    expect(result.snapshot?.board?.revision).toBe(4);
  });

  it("refuses intake that someone else changed while it was edited", async () => {
    const theirs = {
      ...board,
      revision: 6,
      intake: {
        ...filledIntake,
        grantId: "grant",
        teamId: "their-team",
        inProgressStateId: null,
        workspaceId: "workspace",
        effectiveAfter: null,
        backfill: null,
        needsGrant: false,
      },
    };
    const refused = { kind: "refused", error: expect.stringContaining("Someone else changed") };
    const intakeOnly = relay();
    const result = await saveBoardSettings(intakeOnly, {
      latest: theirs,
      grantId: "grant",
      board: boardEditor(),
      intake: intakeEditor(filledIntake),
    });
    expect(result.intake).toEqual(refused);
    expect(intakeOnly.saveIntake).not.toHaveBeenCalled();

    const withStages = relay();
    withStages.saveBoard.mockResolvedValueOnce(snapshot(board.stages, [], { board: theirs }));
    const saved = await saveBoardSettings(withStages, {
      latest: at(3),
      grantId: "grant",
      board: boardEditor((draft) => renameStage(draft, "done", "Shipped")),
      intake: intakeEditor(filledIntake),
    });
    expect(saved.board).toMatchObject({ kind: "saved", board: { revision: 6 } });
    expect(saved.intake).toEqual(refused);
    expect(withStages.saveIntake).not.toHaveBeenCalled();
  });

  it("refuses incomplete intake without asking the relay", async () => {
    const calls = relay();
    const result = await saveBoardSettings(calls, {
      latest: at(3),
      grantId: "grant",
      board: undefined,
      intake: intakeEditor({ enabled: true }),
    });
    expect(result.intake).toEqual({ kind: "refused", error: "Choose a team." });
    expect(calls.saveIntake).not.toHaveBeenCalled();
  });
});

describe("unsaved board parts", () => {
  it("names each changed stage, then stage order, board-wide settings and intake", () => {
    expect(unsavedBoardParts(boardEditor(), intakeEditor())).toEqual([]);
    expect(unsavedBoardParts(undefined, undefined)).toEqual([]);
    expect(
      unsavedBoardParts(
        boardEditor((draft) =>
          describeStage(renameStage(draft, "implement", "Build"), "done", "Shipped"),
        ),
        intakeEditor(filledIntake),
      ),
    ).toEqual(["Build", "Done", "Linear intake"]);
    expect(
      unsavedBoardParts(
        boardEditor((draft) => addStage(draft, "new")),
        undefined,
      ),
    ).toEqual(["Stages"]);
    expect(
      unsavedBoardParts(
        boardEditor((draft) => moveStage(draft, "done", -1)),
        undefined,
      ),
    ).toEqual(["Stages"]);
    expect(
      unsavedBoardParts(
        boardEditor((draft) => removeStage(draft, "done")),
        undefined,
      ),
    ).toEqual(["Implement", "Stages"]);
    expect(
      unsavedBoardParts(
        boardEditor((draft) => setLandingStage(setBaseBranch(draft, "main"), "done")),
        undefined,
      ),
    ).toEqual(["Board"]);
    expect(
      unsavedBoardParts(
        boardEditor((draft) => setBaseBranch(draft, "main")),
        undefined,
      ),
    ).toEqual(["Board"]);
    expect(
      unsavedBoardParts(
        boardEditor((draft) => renameStage(draft, "implement", "  ")),
        undefined,
      ),
    ).toEqual(["Untitled stage"]);
  });

  it("ignores routes left on a stage without steps, which are not saved", () => {
    expect(
      unsavedBoardParts(
        boardEditor((draft) => setStageRoutes(draft, "todo", ["done"])),
        undefined,
      ),
    ).toEqual([]);
    expect(
      unsavedBoardParts(
        boardEditor((draft) =>
          renameStage(setStageRoutes(draft, "todo", ["done"]), "implement", "Build"),
        ),
        undefined,
      ),
    ).toEqual(["Build"]);
  });
});

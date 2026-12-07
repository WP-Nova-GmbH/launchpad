import type { Board, BoardSnapshot, SaveBoard, SaveBoardIntake } from "@t3tools/contracts/boards";
import {
  boardDraftOf,
  normalizedBoardDraft,
  sameBoardStage,
  stageDisplayName,
  type BoardDraft,
} from "./draft.ts";
import { changedBoard, type BoardEditor, type BoardSaveOutcome } from "./editorState.ts";
import {
  changedIntake,
  completeIntakeForm,
  intakeFormOf,
  intakeFormProblem,
  sameIntakeForm,
  type BoardIntakeEditor,
  type IntakeSaveOutcome,
} from "./intakeDraft.ts";
import { boardRequestError, isBoardConflict } from "./operations.ts";

export interface BoardSettingsCalls {
  readonly saveBoard: (payload: SaveBoard) => Promise<BoardSnapshot>;
  readonly readBoard: () => Promise<BoardSnapshot>;
  readonly saveIntake: (payload: SaveBoardIntake) => Promise<BoardSnapshot>;
}

interface BoardSettingsSave {
  readonly board: BoardSaveOutcome | null;
  readonly intake: IntakeSaveOutcome | null;
  readonly snapshot: BoardSnapshot | null;
}

const BOARD_SAVE_FAILED = "Could not save the board. Try again.";
const INTAKE_SAVE_FAILED = "Could not save intake. Try again.";
const INTAKE_CHANGED =
  "Someone else changed Linear intake while you edited it. Discard to load their change, then edit again.";

async function saveDefinition(calls: BoardSettingsCalls, editor: BoardEditor) {
  try {
    const snapshot = await calls.saveBoard({
      expectedRevision: editor.baseline.revision,
      definition: normalizedBoardDraft(editor.draft),
    });
    const outcome: BoardSaveOutcome = snapshot.board
      ? { kind: "saved", board: snapshot.board }
      : { kind: "refused", error: BOARD_SAVE_FAILED };
    return { outcome, snapshot };
  } catch (cause) {
    const error = boardRequestError(cause, BOARD_SAVE_FAILED);
    if (!isBoardConflict(cause))
      return { outcome: { kind: "refused", error } as const, snapshot: null };
    const latest = await calls.readBoard().then(
      (snapshot) => snapshot.board,
      () => null,
    );
    return { outcome: { kind: "stale", latest, error } as const, snapshot: null };
  }
}

async function saveIntakeForm(
  calls: BoardSettingsCalls,
  editor: BoardIntakeEditor,
  expectedRevision: number,
  grantId: string,
) {
  const intake = completeIntakeForm(editor.draft);
  if (!intake) {
    const error = intakeFormProblem(editor.draft, true)?.message ?? INTAKE_SAVE_FAILED;
    return { outcome: { kind: "refused", error } as const, snapshot: null };
  }
  try {
    const snapshot = await calls.saveIntake({ expectedRevision, intake });
    const outcome: IntakeSaveOutcome = {
      kind: "saved",
      saved: snapshot.board ? intakeFormOf(snapshot.board, grantId) : editor.draft,
    };
    return { outcome, snapshot };
  } catch (cause) {
    const error = boardRequestError(cause, INTAKE_SAVE_FAILED);
    return { outcome: { kind: "refused", error } as const, snapshot: null };
  }
}

export async function saveBoardSettings(
  calls: BoardSettingsCalls,
  input: {
    readonly latest: Board;
    readonly grantId: string;
    readonly board: BoardEditor | undefined;
    readonly intake: BoardIntakeEditor | undefined;
  },
): Promise<BoardSettingsSave> {
  let latest = input.latest;
  let board: BoardSaveOutcome | null = null;
  let snapshot: BoardSnapshot | null = null;
  if (changedBoard(input.board)) {
    const saved = await saveDefinition(calls, input.board);
    board = saved.outcome;
    snapshot = saved.snapshot;
    if (board.kind !== "saved") return { board, intake: null, snapshot };
    latest = board.board;
  }
  if (!changedIntake(input.intake)) return { board, intake: null, snapshot };
  const { baseline } = input.intake;
  if (!sameIntakeForm(intakeFormOf(latest, baseline.grantId), baseline))
    return { board, intake: { kind: "refused", error: INTAKE_CHANGED }, snapshot };
  const saved = await saveIntakeForm(calls, input.intake, latest.revision, input.grantId);
  return { board, intake: saved.outcome, snapshot: saved.snapshot ?? snapshot };
}

const stageIds = (draft: BoardDraft) => draft.stages.map((stage) => stage.stageId).join("\n");

function changedStageNames(baseline: BoardDraft, draft: BoardDraft) {
  const before = new Map(baseline.stages.map((stage) => [stage.stageId, stage]));
  return draft.stages.flatMap((stage) => {
    const previous = before.get(stage.stageId);
    return previous && !sameBoardStage(previous, stage) ? [stageDisplayName(stage.name)] : [];
  });
}

export function unsavedBoardParts(
  boardEditor: BoardEditor | undefined,
  intakeEditor: BoardIntakeEditor | undefined,
): ReadonlyArray<string> {
  const intake = changedIntake(intakeEditor) ? ["Linear intake"] : [];
  if (!changedBoard(boardEditor)) return intake;
  const baseline = boardDraftOf(boardEditor.baseline);
  const { draft } = boardEditor;
  return [
    ...changedStageNames(baseline, draft),
    ...(stageIds(baseline) === stageIds(draft) ? [] : ["Stages"]),
    ...(baseline.landingStageId === draft.landingStageId && baseline.baseBranch === draft.baseBranch
      ? []
      : ["Board"]),
    ...intake,
  ];
}

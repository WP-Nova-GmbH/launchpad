import type {
  BoardDraftProblem,
  IntakeForm,
  IntakeFormProblem,
} from "@t3tools/client-runtime/relay/board";

export type SaveProblem = {
  readonly message: string;
  readonly show: (() => void) | null;
  readonly blocksSave: boolean;
  readonly skipsIntake: boolean;
};

export function saveProblemOf(
  board: { readonly problem: BoardDraftProblem | null; readonly changed: boolean },
  intakeProblem: IntakeFormProblem | null,
  show: {
    readonly problem: (problem: BoardDraftProblem) => void;
    readonly intake: (field: keyof IntakeForm) => void;
  },
): SaveProblem | null {
  const { problem } = board;
  if (problem)
    return {
      message: problem.message,
      show: problem.stageId || problem.field ? () => show.problem(problem) : null,
      blocksSave: true,
      skipsIntake: false,
    };
  if (!intakeProblem) return null;
  return {
    message: intakeProblem.message,
    show: () => show.intake(intakeProblem.field),
    blocksSave: !board.changed,
    skipsIntake: board.changed,
  };
}

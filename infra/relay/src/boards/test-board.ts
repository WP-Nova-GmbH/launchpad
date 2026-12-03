import type { Board, BoardCard, BoardIssue, BoardStage } from "@t3tools/contracts/boards";
import type { WorkflowStep } from "@t3tools/contracts/workflows";
import * as Effect from "effect/Effect";
import { RelayDb } from "../db.ts";
import * as BoardCards from "./BoardCards.ts";
import * as Boards from "./Boards.ts";
import * as BoardSave from "./BoardSave.ts";

export const scope = { organizationId: "org", repositoryId: "repo" };
const agent: WorkflowStep = {
  id: "work",
  kind: "agent",
  title: "Work",
  instruction: "Do the work",
  modelSelection: null,
};
export const issue = (issueId: string): BoardIssue => ({
  workspaceId: "workspace",
  issueId,
  identifier: `ENG-${issueId}`,
  title: `Issue ${issueId}`,
  url: `https://linear.app/team/issue/ENG-${issueId}`,
});
export const person = { by: "person", userId: "maintainer" } as const;

export const activeVisit = (card: BoardCard) => {
  if (!card.activeVisitId) throw new Error("An open card has an active visit.");
  return card.activeVisitId;
};

export const resave = (board: Board, stages: ReadonlyArray<BoardStage>, landingStageId: string) =>
  BoardSave.save(scope, {
    expectedRevision: board.revision,
    definition: { baseBranch: null, landingStageId, stages },
  });

export const setupBoard = Effect.gen(function* () {
  const empty = yield* Boards.create(scope, { kind: "empty" });
  const [todo, done] = empty.stages;
  if (!todo || !done) throw new Error("An empty board has Todo and Done.");
  const implement: BoardStage = {
    stageId: "implement",
    name: "Implement",
    description: "",
    steps: [agent],
    routes: [done.stageId],
    defaultRoute: done.stageId,
  };
  const board = yield* resave(empty, [todo, implement, done], todo.stageId);
  return { board, todo, implement, done };
});

export const openCard = (issueId: string) =>
  BoardCards.createCard(scope, issue(issueId)).pipe(Effect.map(({ card }) => card));

export const visitsOf = (cardId: string) =>
  Effect.gen(function* () {
    const sql = (yield* RelayDb).$client;
    return yield* sql<{ stageName: string; entry: unknown; jobIds: unknown; active: boolean }>`
      SELECT stage_name AS "stageName", entry, job_ids AS "jobIds", left_at IS NULL AS active
      FROM relay_board_stage_visits WHERE card_id=${cardId} ORDER BY sequence`;
  });

export const readCard = (cardId: string) =>
  Effect.gen(function* () {
    return yield* BoardCards.selectCard((yield* RelayDb).$client, cardId);
  });

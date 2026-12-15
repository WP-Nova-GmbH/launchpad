import type { PgClient } from "@effect/sql-pg/PgClient";
import {
  BOARD_HANDOFF_NOTE_LIMIT,
  BOARD_STOP_DETAIL_LIMIT,
  BoardCardJob,
  BoardIssue,
  CardStop,
  VisitEntry,
  type BoardCard,
  type StageVisit,
} from "@t3tools/contracts/boards";
import { WorkflowConflictError, WorkflowInvalidError } from "@t3tools/contracts/workflows";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type { BoardCardRecord } from "../persistence/boardSchema.ts";
import { selectCard, visitColumns } from "./BoardCardReads.ts";
import { type BoardScope, inTransaction, newId, now } from "./BoardStore.ts";

export type CardMove = {
  readonly cardId: string;
  readonly expectedRevision: number;
  readonly stageId: string;
  readonly entry: VisitEntry;
};

const missingCard = () =>
  new WorkflowConflictError({ message: "This card no longer exists. Reload the board." });
const missingVisit = () =>
  new WorkflowConflictError({ message: "This stage visit no longer exists. Reload the board." });
const closedCard = () =>
  new WorkflowConflictError({ message: "This card is closed. Reload the board." });
const movedOn = () =>
  new WorkflowConflictError({ message: "This card has moved on from that stage." });
const invalid = (message: string) => () => new WorkflowInvalidError({ message });

const decodeIssue = Schema.decodeUnknownEffect(BoardIssue);
const decodeStop = Schema.decodeUnknownEffect(Schema.NullOr(CardStop));
const decodeEntry = Schema.decodeUnknownEffect(VisitEntry);
const decodeJobId = Schema.decodeUnknownEffect(BoardCardJob.fields.jobId);

const requireCard = Effect.fnUntraced(function* (sql: PgClient, cardId: string) {
  const card = yield* selectCard(sql, cardId);
  if (!card) return yield* missingCard();
  return card;
});

const lockCard = Effect.fnUntraced(function* (sql: PgClient, cardId: string) {
  const [owner] = yield* sql<{ boardId: string }>`
    SELECT board_id AS "boardId" FROM relay_board_cards WHERE card_id=${cardId}`;
  if (!owner) return yield* missingCard();
  yield* sql`SELECT 1 FROM relay_boards WHERE board_id=${owner.boardId} FOR SHARE`;
  yield* sql`SELECT 1 FROM relay_board_cards WHERE card_id=${cardId} FOR UPDATE`;
  return yield* requireCard(sql, cardId);
});

const lockActiveVisitCard = Effect.fnUntraced(function* (sql: PgClient, visitId: string) {
  const [visit] = yield* sql<{ cardId: string }>`
    SELECT card_id AS "cardId" FROM relay_board_stage_visits WHERE visit_id=${visitId}`;
  if (!visit) return yield* missingVisit();
  const card = yield* lockCard(sql, visit.cardId);
  if (card.activeVisitId !== visitId) return yield* movedOn();
  return card;
});

const recordOf = ({ issue, stop, firstAgentStartedAt }: BoardCard): BoardCardRecord => ({
  issue,
  stop,
  firstAgentStartedAt,
});

const writeCard = Effect.fnUntraced(function* (sql: PgClient, card: BoardCard) {
  yield* sql`UPDATE relay_board_cards SET stage_id=${card.stageId}, state=${card.state},
    revision=revision + 1, record=${sql.json(recordOf(card))}, opened_at=${card.openedAt},
    closed_at=${card.closedAt}
    WHERE card_id=${card.cardId}`;
  return yield* requireCard(sql, card.cardId);
});

const annotateCard = Effect.fnUntraced(function* (sql: PgClient, card: BoardCard) {
  yield* sql`UPDATE relay_board_cards SET record=${sql.json(recordOf(card))}
    WHERE card_id=${card.cardId}`;
  return yield* requireCard(sql, card.cardId);
});

type LiveStage = { readonly stageId: string; readonly name: string; readonly hasSteps: boolean };

const liveStage = Effect.fnUntraced(function* (sql: PgClient, boardId: string, stageId: string) {
  const [stage] = yield* sql<LiveStage>`
    SELECT stage_id AS "stageId", record->>'name' AS name,
      jsonb_array_length(record->'steps') > 0 AS "hasSteps"
    FROM relay_board_stages
    WHERE stage_id=${stageId} AND board_id=${boardId} AND removed_at IS NULL`;
  return stage ?? null;
});

const landingStage = Effect.fnUntraced(function* (sql: PgClient, boardId: string) {
  const [board] = yield* sql<{ landingStageId: string }>`
    SELECT landing_stage_id AS "landingStageId" FROM relay_boards WHERE board_id=${boardId}`;
  const stage = board ? yield* liveStage(sql, boardId, board.landingStageId) : null;
  if (!stage) return yield* Effect.die(new Error("A board's landing stage is always live."));
  return stage;
});

const startVisit = Effect.fnUntraced(function* (
  sql: PgClient,
  cardId: string,
  stage: LiveStage,
  entry: VisitEntry,
  timestamp: string,
) {
  const visitId = yield* newId;
  yield* sql`INSERT INTO relay_board_stage_visits
      (visit_id, card_id, stage_id, sequence, stage_name, entry, run_requested, entered_at)
    SELECT ${visitId}, ${cardId}, ${stage.stageId}, COALESCE(max(sequence), 0) + 1,
      ${stage.name}, ${sql.json(entry)}, ${stage.hasSteps}, ${timestamp}
    FROM relay_board_stage_visits WHERE card_id=${cardId}`;
});

const endVisit = (sql: PgClient, cardId: string, timestamp: string) =>
  sql`UPDATE relay_board_stage_visits SET left_at=${timestamp}
    WHERE card_id=${cardId} AND left_at IS NULL`;

const requireVisit = Effect.fnUntraced(function* (sql: PgClient, visitId: string) {
  const [visit] = yield* sql<StageVisit>`SELECT ${visitColumns(sql)}
    FROM relay_board_stage_visits WHERE visit_id=${visitId}`;
  if (!visit) return yield* missingVisit();
  return visit;
});

export const createCard = Effect.fn("BoardCards.create")(function* (
  scope: BoardScope,
  input: BoardIssue,
) {
  const issue = yield* decodeIssue(input).pipe(
    Effect.mapError(
      invalid("A card's issue needs its IDs, and a short enough identifier, title and link."),
    ),
  );
  const cardId = yield* newId;
  const timestamp = yield* now;
  const record: BoardCardRecord = { issue, stop: null, firstAgentStartedAt: null };
  return yield* inTransaction((sql) =>
    Effect.gen(function* () {
      const [board] = yield* sql<{ boardId: string }>`
        SELECT board_id AS "boardId" FROM relay_boards
        WHERE repository_id=${scope.repositoryId} AND organization_id=${scope.organizationId}
        FOR SHARE`;
      if (!board)
        return yield* new WorkflowConflictError({ message: "This repository has no board." });
      const landing = yield* landingStage(sql, board.boardId);
      const inserted = yield* sql`INSERT INTO relay_board_cards (card_id, board_id,
          organization_id, repository_id, issue_workspace_id, issue_id, stage_id, state,
          revision, record, opened_at)
        VALUES (${cardId}, ${board.boardId}, ${scope.organizationId}, ${scope.repositoryId},
          ${issue.workspaceId}, ${issue.issueId}, ${landing.stageId}, 'open', 1,
          ${sql.json(record)}, ${timestamp})
        ON CONFLICT (board_id, issue_workspace_id, issue_id) DO NOTHING RETURNING card_id`;
      const created = inserted.length > 0;
      if (created) {
        yield* startVisit(sql, cardId, landing, { by: "linear" }, timestamp);
        return { card: yield* requireCard(sql, cardId), created };
      }
      const [existing] = yield* sql<{ cardId: string }>`
        SELECT card_id AS "cardId" FROM relay_board_cards WHERE board_id=${board.boardId}
          AND issue_workspace_id=${issue.workspaceId} AND issue_id=${issue.issueId}`;
      if (!existing) return yield* missingCard();
      return { card: yield* requireCard(sql, existing.cardId), created };
    }),
  );
});

export const moveCard = <E = never, R = never>(
  move: CardMove,
  leave: (sql: PgClient, card: BoardCard) => Effect.Effect<void, E, R> = () => Effect.void,
) =>
  Effect.gen(function* () {
    const entry = yield* decodeEntry(move.entry).pipe(
      Effect.mapError(
        invalid(
          "A move needs to say who moved the card, and an agent's reason must be short enough.",
        ),
      ),
    );
    const timestamp = yield* now;
    return yield* inTransaction((sql) =>
      Effect.gen(function* () {
        const card = yield* lockCard(sql, move.cardId);
        if (card.state === "closed") return yield* closedCard();
        if (card.revision !== move.expectedRevision)
          return yield* new WorkflowConflictError({
            message: "This card changed. Reload the board before moving it.",
          });
        if (entry.by === "agent" && entry.fromVisitId !== card.activeVisitId)
          return yield* movedOn();
        const stage = yield* liveStage(sql, card.boardId, move.stageId);
        if (!stage)
          return yield* new WorkflowInvalidError({ message: "That stage is not on this board." });
        yield* leave(sql, card);
        yield* endVisit(sql, card.cardId, timestamp);
        yield* startVisit(sql, card.cardId, stage, entry, timestamp);
        return yield* writeCard(sql, { ...card, stageId: stage.stageId, stop: null });
      }),
    );
  }).pipe(Effect.withSpan("BoardCards.move"));

export type CardReset = {
  readonly cardId: string;
  readonly expectedRevision: number;
  readonly userId: string;
};

export const resetCard = <E = never, R = never>(
  reset: CardReset,
  leave: (sql: PgClient, card: BoardCard) => Effect.Effect<void, E, R>,
) =>
  Effect.gen(function* () {
    const timestamp = yield* now;
    return yield* inTransaction((sql) =>
      Effect.gen(function* () {
        const card = yield* lockCard(sql, reset.cardId);
        if (card.state === "closed") return yield* closedCard();
        if (card.revision !== reset.expectedRevision)
          return yield* new WorkflowConflictError({
            message: "This card changed. Reload the board before resetting it.",
          });
        const landing = yield* landingStage(sql, card.boardId);
        yield* leave(sql, card);
        yield* endVisit(sql, card.cardId, timestamp);
        const entry = { by: "person", userId: reset.userId, reset: true } as const;
        yield* startVisit(sql, card.cardId, landing, entry, timestamp);
        return yield* writeCard(sql, { ...card, stageId: landing.stageId, stop: null });
      }),
    );
  }).pipe(Effect.withSpan("BoardCards.reset"));

export const setStop = Effect.fn("BoardCards.setStop")(function* (
  visitId: string,
  input: CardStop | null,
) {
  const stop = yield* decodeStop(input).pipe(
    Effect.mapError(
      invalid("A card stop needs a known reason and a detail of at most 2,000 characters."),
    ),
  );
  return yield* inTransaction((sql) =>
    Effect.gen(function* () {
      const card = yield* lockActiveVisitCard(sql, visitId);
      if (card.stop === null && stop === null) return card;
      return yield* annotateCard(sql, { ...card, stop });
    }),
  );
});

export const closeCard = <E = never, R = never>(
  cardId: string,
  leave: (sql: PgClient, card: BoardCard) => Effect.Effect<void, E, R> = () => Effect.void,
) =>
  Effect.gen(function* () {
    const timestamp = yield* now;
    return yield* inTransaction((sql) =>
      Effect.gen(function* () {
        const card = yield* lockCard(sql, cardId);
        if (card.state === "closed") return card;
        yield* leave(sql, card);
        yield* sql`DELETE FROM relay_board_card_status_writes
          WHERE card_id=${cardId} AND settled_at IS NULL`;
        yield* endVisit(sql, card.cardId, timestamp);
        return yield* writeCard(sql, { ...card, state: "closed", closedAt: timestamp });
      }),
    );
  }).pipe(Effect.withSpan("BoardCards.close"));

export const recordIssue = Effect.fn("BoardCards.recordIssue")(function* (
  cardId: string,
  input: BoardIssue,
  issueUpdatedAt: string,
) {
  const issue = yield* decodeIssue(input).pipe(
    Effect.mapError(invalid("A card's issue needs a short enough identifier, title and link.")),
  );
  return yield* inTransaction((sql) =>
    Effect.gen(function* () {
      const card = yield* lockCard(sql, cardId);
      if (card.issue.workspaceId !== issue.workspaceId || card.issue.issueId !== issue.issueId)
        return yield* invalid("A card cannot change its issue.")();
      yield* sql`UPDATE relay_board_cards SET issue_updated_at=${issueUpdatedAt}
        WHERE card_id=${cardId}`;
      return yield* annotateCard(sql, { ...card, issue });
    }),
  );
});

export const reopenCard = Effect.fn("BoardCards.reopen")(function* (cardId: string) {
  const timestamp = yield* now;
  return yield* inTransaction((sql) =>
    Effect.gen(function* () {
      const card = yield* lockCard(sql, cardId);
      if (card.state === "open") return card;
      const landing = yield* landingStage(sql, card.boardId);
      yield* startVisit(sql, card.cardId, landing, { by: "linear" }, timestamp);
      return yield* writeCard(sql, {
        ...card,
        state: "open",
        stageId: landing.stageId,
        stop: null,
        firstAgentStartedAt: null,
        openedAt: timestamp,
        closedAt: null,
      });
    }),
  );
});

export const markAgentStarted = Effect.fn("BoardCards.markAgentStarted")(function* (
  cardId: string,
) {
  const timestamp = yield* now;
  return yield* inTransaction((sql) =>
    Effect.gen(function* () {
      const card = yield* lockCard(sql, cardId);
      if (card.state === "closed") return yield* closedCard();
      if (card.firstAgentStartedAt !== null) return { card, first: false };
      yield* sql`INSERT INTO relay_board_card_status_writes (card_id, opened_at, state_id)
        SELECT c.card_id, c.opened_at, b.intake->>'inProgressStateId'
        FROM relay_board_cards c JOIN relay_boards b ON b.board_id=c.board_id
        WHERE c.card_id=${cardId} AND b.intake->>'inProgressStateId' IS NOT NULL
        ON CONFLICT DO NOTHING`;
      return {
        card: yield* annotateCard(sql, { ...card, firstAgentStartedAt: timestamp }),
        first: true,
      };
    }),
  );
});

export const recordVisitJob = Effect.fn("BoardCards.recordVisitJob")(function* (
  visitId: string,
  input: string,
) {
  const jobId = yield* decodeJobId(input).pipe(
    Effect.mapError(invalid("A job ID cannot be empty.")),
  );
  return yield* inTransaction((sql) =>
    Effect.gen(function* () {
      yield* lockActiveVisitCard(sql, visitId);
      yield* sql`UPDATE relay_board_stage_visits SET job_ids=job_ids || ${sql.json([jobId])}
        WHERE visit_id=${visitId} AND NOT (job_ids @> ${sql.json([jobId])})`;
      return yield* requireVisit(sql, visitId);
    }),
  );
});

export type OwedRunStart =
  | { readonly kind: "admitted"; readonly job: { readonly jobId: string } }
  | { readonly kind: "refused"; readonly reason: string }
  | { readonly kind: "retry" };

const owesRun = Effect.fnUntraced(function* (sql: PgClient, visitId: string) {
  const [visit] = yield* sql<{ owed: boolean }>`
    SELECT v.run_requested AND NOT EXISTS (
      SELECT 1 FROM relay_workflow_jobs j
      WHERE j.job_id IN (SELECT jsonb_array_elements_text(v.job_ids))
        AND j.status NOT IN ('done', 'failed', 'cancelled')) AS owed
    FROM relay_board_stage_visits v WHERE v.visit_id=${visitId}`;
  return visit?.owed === true;
});

export const startOwedRun = <E, R>(
  visitId: string,
  start: (sql: PgClient, card: BoardCard) => Effect.Effect<OwedRunStart, E, R>,
) =>
  Effect.gen(function* () {
    const timestamp = yield* now;
    return yield* inTransaction((sql) =>
      Effect.gen(function* () {
        const card = yield* lockActiveVisitCard(sql, visitId).pipe(
          Effect.catchTag("WorkflowConflictError", () => Effect.succeed(null)),
        );
        if (card?.state !== "open" || card.stop !== null || !(yield* owesRun(sql, visitId)))
          return { kind: "skipped" } as const;
        const outcome = yield* start(sql, card);
        if (outcome.kind === "retry") return outcome;
        const started = outcome.kind === "admitted" ? [outcome.job.jobId] : [];
        yield* sql`UPDATE relay_board_stage_visits SET run_requested=false,
          approved_route_stage_id=NULL, job_ids=job_ids || ${sql.json(started)}
          WHERE visit_id=${visitId}`;
        if (outcome.kind === "refused") {
          const detail = outcome.reason.slice(0, BOARD_STOP_DETAIL_LIMIT);
          yield* annotateCard(sql, {
            ...card,
            stop: { reason: "job_failed", detail, at: timestamp },
          });
        }
        return outcome;
      }),
    );
  });

export const unendedVisitJob = Effect.fnUntraced(function* (sql: PgClient, visitId: string | null) {
  if (!visitId) return null;
  const [job] = yield* sql<{ jobId: string }>`
    SELECT j.job_id AS "jobId" FROM relay_board_stage_visits v
    JOIN relay_workflow_jobs j ON j.job_id=v.job_ids ->> -1
    WHERE v.visit_id=${visitId} AND j.status NOT IN ('done', 'failed', 'cancelled')`;
  return job?.jobId ?? null;
});

export const requestRun = Effect.fn("BoardCards.requestRun")(function* (
  cardId: string,
  expectedRevision: number,
) {
  return yield* inTransaction((sql) =>
    Effect.gen(function* () {
      const card = yield* lockCard(sql, cardId);
      if (card.state === "closed") return yield* closedCard();
      if (card.revision !== expectedRevision)
        return yield* new WorkflowConflictError({
          message: "This card changed. Reload the board before running its stage again.",
        });
      const stage = yield* liveStage(sql, card.boardId, card.stageId);
      if (!stage?.hasSteps)
        return yield* new WorkflowInvalidError({ message: "This stage has no steps to run." });
      if (yield* unendedVisitJob(sql, card.activeVisitId))
        return yield* new WorkflowConflictError({
          message: "This card's stage job has not finished yet.",
        });
      yield* sql`UPDATE relay_board_stage_visits SET run_requested=true,
        settled_job_id=COALESCE(job_ids ->> -1, settled_job_id)
        WHERE visit_id=${card.activeVisitId}`;
      return yield* annotateCard(sql, { ...card, stop: null });
    }),
  );
});

export const stopSteplessVisit = <E, R>(
  visitId: string,
  detail: string,
  cancelUnstarted: (sql: PgClient, jobId: string) => Effect.Effect<boolean, E, R>,
) =>
  Effect.gen(function* () {
    const timestamp = yield* now;
    return yield* inTransaction((sql) =>
      Effect.gen(function* () {
        const card = yield* lockActiveVisitCard(sql, visitId).pipe(
          Effect.catchTag("WorkflowConflictError", () => Effect.succeed(null)),
        );
        const stage =
          card?.state === "open" ? yield* liveStage(sql, card.boardId, card.stageId) : null;
        if (!card || !stage || stage.hasSteps) return null;
        const [visit] = yield* sql<{ runRequested: boolean; jobId: string | null }>`
          SELECT run_requested AS "runRequested",
            CASE WHEN settled_job_id IS DISTINCT FROM job_ids ->> -1 THEN job_ids ->> -1 END
              AS "jobId"
          FROM relay_board_stage_visits WHERE visit_id=${visitId}`;
        const cancelled = visit?.jobId ? yield* cancelUnstarted(sql, visit.jobId) : false;
        if (!visit?.runRequested && !cancelled) return null;
        yield* sql`UPDATE relay_board_stage_visits SET run_requested=false,
          settled_job_id=COALESCE(${cancelled ? visit?.jobId : null}, settled_job_id)
          WHERE visit_id=${visitId}`;
        return yield* applySettlement(
          sql,
          card,
          visitId,
          { kind: "stop", reason: "job_cancelled", detail, note: null },
          timestamp,
        );
      }),
    );
  });

export type VisitSettlement = { readonly note: string | null } & (
  | { readonly kind: "move"; readonly stageId: string; readonly reason: string }
  | { readonly kind: "stop"; readonly reason: CardStop["reason"]; readonly detail: string }
);

export type SettlingVisit = {
  readonly visitId: string;
  readonly stageId: string;
  readonly approvedRouteStageId: string | null;
};

const unsettledVisit = Effect.fnUntraced(function* (sql: PgClient, visitId: string, jobId: string) {
  const [visit] = yield* sql<SettlingVisit & { unsettled: boolean }>`
    SELECT visit_id AS "visitId", stage_id AS "stageId",
      approved_route_stage_id AS "approvedRouteStageId",
      job_ids ->> -1 = ${jobId} AND settled_job_id IS DISTINCT FROM ${jobId} AS unsettled
    FROM relay_board_stage_visits WHERE visit_id=${visitId}`;
  return visit?.unsettled ? visit : null;
});

const applySettlement = Effect.fnUntraced(function* (
  sql: PgClient,
  card: BoardCard,
  visitId: string,
  settlement: VisitSettlement,
  timestamp: string,
) {
  if (settlement.kind === "stop") {
    const detail = settlement.detail.slice(0, BOARD_STOP_DETAIL_LIMIT);
    return yield* annotateCard(sql, {
      ...card,
      stop: { reason: settlement.reason, detail, at: timestamp },
    });
  }
  const stage = yield* liveStage(sql, card.boardId, settlement.stageId);
  if (!stage) return yield* Effect.die(new Error("A settled route leads to a live stage."));
  const entry = { by: "agent", fromVisitId: visitId, reason: settlement.reason } as const;
  yield* endVisit(sql, card.cardId, timestamp);
  yield* startVisit(sql, card.cardId, stage, entry, timestamp);
  return yield* writeCard(sql, { ...card, stageId: stage.stageId, stop: null });
});

export const settleVisitJob = <E, R>(
  visitId: string,
  jobId: string,
  decide: (
    sql: PgClient,
    card: BoardCard,
    visit: SettlingVisit,
  ) => Effect.Effect<VisitSettlement, E, R>,
) =>
  Effect.gen(function* () {
    const timestamp = yield* now;
    return yield* inTransaction((sql) =>
      Effect.gen(function* () {
        const card = yield* lockActiveVisitCard(sql, visitId).pipe(
          Effect.catchTag("WorkflowConflictError", () => Effect.succeed(null)),
        );
        const visit = card?.state === "open" ? yield* unsettledVisit(sql, visitId, jobId) : null;
        if (!card || !visit) return null;
        const settlement = yield* decide(sql, card, visit);
        yield* sql`UPDATE relay_board_stage_visits SET settled_job_id=${jobId},
          handoff_note=COALESCE(${settlement.note}, handoff_note)
          WHERE visit_id=${visitId}`;
        return yield* applySettlement(sql, card, visitId, settlement, timestamp);
      }),
    );
  });

export const setHandoffNote = Effect.fn("BoardCards.setHandoffNote")(function* (
  visitId: string,
  note: string,
) {
  const text = note.trim();
  if (!text) return yield* new WorkflowInvalidError({ message: "A handoff note cannot be empty." });
  if (text.length > BOARD_HANDOFF_NOTE_LIMIT)
    return yield* new WorkflowInvalidError({
      message: `A handoff note can be at most ${BOARD_HANDOFF_NOTE_LIMIT.toLocaleString("en-US")} characters.`,
    });
  return yield* inTransaction((sql) =>
    Effect.gen(function* () {
      const updated = yield* sql`UPDATE relay_board_stage_visits SET handoff_note=${text}
        WHERE visit_id=${visitId} RETURNING visit_id`;
      if (updated.length === 0) return yield* missingVisit();
      return yield* requireVisit(sql, visitId);
    }),
  );
});

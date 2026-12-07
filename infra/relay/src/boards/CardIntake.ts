import type { PgClient } from "@effect/sql-pg/PgClient";
import type { BoardCard, BoardIssue } from "@t3tools/contracts/boards";
import * as Effect from "effect/Effect";
import { RelayDb } from "../db.ts";
import type { BoardIntakeRecord } from "../persistence/boardSchema.ts";
import * as Fence from "../workflowEvents/Fence.ts";
import type { IssueEvent, RemovalEvent } from "../workflowEvents/Linear.ts";
import type * as Store from "../workflowSources/Store.ts";
import * as BoardCards from "./BoardCards.ts";
import { withSql } from "./BoardStore.ts";
import { cancelBoardJob } from "./StageJobs.ts";

const issueClosed = { userId: "board", detail: "The Linear issue was closed." };
const finishedStateTypes = new Set(["completed", "canceled"]);

export type IntakeIssue = BoardIssue & {
  readonly teamId: string;
  readonly stateId: string;
  readonly stateType: string | null;
  readonly labelIds: ReadonlyArray<string>;
  readonly issueUpdatedAt: string;
  readonly eligible: boolean;
};

type IntakeSource = {
  readonly organizationId: string;
  readonly connection: Store.Connection;
  readonly admissionEnabled: boolean;
};

type Feed =
  | { readonly kind: "event"; readonly occurredAt: string; readonly launchpadStatusWrite: boolean }
  | { readonly kind: "backfill"; readonly repositoryId: string };

type BoardMatch = {
  readonly organizationId: string;
  readonly repositoryId: string;
  readonly intake: BoardIntakeRecord | null;
  readonly grantCreatedAt: string | null;
  readonly cardId: string | null;
  readonly cardState: "open" | "closed" | null;
  readonly issueUpdatedAt: string | null;
};

const boardsFor = (
  sql: PgClient,
  source: IntakeSource,
  issue: IntakeIssue,
  repositoryId: string | null,
) => sql<BoardMatch>`
  SELECT b.organization_id AS "organizationId", b.repository_id AS "repositoryId", b.intake,
    g.created_at AS "grantCreatedAt", c.card_id AS "cardId", c.state AS "cardState",
    c.issue_updated_at AS "issueUpdatedAt"
  FROM relay_boards b
  LEFT JOIN relay_board_cards c ON c.board_id=b.board_id
    AND c.issue_workspace_id=${issue.workspaceId} AND c.issue_id=${issue.issueId}
  LEFT JOIN relay_workflow_repository_grants g ON g.grant_id=b.intake->>'grantId'
    AND g.repository_id=b.repository_id AND g.connection_id=${source.connection.connection_id}
    AND NOT g.revoked
  WHERE b.organization_id=${source.organizationId}
    AND ${repositoryId === null ? sql`TRUE` : sql`b.repository_id=${repositoryId}`}
    AND (c.card_id IS NOT NULL OR (b.intake->>'workspaceId'=${issue.workspaceId}
      AND b.intake->>'teamId'=${issue.teamId}))
  ORDER BY b.board_id`;

const hasLabels = (issue: IntakeIssue, intake: BoardIntakeRecord) =>
  intake.labelIds.every((id) => issue.labelIds.includes(id));

export const closesCard = (issue: IntakeIssue, intake: BoardIntakeRecord | null) =>
  !issue.eligible ||
  (issue.stateType !== null && finishedStateTypes.has(issue.stateType)) ||
  (intake !== null && (issue.teamId !== intake.teamId || !hasLabels(issue, intake)));

export const matchesIntake = (issue: IntakeIssue, intake: BoardIntakeRecord) =>
  intake.enabled &&
  intake.workspaceId === issue.workspaceId &&
  intake.teamId === issue.teamId &&
  intake.stateId === issue.stateId &&
  !closesCard(issue, intake);

const admits = (row: BoardMatch, issue: IntakeIssue, source: IntakeSource, feed: Feed) => {
  const { intake, grantCreatedAt } = row;
  if (!source.admissionEnabled || !intake || grantCreatedAt === null) return false;
  if (!matchesIntake(issue, intake)) return false;
  if (feed.kind === "backfill") return true;
  const startsAfter = Math.max(
    Date.parse(intake.effectiveAfter ?? ""),
    Date.parse(source.connection.activated_at),
    Date.parse(grantCreatedAt),
  );
  return Date.parse(feed.occurredAt) > startsAfter;
};

const cancelCardJob = (sql: PgClient, card: BoardCard) =>
  Effect.gen(function* () {
    const jobId = yield* BoardCards.unendedVisitJob(sql, card.activeVisitId);
    if (jobId) yield* cancelBoardJob(sql, jobId, issueClosed);
  });

const boardIssue = ({ workspaceId, issueId, identifier, title, url }: IntakeIssue): BoardIssue => ({
  workspaceId,
  issueId,
  identifier,
  title,
  url,
});

const olderThanCard = (card: { readonly issueUpdatedAt: string | null }, updatedAt: string) =>
  card.issueUpdatedAt !== null && Date.parse(updatedAt) < Date.parse(card.issueUpdatedAt);

const laterAtSameUpdate = (sql: PgClient, issue: IntakeIssue, occurredAt: string | null) =>
  occurredAt === null
    ? sql``
    : sql`OR (facts->>'issueUpdatedAt'=${issue.issueUpdatedAt} AND occurred_at > ${occurredAt})`;

const newerOccurrence = (
  sql: PgClient,
  connection: Store.Connection,
  issue: IntakeIssue,
  occurredAt: string | null,
) => sql`
  SELECT 1 FROM relay_workflow_occurrences
  WHERE application_id=${connection.application_id} AND workspace_id=${connection.workspace_id}
    AND facts->>'issueId'=${issue.issueId}
    AND (facts->>'issueUpdatedAt' > ${issue.issueUpdatedAt}
      ${laterAtSameUpdate(sql, issue, occurredAt)})
  LIMIT 1`;

const supersededEvent = Effect.fnUntraced(function* (
  sql: PgClient,
  source: IntakeSource,
  issue: IntakeIssue,
  feed: Feed,
) {
  if (feed.kind === "backfill") return false;
  return (yield* newerOccurrence(sql, source.connection, issue, feed.occurredAt)).length > 0;
});

const applyToBoard = Effect.fnUntraced(function* (
  sql: PgClient,
  row: BoardMatch,
  issue: IntakeIssue,
  source: IntakeSource,
  feed: Feed,
) {
  if (olderThanCard(row, issue.issueUpdatedAt)) return false;
  const decides = feed.kind === "backfill" || !feed.launchpadStatusWrite;
  let cardId = row.cardId;
  let changed = false;
  if (decides && row.cardId !== null && row.cardState === "open") {
    if (closesCard(issue, row.intake)) {
      yield* BoardCards.closeCard(row.cardId, cancelCardJob);
      changed = true;
    }
  } else if (
    decides &&
    admits(row, issue, source, feed) &&
    !(yield* supersededEvent(sql, source, issue, feed))
  ) {
    if (cardId === null)
      cardId = (yield* BoardCards.createCard(row, boardIssue(issue))).card.cardId;
    else yield* BoardCards.reopenCard(cardId);
    changed = true;
  }
  if (cardId !== null)
    yield* BoardCards.recordIssue(cardId, boardIssue(issue), issue.issueUpdatedAt);
  return changed;
});

const applyIssue = Effect.fnUntraced(function* (
  source: IntakeSource,
  issue: IntakeIssue,
  feed: Feed,
) {
  const sql = (yield* RelayDb).$client;
  const repositoryId = feed.kind === "backfill" ? feed.repositoryId : null;
  let changed = 0;
  for (const row of yield* boardsFor(sql, source, issue, repositoryId))
    if (yield* applyToBoard(sql, row, issue, source, feed)) changed++;
  return changed;
});

export const eventIssue = (event: IssueEvent): IntakeIssue => ({
  workspaceId: event.workspaceId,
  issueId: event.facts.issueId,
  identifier: event.facts.identifier,
  title: event.facts.title,
  url: event.facts.url,
  teamId: event.facts.teamId,
  stateId: event.facts.stateId,
  stateType: "stateType" in event.facts ? event.facts.stateType : null,
  labelIds: event.facts.labelIds,
  issueUpdatedAt: event.facts.issueUpdatedAt,
  eligible: event.eligible,
});

export const applyIssueEvent = Effect.fn("CardIntake.applyIssueEvent")(function* (
  source: IntakeSource,
  event: IssueEvent,
  launchpadStatusWrite: boolean,
) {
  return yield* applyIssue(source, eventIssue(event), {
    kind: "event",
    occurredAt: event.occurredAt,
    launchpadStatusWrite,
  });
});

type IssueCard = {
  readonly cardId: string;
  readonly cardState: "open" | "closed";
  readonly issueUpdatedAt: string | null;
  readonly issue: BoardIssue;
};

const issueCards = (sql: PgClient, source: IntakeSource, event: RemovalEvent) => sql<IssueCard>`
  SELECT card_id AS "cardId", state AS "cardState", issue_updated_at AS "issueUpdatedAt",
    record->'issue' AS issue
  FROM relay_board_cards
  WHERE organization_id=${source.organizationId} AND issue_workspace_id=${event.workspaceId}
    AND issue_id=${event.facts.issueId}
  ORDER BY board_id`;

export const applyIssueRemoval = Effect.fn("CardIntake.applyIssueRemoval")(function* (
  source: IntakeSource,
  event: RemovalEvent,
) {
  const sql = (yield* RelayDb).$client;
  const { issueUpdatedAt } = event.facts;
  let closed = 0;
  for (const card of yield* issueCards(sql, source, event)) {
    if (olderThanCard(card, issueUpdatedAt)) continue;
    if (card.cardState === "open") {
      yield* BoardCards.closeCard(card.cardId, cancelCardJob);
      closed++;
    }
    yield* BoardCards.recordIssue(card.cardId, card.issue, issueUpdatedAt);
  }
  return closed;
});

export const applyBackfill = Effect.fn("CardIntake.applyBackfill")(function* (
  source: IntakeSource,
  repositoryId: string,
  issues: ReadonlyArray<IntakeIssue>,
) {
  return yield* withSql((sql) =>
    sql.withTransaction(
      Effect.gen(function* () {
        yield* Fence.lock(source.connection.application_id, source.connection.workspace_id);
        let created = 0;
        for (const issue of issues) {
          if ((yield* newerOccurrence(sql, source.connection, issue, null)).length > 0) continue;
          created += yield* applyIssue(source, issue, { kind: "backfill", repositoryId });
        }
        return created;
      }),
    ),
  );
});

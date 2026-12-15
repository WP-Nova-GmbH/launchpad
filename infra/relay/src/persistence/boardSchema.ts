import type {
  BoardIntake,
  BoardIssue,
  BoardLeftOutWorkflow,
  BoardStage,
  CardStop,
  VisitEntry,
} from "@t3tools/contracts/boards";
import { sql } from "drizzle-orm";
import {
  boolean,
  check,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uniqueIndex,
  varchar,
} from "drizzle-orm/pg-core";

export type BoardIntakeRecord = Omit<BoardIntake, "needsGrant">;

export const relayBoards = pgTable(
  "relay_boards",
  {
    boardId: varchar("board_id", { length: 64 }).primaryKey(),
    organizationId: varchar("organization_id", { length: 64 }).notNull(),
    repositoryId: varchar("repository_id", { length: 64 }).notNull().unique(),
    revision: integer("revision").notNull(),
    baseBranch: text("base_branch"),
    landingStageId: varchar("landing_stage_id", { length: 64 }).notNull(),
    copiedFromRepositoryId: varchar("copied_from_repository_id", { length: 64 }),
    intake: jsonb("intake").$type<BoardIntakeRecord>(),
    leftOutWorkflows: jsonb("left_out_workflows").$type<ReadonlyArray<BoardLeftOutWorkflow>>(),
    createdAt: text("created_at").notNull(),
    updatedAt: text("updated_at").notNull(),
  },
  (table) => [
    index("idx_boards_intake")
      .on(sql`(${table.intake}->>'workspaceId')`, sql`(${table.intake}->>'teamId')`)
      .where(sql`${table.intake} IS NOT NULL`),
  ],
);

export type BoardStageRecord = Omit<BoardStage, "stageId">;

export const relayBoardStages = pgTable(
  "relay_board_stages",
  {
    stageId: varchar("stage_id", { length: 64 }).primaryKey(),
    boardId: varchar("board_id", { length: 64 })
      .notNull()
      .references(() => relayBoards.boardId, { onDelete: "cascade" }),
    position: integer("position").notNull(),
    record: jsonb("record").notNull().$type<BoardStageRecord>(),
    removedAt: text("removed_at"),
  },
  (table) => [index("idx_board_stages_board").on(table.boardId, table.position)],
);

export type BoardCardRecord = {
  readonly issue: BoardIssue;
  readonly stop: CardStop | null;
  readonly firstAgentStartedAt: string | null;
};

export const relayBoardCards = pgTable(
  "relay_board_cards",
  {
    cardId: varchar("card_id", { length: 64 }).primaryKey(),
    boardId: varchar("board_id", { length: 64 })
      .notNull()
      .references(() => relayBoards.boardId, { onDelete: "cascade" }),
    organizationId: varchar("organization_id", { length: 64 }).notNull(),
    repositoryId: varchar("repository_id", { length: 64 }).notNull(),
    issueWorkspaceId: varchar("issue_workspace_id", { length: 191 }).notNull(),
    issueId: varchar("issue_id", { length: 191 }).notNull(),
    stageId: varchar("stage_id", { length: 64 })
      .notNull()
      .references(() => relayBoardStages.stageId),
    state: varchar("state", { length: 16 }).notNull().$type<"open" | "closed">(),
    revision: integer("revision").notNull(),
    record: jsonb("record").notNull().$type<BoardCardRecord>(),
    openedAt: text("opened_at").notNull(),
    closedAt: text("closed_at"),
    issueUpdatedAt: text("issue_updated_at"),
  },
  (table) => [
    uniqueIndex("board_card_issue").on(table.boardId, table.issueWorkspaceId, table.issueId),
    index("idx_board_cards_issue").on(table.issueWorkspaceId, table.issueId),
    index("idx_board_cards_open")
      .on(table.boardId, table.stageId)
      .where(sql`state = 'open'`),
    index("idx_board_cards_closed")
      .on(table.boardId, table.closedAt, table.cardId)
      .where(sql`state = 'closed'`),
    check(
      "board_card_state",
      sql`(state = 'open' AND closed_at IS NULL) OR (state = 'closed' AND closed_at IS NOT NULL)`,
    ),
  ],
);

export const relayBoardStageVisits = pgTable(
  "relay_board_stage_visits",
  {
    visitId: varchar("visit_id", { length: 64 }).primaryKey(),
    cardId: varchar("card_id", { length: 64 })
      .notNull()
      .references(() => relayBoardCards.cardId, { onDelete: "cascade" }),
    stageId: varchar("stage_id", { length: 64 })
      .notNull()
      .references(() => relayBoardStages.stageId),
    sequence: integer("sequence").notNull(),
    stageName: text("stage_name").notNull(),
    entry: jsonb("entry").notNull().$type<VisitEntry>(),
    jobIds: jsonb("job_ids")
      .notNull()
      .$type<ReadonlyArray<string>>()
      .default(sql`'[]'::jsonb`),
    handoffNote: text("handoff_note"),
    runRequested: boolean("run_requested").notNull().default(false),
    settledJobId: text("settled_job_id"),
    approvedRouteStageId: varchar("approved_route_stage_id", { length: 64 }),
    enteredAt: text("entered_at").notNull(),
    leftAt: text("left_at"),
  },
  (table) => [
    uniqueIndex("board_visit_sequence").on(table.cardId, table.sequence),
    uniqueIndex("board_visit_active")
      .on(table.cardId)
      .where(sql`left_at IS NULL`),
  ],
);

export const relayBoardCardStatusWrites = pgTable(
  "relay_board_card_status_writes",
  {
    cardId: varchar("card_id", { length: 64 })
      .notNull()
      .references(() => relayBoardCards.cardId, { onDelete: "cascade" }),
    openedAt: text("opened_at").notNull(),
    stateId: varchar("state_id", { length: 191 }).notNull(),
    attempts: integer("attempts").notNull().default(0),
    sending: boolean("sending").notNull().default(false),
    nextAttemptAt: timestamp("next_attempt_at", { withTimezone: true }),
    lease: text("lease"),
    leaseUntil: timestamp("lease_until", { withTimezone: true }),
    settledAt: text("settled_at"),
    outcome: varchar("outcome", { length: 16 }).$type<"applied" | "skipped" | "failed">(),
    warning: text("warning"),
  },
  (table) => [
    primaryKey({ columns: [table.cardId, table.openedAt] }),
    index("idx_board_card_status_writes_due")
      .on(table.nextAttemptAt)
      .where(sql`settled_at IS NULL`),
  ],
);

export const relayBoardCardVms = pgTable("relay_board_card_vms", {
  cardId: varchar("card_id", { length: 64 })
    .primaryKey()
    .references(() => relayBoardCards.cardId, { onDelete: "cascade" }),
  threadId: text("thread_id").notNull().unique(),
  baseCommit: text("base_commit").notNull(),
  previousJobId: varchar("previous_job_id", { length: 64 }),
  attachJobId: varchar("attach_job_id", { length: 64 }),
  wakeOperationId: text("wake_operation_id"),
  latestResultJobId: varchar("latest_result_job_id", { length: 64 }),
  latestResultId: text("latest_result_id"),
  rebuildAllocationId: varchar("rebuild_allocation_id", { length: 64 }),
  rebuildResultId: text("rebuild_result_id"),
  rebuildPatch: text("rebuild_patch"),
  createdAt: text("created_at").notNull(),
});

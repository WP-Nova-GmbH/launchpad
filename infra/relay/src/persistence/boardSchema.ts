import type { BoardStage, CardStop, BoardIssue, VisitEntry } from "@t3tools/contracts/boards";
import { sql } from "drizzle-orm";
import {
  boolean,
  check,
  index,
  integer,
  jsonb,
  pgTable,
  text,
  uniqueIndex,
  varchar,
} from "drizzle-orm/pg-core";

export const relayBoards = pgTable("relay_boards", {
  boardId: varchar("board_id", { length: 64 }).primaryKey(),
  organizationId: varchar("organization_id", { length: 64 }).notNull(),
  repositoryId: varchar("repository_id", { length: 64 }).notNull().unique(),
  revision: integer("revision").notNull(),
  baseBranch: text("base_branch"),
  landingStageId: varchar("landing_stage_id", { length: 64 }).notNull(),
  copiedFromRepositoryId: varchar("copied_from_repository_id", { length: 64 }),
  createdAt: text("created_at").notNull(),
  updatedAt: text("updated_at").notNull(),
});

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
  },
  (table) => [
    uniqueIndex("board_card_issue").on(table.boardId, table.issueWorkspaceId, table.issueId),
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

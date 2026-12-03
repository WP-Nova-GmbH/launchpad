CREATE TABLE "relay_board_cards" (
	"card_id" varchar(64) PRIMARY KEY,
	"board_id" varchar(64) NOT NULL,
	"organization_id" varchar(64) NOT NULL,
	"repository_id" varchar(64) NOT NULL,
	"issue_workspace_id" varchar(191) NOT NULL,
	"issue_id" varchar(191) NOT NULL,
	"stage_id" varchar(64) NOT NULL,
	"state" varchar(16) NOT NULL,
	"revision" integer NOT NULL,
	"record" jsonb NOT NULL,
	"opened_at" text NOT NULL,
	"closed_at" text,
	CONSTRAINT "board_card_state" CHECK ((state = 'open' AND closed_at IS NULL) OR (state = 'closed' AND closed_at IS NOT NULL))
);
--> statement-breakpoint
CREATE TABLE "relay_board_stage_visits" (
	"visit_id" varchar(64) PRIMARY KEY,
	"card_id" varchar(64) NOT NULL,
	"stage_id" varchar(64) NOT NULL,
	"sequence" integer NOT NULL,
	"stage_name" text NOT NULL,
	"entry" jsonb NOT NULL,
	"job_ids" jsonb DEFAULT '[]' NOT NULL,
	"handoff_note" text,
	"entered_at" text NOT NULL,
	"left_at" text
);
--> statement-breakpoint
CREATE TABLE "relay_board_stages" (
	"stage_id" varchar(64) PRIMARY KEY,
	"board_id" varchar(64) NOT NULL,
	"position" integer NOT NULL,
	"record" jsonb NOT NULL,
	"removed_at" text
);
--> statement-breakpoint
CREATE TABLE "relay_boards" (
	"board_id" varchar(64) PRIMARY KEY,
	"organization_id" varchar(64) NOT NULL,
	"repository_id" varchar(64) NOT NULL UNIQUE,
	"revision" integer NOT NULL,
	"base_branch" text,
	"landing_stage_id" varchar(64) NOT NULL,
	"copied_from_repository_id" varchar(64),
	"created_at" text NOT NULL,
	"updated_at" text NOT NULL
);
--> statement-breakpoint
ALTER TABLE "relay_repository_workflows" ADD COLUMN "board_stage_id" varchar(64);--> statement-breakpoint
ALTER TABLE "relay_repository_workflows" ADD CONSTRAINT "relay_repository_workflows_board_stage_id_key" UNIQUE("board_stage_id");--> statement-breakpoint
CREATE UNIQUE INDEX "board_card_issue" ON "relay_board_cards" ("board_id","issue_workspace_id","issue_id");--> statement-breakpoint
CREATE INDEX "idx_board_cards_open" ON "relay_board_cards" ("board_id","stage_id") WHERE state = 'open';--> statement-breakpoint
CREATE INDEX "idx_board_cards_closed" ON "relay_board_cards" ("board_id","closed_at","card_id") WHERE state = 'closed';--> statement-breakpoint
CREATE UNIQUE INDEX "board_visit_sequence" ON "relay_board_stage_visits" ("card_id","sequence");--> statement-breakpoint
CREATE UNIQUE INDEX "board_visit_active" ON "relay_board_stage_visits" ("card_id") WHERE left_at IS NULL;--> statement-breakpoint
CREATE INDEX "idx_board_stages_board" ON "relay_board_stages" ("board_id","position");--> statement-breakpoint
ALTER TABLE "relay_board_cards" ADD CONSTRAINT "relay_board_cards_board_id_relay_boards_board_id_fkey" FOREIGN KEY ("board_id") REFERENCES "relay_boards"("board_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "relay_board_cards" ADD CONSTRAINT "relay_board_cards_stage_id_relay_board_stages_stage_id_fkey" FOREIGN KEY ("stage_id") REFERENCES "relay_board_stages"("stage_id");--> statement-breakpoint
ALTER TABLE "relay_board_stage_visits" ADD CONSTRAINT "relay_board_stage_visits_card_id_relay_board_cards_card_id_fkey" FOREIGN KEY ("card_id") REFERENCES "relay_board_cards"("card_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "relay_board_stage_visits" ADD CONSTRAINT "relay_board_stage_visits_msgvSJm745e1_fkey" FOREIGN KEY ("stage_id") REFERENCES "relay_board_stages"("stage_id");--> statement-breakpoint
ALTER TABLE "relay_board_stages" ADD CONSTRAINT "relay_board_stages_board_id_relay_boards_board_id_fkey" FOREIGN KEY ("board_id") REFERENCES "relay_boards"("board_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "relay_repository_workflows" ADD CONSTRAINT "relay_repository_workflows_4usZopAI770Z_fkey" FOREIGN KEY ("board_stage_id") REFERENCES "relay_board_stages"("stage_id");
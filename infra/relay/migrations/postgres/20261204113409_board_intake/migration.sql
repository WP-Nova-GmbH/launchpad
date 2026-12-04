CREATE TABLE "relay_board_card_status_writes" (
	"card_id" varchar(64),
	"opened_at" text,
	"state_id" varchar(191) NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"sending" boolean DEFAULT false NOT NULL,
	"next_attempt_at" timestamp with time zone,
	"lease" text,
	"lease_until" timestamp with time zone,
	"settled_at" text,
	"outcome" varchar(16),
	"warning" text,
	CONSTRAINT "relay_board_card_status_writes_pkey" PRIMARY KEY("card_id","opened_at")
);
--> statement-breakpoint
ALTER TABLE "relay_board_cards" ADD COLUMN "issue_updated_at" text;--> statement-breakpoint
ALTER TABLE "relay_boards" ADD COLUMN "intake" jsonb;--> statement-breakpoint
CREATE INDEX "idx_board_card_status_writes_due" ON "relay_board_card_status_writes" ("next_attempt_at") WHERE settled_at IS NULL;--> statement-breakpoint
CREATE INDEX "idx_board_cards_issue" ON "relay_board_cards" ("issue_workspace_id","issue_id");--> statement-breakpoint
CREATE INDEX "idx_boards_intake" ON "relay_boards" (("intake"->>'workspaceId'),("intake"->>'teamId')) WHERE "intake" IS NOT NULL;--> statement-breakpoint
ALTER TABLE "relay_board_card_status_writes" ADD CONSTRAINT "relay_board_card_status_writes_Sb3iLa036aW0_fkey" FOREIGN KEY ("card_id") REFERENCES "relay_board_cards"("card_id") ON DELETE CASCADE;
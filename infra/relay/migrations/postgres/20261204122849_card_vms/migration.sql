CREATE TABLE "relay_board_card_vms" (
	"card_id" varchar(64) PRIMARY KEY,
	"thread_id" text NOT NULL UNIQUE,
	"base_commit" text NOT NULL,
	"previous_job_id" varchar(64),
	"attach_job_id" varchar(64),
	"wake_operation_id" text,
	"latest_result_job_id" varchar(64),
	"latest_result_id" text,
	"created_at" text NOT NULL
);
--> statement-breakpoint
ALTER TABLE "relay_workflow_vm_publications" ADD COLUMN "card_id" varchar(64);--> statement-breakpoint
CREATE INDEX "idx_workflow_vm_publications_card" ON "relay_workflow_vm_publications" ("card_id","ordinal") WHERE card_id IS NOT NULL;--> statement-breakpoint
ALTER TABLE "relay_board_card_vms" ADD CONSTRAINT "relay_board_card_vms_card_id_relay_board_cards_card_id_fkey" FOREIGN KEY ("card_id") REFERENCES "relay_board_cards"("card_id") ON DELETE CASCADE;
ALTER TABLE "relay_board_card_vms" ADD COLUMN "rebuild_allocation_id" varchar(64);--> statement-breakpoint
ALTER TABLE "relay_board_card_vms" ADD COLUMN "rebuild_result_id" text;--> statement-breakpoint
ALTER TABLE "relay_board_card_vms" ADD COLUMN "rebuild_patch" text;
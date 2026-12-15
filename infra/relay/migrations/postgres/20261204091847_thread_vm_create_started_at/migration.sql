ALTER TABLE "relay_thread_vm_provisions" ADD COLUMN "create_started_at" timestamp with time zone;--> statement-breakpoint
UPDATE "relay_thread_vm_provisions" SET "create_started_at" = now() WHERE "phase" = 'creating';

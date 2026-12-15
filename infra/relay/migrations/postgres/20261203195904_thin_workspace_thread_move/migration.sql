ALTER TABLE "relay_thread_moves" DROP CONSTRAINT "relay_thread_moves_source_formats", ADD CONSTRAINT "relay_thread_moves_source_formats" CHECK ("source_formats_json" IN (
      '["launchpad-thread-chunks-v1"]'::jsonb, '["launchpad-thread-chunks-v2"]'::jsonb,
      '["launchpad-thread-chunks-v1","launchpad-thread-chunks-v2"]'::jsonb,
      '["launchpad-thread-chunks-v1","launchpad-thread-chunks-v2","launchpad-workspace-git-v3"]'::jsonb,
      '["launchpad-thread-chunks-v1","launchpad-thread-chunks-v2","launchpad-workspace-git-v3","launchpad-workspace-git-thin-v4"]'::jsonb));--> statement-breakpoint
ALTER TABLE "relay_thread_moves" DROP CONSTRAINT "relay_thread_moves_encoding_policy", ADD CONSTRAINT "relay_thread_moves_encoding_policy" CHECK ("transfer_encoding_policy" IS NULL OR
      "transfer_encoding_policy" IN ('v1-64MiB','workspace-raw-v2-8MiB','workspace-git-v3-8MiB','workspace-git-thin-v4-8MiB'));--> statement-breakpoint
ALTER TABLE "relay_thread_vm_enrollments" DROP CONSTRAINT "relay_thread_vm_enrollments_transfer_formats", ADD CONSTRAINT "relay_thread_vm_enrollments_transfer_formats" CHECK ("thread_transfer_formats_json" IS NULL OR (
      "environment_id" IS NOT NULL AND "thread_transfer_formats_json" IN (
        '["launchpad-thread-chunks-v1"]'::jsonb, '["launchpad-thread-chunks-v2"]'::jsonb,
        '["launchpad-thread-chunks-v1","launchpad-thread-chunks-v2"]'::jsonb,
        '["launchpad-thread-chunks-v1","launchpad-thread-chunks-v2","launchpad-workspace-git-v3"]'::jsonb,
        '["launchpad-thread-chunks-v1","launchpad-thread-chunks-v2","launchpad-workspace-git-v3","launchpad-workspace-git-thin-v4"]'::jsonb)));
CREATE TABLE "relay_workflow_linear_status" (
	"job_id" varchar(64) PRIMARY KEY,
	"settled_revision" integer DEFAULT -1 NOT NULL,
	"next_attempt_at" timestamp with time zone,
	"lease" text,
	"lease_until" timestamp with time zone,
	"warning" text,
	"record" jsonb DEFAULT '{}' NOT NULL
);
--> statement-breakpoint
ALTER TABLE "relay_workflow_authorizations" ADD COLUMN "enable_status_updates" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "relay_workflow_connections" ADD COLUMN "viewer_id" text;--> statement-breakpoint
ALTER TABLE "relay_workflow_connections" ADD COLUMN "can_update_issue_status" boolean DEFAULT false NOT NULL;--> statement-breakpoint
CREATE INDEX "workflow_linear_status_occurrence" ON "relay_workflow_occurrences" ("application_id","workspace_id",("facts"->>'issueId'),"occurred_at") WHERE "facts" ? 'launchpadStatusWrite';--> statement-breakpoint
ALTER TABLE "relay_workflow_linear_status" ADD CONSTRAINT "relay_workflow_linear_status_YAuoTWiAF2Rf_fkey" FOREIGN KEY ("job_id") REFERENCES "relay_workflow_jobs"("job_id") ON DELETE CASCADE;
CREATE TABLE "relay_repository_env_files" (
	"repository_id" varchar(64) PRIMARY KEY,
	"revision" integer NOT NULL,
	"files" jsonb NOT NULL,
	CONSTRAINT "repo_env_files_revision" CHECK ("revision" > 0),
	CONSTRAINT "repo_env_files_files" CHECK (jsonb_typeof("files") = 'array')
);
--> statement-breakpoint
DROP TABLE "relay_repository_workflow_configurations";--> statement-breakpoint
ALTER TABLE "relay_repository_env_files" ADD CONSTRAINT "relay_repository_env_files_OwhjxqjkTDdT_fkey" FOREIGN KEY ("repository_id") REFERENCES "relay_repositories"("repository_id") ON DELETE CASCADE;
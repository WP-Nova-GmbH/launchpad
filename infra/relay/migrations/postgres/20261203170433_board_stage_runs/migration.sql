ALTER TABLE "relay_board_stage_visits" ADD COLUMN "run_requested" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "relay_board_stage_visits" ADD COLUMN "settled_job_id" text;--> statement-breakpoint
ALTER TABLE "relay_board_stage_visits" ADD COLUMN "approved_route_stage_id" varchar(64);--> statement-breakpoint
ALTER TABLE "relay_workflow_jobs" DROP CONSTRAINT "workflow_job_origin", ADD CONSTRAINT "workflow_job_origin" CHECK ((
      ("record"#>>'{origin,kind}' = 'manual' AND "submitter_user_id" IS NOT NULL
        AND "record"#>>'{origin,userId}' = "submitter_user_id")
      OR ("record"#>>'{origin,kind}' = 'automation' AND "submitter_user_id" IS NULL
        AND "record"#>>'{origin,organizationId}' = "organization_id"
        AND "record"#>>'{origin,repositoryId}' = "repository_id"
        AND "record"#>>'{origin,workflowId}' = "record"->>'workflowId'
        AND "record"#>>'{origin,source,provider}' = 'linear'
        AND length(trim("record"#>>'{origin,source,applicationId}')) > 0
        AND length(trim("record"#>>'{origin,source,workspaceId}')) > 0
        AND length(trim("record"#>>'{origin,source,connectionId}')) > 0
        AND length(trim("record"#>>'{origin,source,grantId}')) > 0
        AND length(trim("record"#>>'{origin,occurrenceId}')) > 0
        AND "record"->'requiredProtocol' IN ('8'::jsonb,'9'::jsonb,'10'::jsonb))
      OR ("record"#>>'{origin,kind}' = 'board' AND "submitter_user_id" IS NULL
        AND "record"#>>'{origin,organizationId}' = "organization_id"
        AND "record"#>>'{origin,repositoryId}' = "repository_id"
        AND "record"#>>'{origin,workflowId}' = "record"->>'workflowId'
        AND length(trim("record"#>>'{origin,boardId}')) > 0
        AND length(trim("record"#>>'{origin,cardId}')) > 0
        AND length(trim("record"#>>'{origin,visitId}')) > 0
        AND "record"->'requiredProtocol' = '10'::jsonb)
    ) IS TRUE);
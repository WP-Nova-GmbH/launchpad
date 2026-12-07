CREATE TABLE "relay_claude_vm_gateways" (
	"organization_id" varchar(64) PRIMARY KEY,
	"epoch" integer DEFAULT 0 NOT NULL,
	"status" varchar(32) NOT NULL,
	"error_code" varchar(32),
	"base_url" text,
	"token_sealed" text,
	"token_hint" varchar(8),
	"checked_at" varchar(64),
	"updated_at" varchar(64) NOT NULL,
	CONSTRAINT "relay_claude_vm_gateways_status" CHECK ("status" IN ('disconnected','connected','failing')),
	CONSTRAINT "relay_claude_vm_gateways_configured" CHECK (num_nulls("base_url", "token_sealed", "token_hint") = CASE WHEN "status" = 'disconnected' THEN 3 ELSE 0 END),
	CONSTRAINT "relay_claude_vm_gateways_error" CHECK (CASE WHEN "status" = 'failing' THEN "error_code" IS NOT NULL AND "error_code" IN ('token_rejected','unreachable','unexpected_response') ELSE "error_code" IS NULL END)
);
--> statement-breakpoint
ALTER TABLE "relay_claude_vm_gateways" ADD CONSTRAINT "relay_claude_vm_gateways_zFBPKNN5wAo1_fkey" FOREIGN KEY ("organization_id") REFERENCES "relay_organizations"("organization_id") ON DELETE CASCADE;
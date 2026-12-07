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
	CONSTRAINT "relay_claude_vm_gateways_configured" CHECK (("status" = 'disconnected') = ("base_url" IS NULL AND "token_sealed" IS NULL AND "token_hint" IS NULL)),
	CONSTRAINT "relay_claude_vm_gateways_error" CHECK (("error_code" IS NOT NULL) = ("status" = 'failing'))
);
--> statement-breakpoint
ALTER TABLE "relay_claude_vm_gateways" ADD CONSTRAINT "relay_claude_vm_gateways_zFBPKNN5wAo1_fkey" FOREIGN KEY ("organization_id") REFERENCES "relay_organizations"("organization_id") ON DELETE CASCADE;
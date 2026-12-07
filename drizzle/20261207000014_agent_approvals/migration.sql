SET LOCAL lock_timeout = '5s';--> statement-breakpoint
ALTER TYPE "notification_type" ADD VALUE 'approval_requested';--> statement-breakpoint
CREATE TABLE "agent_approvals" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"user_id" uuid NOT NULL,
	"channel" text NOT NULL,
	"client_id" text,
	"client_name" text,
	"conversation_id" uuid,
	"action_id" text NOT NULL,
	"input_hash" text NOT NULL,
	"summary" jsonb NOT NULL,
	"reasons" text[] NOT NULL,
	"strong" boolean NOT NULL,
	"environment_id" uuid,
	"status" text DEFAULT 'pending' NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"expires_at" timestamp NOT NULL,
	"decided_at" timestamp,
	"decided_by" uuid,
	"consumed_at" timestamp,
	CONSTRAINT "agent_approvals_status_check" CHECK ("status" in ('pending', 'approved', 'denied', 'expired', 'consumed')),
	CONSTRAINT "agent_approvals_channel_check" CHECK ("channel" in ('mcp', 'assistant'))
);
--> statement-breakpoint
CREATE INDEX "agent_approvals_user_status_created_idx" ON "agent_approvals" ("user_id","status","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "agent_approvals_open_binding_idx" ON "agent_approvals" ("user_id","channel",coalesce("client_id", "conversation_id"::text),"action_id","input_hash") WHERE "status" in ('pending', 'approved');--> statement-breakpoint
CREATE INDEX "agent_approvals_open_expires_idx" ON "agent_approvals" ("expires_at") WHERE "status" in ('pending', 'approved');--> statement-breakpoint
CREATE INDEX "agent_approvals_environment_idx" ON "agent_approvals" ("environment_id");--> statement-breakpoint
CREATE INDEX "agent_approvals_decided_by_idx" ON "agent_approvals" ("decided_by");--> statement-breakpoint
ALTER TABLE "agent_approvals" ADD CONSTRAINT "agent_approvals_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "agent_approvals" ADD CONSTRAINT "agent_approvals_environment_id_fkey" FOREIGN KEY ("environment_id") REFERENCES "environments"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "agent_approvals" ADD CONSTRAINT "agent_approvals_decided_by_fkey" FOREIGN KEY ("decided_by") REFERENCES "users"("id") ON DELETE SET NULL;
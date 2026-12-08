SET LOCAL lock_timeout = '5s';--> statement-breakpoint
ALTER TABLE "agent_approvals" ADD COLUMN "kind" text DEFAULT 'call' NOT NULL;--> statement-breakpoint
ALTER TABLE "agent_approvals" ADD COLUMN "revoked_at" timestamp;--> statement-breakpoint
ALTER TABLE "agent_approvals" ADD CONSTRAINT "agent_approvals_kind_check" CHECK ("kind" in ('call', 'strongReads'));--> statement-breakpoint
ALTER TABLE "agent_approvals" DROP CONSTRAINT "agent_approvals_status_check", ADD CONSTRAINT "agent_approvals_status_check" CHECK ("status" in ('pending', 'approved', 'denied', 'expired', 'consumed', 'revoked'));

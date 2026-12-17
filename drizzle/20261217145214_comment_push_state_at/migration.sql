SET LOCAL lock_timeout = '5s';--> statement-breakpoint
ALTER TABLE "issue_comments" ADD COLUMN "push_state_at" timestamp;--> statement-breakpoint
-- Comments already waiting on (or failed at) their push start their clock now.
UPDATE "issue_comments" SET "push_state_at" = now() WHERE "push_state" IS NOT NULL;

SET LOCAL lock_timeout = '5s';--> statement-breakpoint
ALTER TABLE "assistant_messages" ADD COLUMN "subject" jsonb;
SET LOCAL lock_timeout = '5s';--> statement-breakpoint
ALTER TABLE "chat_messages" ADD COLUMN "via" jsonb;
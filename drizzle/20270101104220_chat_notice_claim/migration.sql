SET LOCAL lock_timeout = '5s';--> statement-breakpoint
ALTER TABLE "chat_notices" ADD COLUMN "pushed_by" uuid;
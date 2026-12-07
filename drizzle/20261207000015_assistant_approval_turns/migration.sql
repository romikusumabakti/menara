SET LOCAL lock_timeout = '5s';--> statement-breakpoint
ALTER TYPE "assistant_message_status" ADD VALUE 'awaiting_approval';--> statement-breakpoint
ALTER TABLE "assistant_messages" ADD COLUMN "pending_turn" jsonb;--> statement-breakpoint
ALTER TABLE "assistant_messages" ADD COLUMN "continuation" jsonb;

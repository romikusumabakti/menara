SET LOCAL lock_timeout = '5s';--> statement-breakpoint
ALTER TABLE "chat_messages" ADD COLUMN "deployment_id" uuid;--> statement-breakpoint
ALTER TABLE "chat_messages" ADD COLUMN "system" jsonb;--> statement-breakpoint
ALTER TABLE "deployments" ADD COLUMN "chat_posted_at" timestamp;--> statement-breakpoint
CREATE UNIQUE INDEX "chat_messages_deployment_key" ON "chat_messages" ("deployment_id") WHERE "deployment_id" is not null;--> statement-breakpoint
CREATE INDEX "deployments_chat_unposted_idx" ON "deployments" ("finished_at") WHERE "chat_posted_at" is null;
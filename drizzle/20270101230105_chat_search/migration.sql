SET LOCAL lock_timeout = '5s';--> statement-breakpoint
-- Sends wait until the indexes are built. The default is 64 MB.
SET LOCAL maintenance_work_mem = '256MB';--> statement-breakpoint
CREATE EXTENSION IF NOT EXISTS pg_trgm;--> statement-breakpoint
CREATE INDEX "chat_messages_conversation_idx" ON "chat_messages" ("conversation_id","id");--> statement-breakpoint
CREATE INDEX "chat_messages_body_trgm_idx" ON "chat_messages" USING gin (lower("body" collate "pg_c_utf8") gin_trgm_ops) WHERE "deleted_at" is null;--> statement-breakpoint
CREATE INDEX "chat_files_name_trgm_idx" ON "chat_files" USING gin (lower("name" collate "pg_c_utf8") gin_trgm_ops);

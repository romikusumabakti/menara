SET LOCAL lock_timeout = '5s';--> statement-breakpoint
-- Chat waits until the columns are filled and the indexes built. So do running
-- deploys with their heartbeat and result: all pending migrations are one
-- transaction, and chat_deploy_messages has locked "deployments" by then. The
-- default is 64 MB.
SET LOCAL maintenance_work_mem = '256MB';--> statement-breakpoint
CREATE EXTENSION IF NOT EXISTS pg_trgm;--> statement-breakpoint
-- EXTERNAL: not compressed, as unpacking takes half the time of a search among
-- long texts. Drizzle does not know it.
ALTER TABLE "chat_messages" ADD COLUMN "search_text" text STORAGE EXTERNAL GENERATED ALWAYS AS (regexp_replace(lower((case when octet_length("chat_messages"."body") = length("chat_messages"."body") then "chat_messages"."body" else normalize("chat_messages"."body", NFC) end) collate "pg_c_utf8"), '\[(@[^][\\]*)(?:\\(.)([^][\\]*))?(?:\\(.)((?:\\.|[^][\\])*))?\]\(/people/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\)', '\1\2\3\4\5', 'g')) STORED;--> statement-breakpoint
CREATE INDEX "chat_messages_conversation_idx" ON "chat_messages" ("conversation_id","id");--> statement-breakpoint
CREATE INDEX "chat_messages_search_idx" ON "chat_messages" USING gin ("search_text" gin_trgm_ops) WHERE "deleted_at" is null;--> statement-breakpoint
ALTER TABLE "chat_files" ADD COLUMN "search_name" text GENERATED ALWAYS AS (lower((case when octet_length("chat_files"."name") = length("chat_files"."name") then "chat_files"."name" else normalize("chat_files"."name", NFC) end) collate "pg_c_utf8")) STORED;--> statement-breakpoint
CREATE INDEX "chat_files_search_idx" ON "chat_files" USING gin ("search_name" gin_trgm_ops);
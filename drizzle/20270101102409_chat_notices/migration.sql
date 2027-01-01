SET LOCAL lock_timeout = '5s';--> statement-breakpoint
CREATE TABLE "chat_notices" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"user_id" uuid NOT NULL,
	"conversation_id" uuid NOT NULL,
	"root_id" uuid,
	"message_id" uuid NOT NULL,
	"pushed_id" uuid,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "chat_notices_place_key" UNIQUE NULLS NOT DISTINCT("user_id","conversation_id","root_id")
);
--> statement-breakpoint
CREATE INDEX "chat_notices_user_updated_idx" ON "chat_notices" ("user_id","updated_at");--> statement-breakpoint
CREATE INDEX "chat_notices_conversation_idx" ON "chat_notices" ("conversation_id");--> statement-breakpoint
CREATE INDEX "chat_notices_root_idx" ON "chat_notices" ("root_id") WHERE "root_id" is not null;--> statement-breakpoint
ALTER TABLE "chat_notices" ADD CONSTRAINT "chat_notices_conversation_id_fk" FOREIGN KEY ("conversation_id") REFERENCES "chat_conversations"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "chat_notices" ADD CONSTRAINT "chat_notices_root_id_fk" FOREIGN KEY ("root_id") REFERENCES "chat_messages"("id") ON DELETE CASCADE;
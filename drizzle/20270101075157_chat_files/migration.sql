SET LOCAL lock_timeout = '5s';--> statement-breakpoint
CREATE TABLE "chat_files" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"conversation_id" uuid,
	"message_id" uuid,
	"uploader_id" uuid,
	"name" text NOT NULL,
	"content_type" text NOT NULL,
	"size" integer NOT NULL,
	"width" integer,
	"height" integer,
	"position" integer,
	"created_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "chat_files_sent_check" CHECK ("message_id" is null or "position" is not null)
);
--> statement-breakpoint
CREATE INDEX "chat_files_conversation_idx" ON "chat_files" ("conversation_id");--> statement-breakpoint
CREATE INDEX "chat_files_message_idx" ON "chat_files" ("message_id");--> statement-breakpoint
CREATE INDEX "chat_files_uploader_idx" ON "chat_files" ("uploader_id");--> statement-breakpoint
ALTER TABLE "chat_files" ADD CONSTRAINT "chat_files_conversation_id_fk" FOREIGN KEY ("conversation_id") REFERENCES "chat_conversations"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "chat_files" ADD CONSTRAINT "chat_files_message_id_fk" FOREIGN KEY ("message_id") REFERENCES "chat_messages"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "chat_files" ADD CONSTRAINT "chat_files_uploader_id_fk" FOREIGN KEY ("uploader_id") REFERENCES "users"("id") ON DELETE SET NULL;
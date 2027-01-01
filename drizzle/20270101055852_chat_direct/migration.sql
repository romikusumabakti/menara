SET LOCAL lock_timeout = '5s';--> statement-breakpoint
CREATE TABLE "chat_members" (
	"conversation_id" uuid,
	"user_id" uuid,
	CONSTRAINT "chat_members_pkey" PRIMARY KEY("conversation_id","user_id")
);
--> statement-breakpoint
ALTER TABLE "chat_conversations" ADD COLUMN "people_key" text;--> statement-breakpoint
ALTER TABLE "chat_conversations" ADD CONSTRAINT "chat_conversations_people_key_key" UNIQUE("people_key");--> statement-breakpoint
CREATE INDEX "chat_members_user_idx" ON "chat_members" ("user_id");--> statement-breakpoint
ALTER TABLE "chat_members" ADD CONSTRAINT "chat_members_conversation_id_fk" FOREIGN KEY ("conversation_id") REFERENCES "chat_conversations"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "chat_members" ADD CONSTRAINT "chat_members_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "chat_conversations" ADD CONSTRAINT "chat_conversations_people_check" CHECK (("kind" = 'direct') = ("people_key" is not null));
SET LOCAL lock_timeout = '5s';--> statement-breakpoint
CREATE TABLE "chat_conversations" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"kind" text NOT NULL,
	"project_id" uuid CONSTRAINT "chat_conversations_project_id_key" UNIQUE,
	"created_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "chat_conversations_kind_check" CHECK ("kind" in ('general', 'project', 'direct')),
	CONSTRAINT "chat_conversations_project_check" CHECK (("kind" = 'project') = ("project_id" is not null))
);
--> statement-breakpoint
CREATE TABLE "chat_mentions" (
	"conversation_id" uuid NOT NULL,
	"message_id" uuid,
	"user_id" uuid,
	CONSTRAINT "chat_mentions_pkey" PRIMARY KEY("message_id","user_id")
);
--> statement-breakpoint
CREATE TABLE "chat_messages" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"conversation_id" uuid NOT NULL,
	"root_id" uuid,
	"author_id" uuid,
	"body" text NOT NULL,
	"nonce" uuid NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"edited_at" timestamp,
	"deleted_at" timestamp
);
--> statement-breakpoint
CREATE TABLE "chat_reactions" (
	"message_id" uuid,
	"user_id" uuid,
	"emoji" text,
	"created_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "chat_reactions_pkey" PRIMARY KEY("message_id","user_id","emoji")
);
--> statement-breakpoint
CREATE TABLE "chat_read_positions" (
	"conversation_id" uuid,
	"user_id" uuid,
	"last_read_id" uuid,
	"muted" boolean DEFAULT false NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "chat_read_positions_pkey" PRIMARY KEY("conversation_id","user_id")
);
--> statement-breakpoint
CREATE TABLE "chat_thread_follows" (
	"root_id" uuid,
	"user_id" uuid,
	"last_read_id" uuid,
	CONSTRAINT "chat_thread_follows_pkey" PRIMARY KEY("root_id","user_id")
);
--> statement-breakpoint
CREATE UNIQUE INDEX "chat_conversations_one_general_idx" ON "chat_conversations" ("kind") WHERE "kind" = 'general';--> statement-breakpoint
CREATE INDEX "chat_mentions_user_conversation_idx" ON "chat_mentions" ("user_id","conversation_id","message_id");--> statement-breakpoint
CREATE UNIQUE INDEX "chat_messages_author_nonce_key" ON "chat_messages" ("author_id","nonce");--> statement-breakpoint
CREATE INDEX "chat_messages_conversation_roots_idx" ON "chat_messages" ("conversation_id","id") WHERE "root_id" is null;--> statement-breakpoint
CREATE INDEX "chat_messages_root_replies_idx" ON "chat_messages" ("root_id","id") WHERE "root_id" is not null;--> statement-breakpoint
CREATE INDEX "chat_reactions_user_idx" ON "chat_reactions" ("user_id");--> statement-breakpoint
CREATE INDEX "chat_read_positions_user_idx" ON "chat_read_positions" ("user_id");--> statement-breakpoint
CREATE INDEX "chat_thread_follows_user_idx" ON "chat_thread_follows" ("user_id");--> statement-breakpoint
ALTER TABLE "chat_conversations" ADD CONSTRAINT "chat_conversations_project_id_fk" FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "chat_mentions" ADD CONSTRAINT "chat_mentions_conversation_id_fk" FOREIGN KEY ("conversation_id") REFERENCES "chat_conversations"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "chat_mentions" ADD CONSTRAINT "chat_mentions_message_id_fk" FOREIGN KEY ("message_id") REFERENCES "chat_messages"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "chat_mentions" ADD CONSTRAINT "chat_mentions_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "chat_messages" ADD CONSTRAINT "chat_messages_conversation_id_fk" FOREIGN KEY ("conversation_id") REFERENCES "chat_conversations"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "chat_messages" ADD CONSTRAINT "chat_messages_root_id_fk" FOREIGN KEY ("root_id") REFERENCES "chat_messages"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "chat_messages" ADD CONSTRAINT "chat_messages_author_id_fk" FOREIGN KEY ("author_id") REFERENCES "users"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "chat_reactions" ADD CONSTRAINT "chat_reactions_message_id_fk" FOREIGN KEY ("message_id") REFERENCES "chat_messages"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "chat_reactions" ADD CONSTRAINT "chat_reactions_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "chat_read_positions" ADD CONSTRAINT "chat_read_positions_conversation_id_fk" FOREIGN KEY ("conversation_id") REFERENCES "chat_conversations"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "chat_read_positions" ADD CONSTRAINT "chat_read_positions_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "chat_thread_follows" ADD CONSTRAINT "chat_thread_follows_root_id_fk" FOREIGN KEY ("root_id") REFERENCES "chat_messages"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "chat_thread_follows" ADD CONSTRAINT "chat_thread_follows_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE;--> statement-breakpoint
INSERT INTO "chat_conversations" ("kind") VALUES ('general');--> statement-breakpoint
INSERT INTO "chat_conversations" ("kind", "project_id") SELECT 'project', "id" FROM "projects" ORDER BY "id";

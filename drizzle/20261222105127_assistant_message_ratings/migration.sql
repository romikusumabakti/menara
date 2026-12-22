SET LOCAL lock_timeout = '5s';--> statement-breakpoint
CREATE TYPE "assistant_rating" AS ENUM('up', 'down');--> statement-breakpoint
CREATE TABLE "assistant_message_ratings" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"conversation_id" uuid NOT NULL,
	"message_id" uuid,
	"user_id" uuid NOT NULL,
	"rating" "assistant_rating" NOT NULL,
	"comment" text,
	"answered_at" timestamp NOT NULL,
	"error_code" text,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX "assistant_message_ratings_message_user_idx" ON "assistant_message_ratings" ("message_id","user_id");--> statement-breakpoint
CREATE INDEX "assistant_message_ratings_created_idx" ON "assistant_message_ratings" ("created_at");--> statement-breakpoint
CREATE INDEX "assistant_message_ratings_conversation_idx" ON "assistant_message_ratings" ("conversation_id");--> statement-breakpoint
ALTER TABLE "assistant_message_ratings" ADD CONSTRAINT "assistant_message_ratings_conversation_id_fk" FOREIGN KEY ("conversation_id") REFERENCES "assistant_conversations"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "assistant_message_ratings" ADD CONSTRAINT "assistant_message_ratings_message_id_fk" FOREIGN KEY ("message_id") REFERENCES "assistant_messages"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "assistant_message_ratings" ADD CONSTRAINT "assistant_message_ratings_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE;
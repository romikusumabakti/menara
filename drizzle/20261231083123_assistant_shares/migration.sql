SET LOCAL lock_timeout = '5s';--> statement-breakpoint
CREATE TABLE "assistant_share_files" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"share_id" uuid NOT NULL,
	"message_id" uuid NOT NULL,
	"storage_key" text NOT NULL,
	"filename" text NOT NULL,
	"media_type" text NOT NULL,
	"size" integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE "assistant_share_recipients" (
	"share_id" uuid,
	"user_id" uuid,
	"created_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "assistant_share_recipients_pkey" PRIMARY KEY("share_id","user_id")
);
--> statement-breakpoint
CREATE TABLE "assistant_shares" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"conversation_id" uuid NOT NULL CONSTRAINT "assistant_shares_conversation_id_key" UNIQUE,
	"owner_id" uuid NOT NULL,
	"title" text NOT NULL,
	"content" jsonb NOT NULL,
	"requirements" jsonb NOT NULL,
	"copied_at" timestamp DEFAULT now() NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX "assistant_share_files_share_idx" ON "assistant_share_files" ("share_id");--> statement-breakpoint
CREATE INDEX "assistant_share_recipients_user_idx" ON "assistant_share_recipients" ("user_id");--> statement-breakpoint
CREATE INDEX "assistant_shares_owner_idx" ON "assistant_shares" ("owner_id");--> statement-breakpoint
ALTER TABLE "assistant_share_files" ADD CONSTRAINT "assistant_share_files_share_id_fk" FOREIGN KEY ("share_id") REFERENCES "assistant_shares"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "assistant_share_recipients" ADD CONSTRAINT "assistant_share_recipients_share_id_fk" FOREIGN KEY ("share_id") REFERENCES "assistant_shares"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "assistant_share_recipients" ADD CONSTRAINT "assistant_share_recipients_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "assistant_shares" ADD CONSTRAINT "assistant_shares_conversation_id_fk" FOREIGN KEY ("conversation_id") REFERENCES "assistant_conversations"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "assistant_shares" ADD CONSTRAINT "assistant_shares_owner_id_fk" FOREIGN KEY ("owner_id") REFERENCES "users"("id") ON DELETE CASCADE;
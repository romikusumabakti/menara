ALTER TYPE "notification_type" ADD VALUE 'run_succeeded';--> statement-breakpoint
ALTER TYPE "notification_type" ADD VALUE 'issue_commented';--> statement-breakpoint
ALTER TYPE "notification_type" ADD VALUE 'issue_status_changed';--> statement-breakpoint
ALTER TYPE "notification_type" ADD VALUE 'server_disk_low';--> statement-breakpoint
ALTER TYPE "notification_type" ADD VALUE 'server_disk_recovered';--> statement-breakpoint
CREATE TABLE "push_subscriptions" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"user_id" uuid NOT NULL,
	"endpoint" text NOT NULL UNIQUE,
	"p256dh" text NOT NULL,
	"auth" text NOT NULL,
	"user_agent" text,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"last_success_at" timestamp,
	"last_failure_at" timestamp,
	"failure_count" integer DEFAULT 0 NOT NULL
);
--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "locale" text;--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "notification_prefs" jsonb;--> statement-breakpoint
CREATE INDEX "push_subscriptions_user_idx" ON "push_subscriptions" ("user_id");--> statement-breakpoint
ALTER TABLE "push_subscriptions" ADD CONSTRAINT "push_subscriptions_user_id_users_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE;
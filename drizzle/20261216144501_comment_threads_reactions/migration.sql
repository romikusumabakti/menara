SET LOCAL lock_timeout = '5s';--> statement-breakpoint
CREATE TABLE "issue_comment_reactions" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"comment_id" uuid NOT NULL,
	"user_id" uuid,
	"jira_account_id" text,
	"display_name" text,
	"emoji" text NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "issue_comment_reactions_reactor_check" CHECK ("user_id" is not null or "jira_account_id" is not null)
);
--> statement-breakpoint
ALTER TABLE "issue_comments" ADD COLUMN "parent_id" uuid;--> statement-breakpoint
ALTER TABLE "issue_comments" ADD COLUMN "origin" text DEFAULT 'menara' NOT NULL;--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "jira_account_checked_at" timestamp;--> statement-breakpoint
CREATE UNIQUE INDEX "issue_comment_reactions_user_idx" ON "issue_comment_reactions" ("comment_id","user_id","emoji") WHERE "user_id" is not null;--> statement-breakpoint
CREATE UNIQUE INDEX "issue_comment_reactions_external_idx" ON "issue_comment_reactions" ("comment_id","jira_account_id","emoji") WHERE "user_id" is null;--> statement-breakpoint
CREATE INDEX "issue_comment_reactions_user_fk_idx" ON "issue_comment_reactions" ("user_id");--> statement-breakpoint
CREATE INDEX "issue_comments_parent_idx" ON "issue_comments" ("parent_id");--> statement-breakpoint
ALTER TABLE "issue_comment_reactions" ADD CONSTRAINT "issue_comment_reactions_comment_id_issue_comments_id_fkey" FOREIGN KEY ("comment_id") REFERENCES "issue_comments"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "issue_comment_reactions" ADD CONSTRAINT "issue_comment_reactions_user_id_users_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "issue_comments" ADD CONSTRAINT "issue_comments_parent_id_issue_comments_id_fkey" FOREIGN KEY ("parent_id") REFERENCES "issue_comments"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "issue_comments" ADD CONSTRAINT "issue_comments_origin_check" CHECK ("origin" in ('menara', 'jira'));--> statement-breakpoint
UPDATE "issue_comments" SET "origin" = 'jira' WHERE "jira_comment_id" IS NOT NULL;

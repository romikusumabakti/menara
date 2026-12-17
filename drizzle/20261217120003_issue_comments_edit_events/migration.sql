SET LOCAL lock_timeout = '5s';--> statement-breakpoint
CREATE TABLE "issue_events" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"issue_id" uuid NOT NULL,
	"actor_id" uuid,
	"jira_account_id" text,
	"actor_name" text,
	"field" text NOT NULL,
	"from_value" text,
	"to_value" text,
	"at" timestamp NOT NULL,
	"source" text NOT NULL,
	"jira_changelog_id" text,
	CONSTRAINT "issue_events_source_check" CHECK ("source" in ('menara', 'jira'))
);
--> statement-breakpoint
ALTER TABLE "issue_attachments" ADD COLUMN "comment_id" uuid;--> statement-breakpoint
ALTER TABLE "issue_attachments" ADD COLUMN "jira_attachment_id" text;--> statement-breakpoint
ALTER TABLE "issue_attachments" ADD COLUMN "state" text DEFAULT 'attached' NOT NULL;--> statement-breakpoint
ALTER TABLE "issue_comments" ADD COLUMN "edited_at" timestamp;--> statement-breakpoint
ALTER TABLE "issue_comments" ADD COLUMN "deleted_at" timestamp;--> statement-breakpoint
ALTER TABLE "issue_comments" ADD COLUMN "push_state" text;--> statement-breakpoint
ALTER TABLE "issue_comments" ADD COLUMN "push_error" text;--> statement-breakpoint
CREATE INDEX "issue_attachments_comment_idx" ON "issue_attachments" ("comment_id");--> statement-breakpoint
CREATE INDEX "issue_attachments_state_created_idx" ON "issue_attachments" ("state","created_at");--> statement-breakpoint
CREATE INDEX "issue_events_issue_at_idx" ON "issue_events" ("issue_id","at");--> statement-breakpoint
CREATE UNIQUE INDEX "issue_events_changelog_field_idx" ON "issue_events" ("jira_changelog_id","field") WHERE "jira_changelog_id" is not null;--> statement-breakpoint
CREATE INDEX "issue_events_actor_idx" ON "issue_events" ("actor_id");--> statement-breakpoint
ALTER TABLE "issue_attachments" ADD CONSTRAINT "issue_attachments_comment_id_issue_comments_id_fk" FOREIGN KEY ("comment_id") REFERENCES "issue_comments"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "issue_events" ADD CONSTRAINT "issue_events_issue_id_issues_id_fkey" FOREIGN KEY ("issue_id") REFERENCES "issues"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "issue_events" ADD CONSTRAINT "issue_events_actor_id_users_id_fkey" FOREIGN KEY ("actor_id") REFERENCES "users"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "issue_attachments" ADD CONSTRAINT "issue_attachments_state_check" CHECK ("state" in ('draft', 'attached'));--> statement-breakpoint
ALTER TABLE "issue_comments" ADD CONSTRAINT "issue_comments_push_state_check" CHECK ("push_state" in ('pending', 'failed'));
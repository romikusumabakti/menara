SET LOCAL lock_timeout = '5s';--> statement-breakpoint
DROP INDEX "issue_events_changelog_field_idx";--> statement-breakpoint
ALTER TABLE "jira_project_links" ADD COLUMN "changelog_backfill_cursor" uuid;--> statement-breakpoint
ALTER TABLE "jira_project_links" ADD COLUMN "changelog_backfilled_at" timestamp;--> statement-breakpoint
CREATE UNIQUE INDEX "issue_events_issue_changelog_field_idx" ON "issue_events" ("issue_id","jira_changelog_id","field") WHERE "jira_changelog_id" is not null;

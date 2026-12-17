SET LOCAL lock_timeout = '5s';--> statement-breakpoint
ALTER TABLE "jira_project_links" ADD COLUMN "changelog_backfill_cursor" uuid;--> statement-breakpoint
ALTER TABLE "jira_project_links" ADD COLUMN "changelog_backfilled_at" timestamp;

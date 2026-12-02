SET LOCAL lock_timeout = '5s';--> statement-breakpoint
ALTER TABLE "issues" ADD COLUMN "jira_status_id" text;--> statement-breakpoint
ALTER TABLE "issues" ADD COLUMN "jira_status_name" text;--> statement-breakpoint
ALTER TABLE "issues" ADD COLUMN "jira_status_category" text;--> statement-breakpoint
ALTER TABLE "jira_project_links" ADD COLUMN "status_map" jsonb;
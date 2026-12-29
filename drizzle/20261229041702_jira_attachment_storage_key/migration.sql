SET LOCAL lock_timeout = '5s';--> statement-breakpoint
ALTER TABLE "issue_jira_attachments" ADD COLUMN "storage_key" text;
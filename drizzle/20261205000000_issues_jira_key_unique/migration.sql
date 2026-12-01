SET LOCAL lock_timeout = '5s';--> statement-breakpoint
CREATE UNIQUE INDEX "issues_jira_key_unique" ON "issues" ("jira_key") WHERE "jira_key" is not null;
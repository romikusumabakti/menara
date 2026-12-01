SET LOCAL lock_timeout = '5s';--> statement-breakpoint
CREATE TABLE "issue_jira_attachments" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"issue_id" uuid NOT NULL,
	"jira_attachment_id" text NOT NULL,
	"filename" text NOT NULL,
	"mime" text NOT NULL,
	"size_bytes" integer NOT NULL,
	"jira_created_at" timestamp,
	"created_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX "issue_jira_attachments_issue_jira_id_idx" ON "issue_jira_attachments" ("issue_id","jira_attachment_id");--> statement-breakpoint
CREATE INDEX "issue_jira_attachments_jira_id_idx" ON "issue_jira_attachments" ("jira_attachment_id");--> statement-breakpoint
ALTER TABLE "issue_jira_attachments" ADD CONSTRAINT "issue_jira_attachments_issue_id_issues_id_fk" FOREIGN KEY ("issue_id") REFERENCES "issues"("id") ON DELETE CASCADE;
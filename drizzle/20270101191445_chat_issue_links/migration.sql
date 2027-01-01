SET LOCAL lock_timeout = '5s';--> statement-breakpoint
CREATE TABLE "chat_issue_links" (
	"message_id" uuid,
	"issue_id" uuid,
	CONSTRAINT "chat_issue_links_pkey" PRIMARY KEY("message_id","issue_id")
);
--> statement-breakpoint
CREATE INDEX "chat_issue_links_issue_message_idx" ON "chat_issue_links" ("issue_id","message_id");--> statement-breakpoint
ALTER TABLE "chat_issue_links" ADD CONSTRAINT "chat_issue_links_message_id_fk" FOREIGN KEY ("message_id") REFERENCES "chat_messages"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "chat_issue_links" ADD CONSTRAINT "chat_issue_links_issue_id_fk" FOREIGN KEY ("issue_id") REFERENCES "issues"("id") ON DELETE CASCADE;
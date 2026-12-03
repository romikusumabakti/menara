DROP INDEX "activity_created_idx";--> statement-breakpoint
DROP INDEX "issues_updated_at_idx";--> statement-breakpoint
DROP INDEX "issues_created_at_idx";--> statement-breakpoint
DROP INDEX "runs_environment_run_idx";--> statement-breakpoint
CREATE INDEX "activity_created_id_idx" ON "activity_log" ("created_at" DESC NULLS LAST,"id" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "issues_updated_at_id_idx" ON "issues" ("updated_at" DESC NULLS LAST,"id" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "issues_created_at_id_idx" ON "issues" ("created_at" DESC NULLS LAST,"id" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "runs_environment_run_id_idx" ON "runs" ("environment_id","run_at" DESC NULLS LAST,"id" DESC NULLS LAST);
SET LOCAL lock_timeout = '5s';--> statement-breakpoint
CREATE INDEX "runs_recently_finished_idx" ON "runs" ("completed_at" DESC NULLS LAST) WHERE "status" <> 'started';

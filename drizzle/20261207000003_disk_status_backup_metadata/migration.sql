CREATE TABLE "database_backups" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"environment_id" uuid NOT NULL,
	"file_name" text NOT NULL,
	"database_name" text NOT NULL,
	"size_bytes" bigint,
	"note" text,
	"created_by_id" uuid,
	"run_id" uuid,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "runs" ADD COLUMN "error_code" text;--> statement-breakpoint
ALTER TABLE "runs" ADD COLUMN "error_params" jsonb;--> statement-breakpoint
ALTER TABLE "servers" ADD COLUMN "disk" jsonb;--> statement-breakpoint
CREATE UNIQUE INDEX "database_backups_environment_file_idx" ON "database_backups" ("environment_id","file_name");--> statement-breakpoint
ALTER TABLE "database_backups" ADD CONSTRAINT "database_backups_environment_id_environments_id_fkey" FOREIGN KEY ("environment_id") REFERENCES "environments"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "database_backups" ADD CONSTRAINT "database_backups_created_by_id_users_id_fkey" FOREIGN KEY ("created_by_id") REFERENCES "users"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "database_backups" ADD CONSTRAINT "database_backups_run_id_runs_id_fkey" FOREIGN KEY ("run_id") REFERENCES "runs"("id") ON DELETE SET NULL;
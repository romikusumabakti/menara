SET LOCAL lock_timeout = '5s';--> statement-breakpoint
CREATE TABLE "db_client_history" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"user_id" uuid NOT NULL,
	"environment_id" uuid NOT NULL,
	"database" text NOT NULL,
	"text" text NOT NULL,
	"text_truncated" boolean DEFAULT false NOT NULL,
	"kinds" text[] NOT NULL,
	"duration_ms" integer NOT NULL,
	"outcome" text NOT NULL,
	"error_code" text,
	"rows_affected" bigint,
	"created_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "db_client_history_outcome_check" CHECK ("outcome" in ('ok', 'error', 'cancelled'))
);
--> statement-breakpoint
CREATE TABLE "db_client_saved_queries" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"user_id" uuid NOT NULL,
	"project_id" uuid NOT NULL,
	"environment_id" uuid,
	"database" text,
	"name" text NOT NULL,
	"text" text NOT NULL,
	"shared" boolean DEFAULT false NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX "db_client_history_user_database_idx" ON "db_client_history" ("user_id","environment_id","database","id");--> statement-breakpoint
CREATE INDEX "db_client_history_created_at_idx" ON "db_client_history" ("created_at");--> statement-breakpoint
CREATE INDEX "db_client_history_environment_idx" ON "db_client_history" ("environment_id");--> statement-breakpoint
CREATE INDEX "db_client_saved_queries_project_user_idx" ON "db_client_saved_queries" ("project_id","user_id");--> statement-breakpoint
CREATE INDEX "db_client_saved_queries_project_shared_idx" ON "db_client_saved_queries" ("project_id") WHERE "shared";--> statement-breakpoint
CREATE INDEX "db_client_saved_queries_environment_idx" ON "db_client_saved_queries" ("environment_id");--> statement-breakpoint
CREATE INDEX "db_client_saved_queries_user_idx" ON "db_client_saved_queries" ("user_id");--> statement-breakpoint
ALTER TABLE "db_client_history" ADD CONSTRAINT "db_client_history_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "db_client_history" ADD CONSTRAINT "db_client_history_environment_id_fkey" FOREIGN KEY ("environment_id") REFERENCES "environments"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "db_client_saved_queries" ADD CONSTRAINT "db_client_saved_queries_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "db_client_saved_queries" ADD CONSTRAINT "db_client_saved_queries_project_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "db_client_saved_queries" ADD CONSTRAINT "db_client_saved_queries_environment_id_fkey" FOREIGN KEY ("environment_id") REFERENCES "environments"("id") ON DELETE SET NULL;
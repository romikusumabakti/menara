CREATE TABLE "database_previous_copies" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"server_id" uuid NOT NULL,
	"db_location" text NOT NULL,
	"database" text NOT NULL,
	"mechanism" text NOT NULL,
	"copy_name" text NOT NULL,
	"size_bytes" bigint,
	"source_backup" text NOT NULL,
	"run_id" uuid,
	"restored_by" uuid,
	"created_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "database_previous_copies_mechanism_check" CHECK ("mechanism" in ('swap', 'dump'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX "database_previous_copies_location_database_idx" ON "database_previous_copies" ("server_id","db_location","database");--> statement-breakpoint
ALTER TABLE "database_previous_copies" ADD CONSTRAINT "database_previous_copies_server_id_fkey" FOREIGN KEY ("server_id") REFERENCES "servers"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "database_previous_copies" ADD CONSTRAINT "database_previous_copies_run_id_fkey" FOREIGN KEY ("run_id") REFERENCES "runs"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "database_previous_copies" ADD CONSTRAINT "database_previous_copies_restored_by_fkey" FOREIGN KEY ("restored_by") REFERENCES "users"("id") ON DELETE SET NULL;
SET LOCAL lock_timeout = '5s';--> statement-breakpoint
ALTER TYPE "teardown_step_kind" ADD VALUE IF NOT EXISTS 'drop_db_client_login' BEFORE 'remove_tunnel_route';--> statement-breakpoint
CREATE TABLE "db_client_grants" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"service_id" uuid NOT NULL,
	"database" text NOT NULL,
	"login_kind" text NOT NULL,
	"granted_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "db_client_grants_login_kind_check" CHECK ("login_kind" in ('full', 'read'))
);
--> statement-breakpoint
ALTER TABLE "environment_services" ADD COLUMN "db_client_enabled" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "environment_services" ADD COLUMN "db_client_login" text;--> statement-breakpoint
ALTER TABLE "environment_services" ADD COLUMN "db_client_password" text;--> statement-breakpoint
ALTER TABLE "environment_services" ADD COLUMN "db_client_enabled_at" timestamp;--> statement-breakpoint
ALTER TABLE "environment_services" ADD COLUMN "db_client_enabled_by" uuid;--> statement-breakpoint
ALTER TABLE "environment_services" ADD COLUMN "db_client_trust_server_certificate" boolean DEFAULT true NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "db_client_grants_service_database_kind_idx" ON "db_client_grants" ("service_id","database","login_kind");--> statement-breakpoint
ALTER TABLE "db_client_grants" ADD CONSTRAINT "db_client_grants_service_id_fkey" FOREIGN KEY ("service_id") REFERENCES "environment_services"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "environment_services" ADD CONSTRAINT "environment_services_db_client_enabled_by_fkey" FOREIGN KEY ("db_client_enabled_by") REFERENCES "users"("id") ON DELETE SET NULL;
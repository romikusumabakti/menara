SET LOCAL lock_timeout = '5s';--> statement-breakpoint
ALTER TABLE "environment_services" ADD COLUMN "db_client_data_login" text;--> statement-breakpoint
ALTER TABLE "environment_services" ADD COLUMN "db_client_data_password" text;--> statement-breakpoint
ALTER TABLE "db_client_grants" DROP CONSTRAINT "db_client_grants_login_kind_check", ADD CONSTRAINT "db_client_grants_login_kind_check" CHECK ("login_kind" in ('full', 'data', 'read'));
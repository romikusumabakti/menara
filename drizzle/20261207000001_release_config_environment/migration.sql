SET LOCAL lock_timeout = '5s';--> statement-breakpoint
ALTER TABLE "releases" ADD COLUMN "config_environment_id" uuid;--> statement-breakpoint
ALTER TABLE "releases" ADD COLUMN "config_environment_name" text;--> statement-breakpoint
ALTER TABLE "releases" ADD CONSTRAINT "releases_config_environment_id_environments_id_fk" FOREIGN KEY ("config_environment_id") REFERENCES "environments"("id") ON DELETE SET NULL;
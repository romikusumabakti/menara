SET LOCAL lock_timeout = '5s';--> statement-breakpoint
CREATE TABLE "environment_config_components" (
	"environment_id" uuid,
	"component_key" text,
	CONSTRAINT "environment_config_components_pkey" PRIMARY KEY("environment_id","component_key")
);
--> statement-breakpoint
CREATE INDEX "environment_config_components_component_idx" ON "environment_config_components" ("component_key");--> statement-breakpoint
ALTER TABLE "environment_config_components" ADD CONSTRAINT "environment_config_components_environment_id_environments_id_fk" FOREIGN KEY ("environment_id") REFERENCES "environments"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "environment_config_components" ADD CONSTRAINT "environment_config_components_component_key_app_components_component_key_fk" FOREIGN KEY ("component_key") REFERENCES "app_components"("component_key") ON DELETE RESTRICT;
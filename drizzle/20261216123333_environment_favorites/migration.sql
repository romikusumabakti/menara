SET LOCAL lock_timeout = '5s';--> statement-breakpoint
CREATE TABLE "environment_favorites" (
	"user_id" uuid,
	"environment_id" uuid,
	"created_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "environment_favorites_pkey" PRIMARY KEY("user_id","environment_id")
);
--> statement-breakpoint
CREATE INDEX "environment_favorites_user_created_idx" ON "environment_favorites" ("user_id","created_at");--> statement-breakpoint
ALTER TABLE "environment_favorites" ADD CONSTRAINT "environment_favorites_user_id_users_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "environment_favorites" ADD CONSTRAINT "environment_favorites_environment_id_environments_id_fkey" FOREIGN KEY ("environment_id") REFERENCES "environments"("id") ON DELETE CASCADE;
SET LOCAL lock_timeout = '5s';--> statement-breakpoint
ALTER TABLE "environment_deploy_locks" ALTER COLUMN "reason" DROP NOT NULL;
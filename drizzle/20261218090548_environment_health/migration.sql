SET LOCAL lock_timeout = '5s';--> statement-breakpoint
ALTER TYPE "notification_type" ADD VALUE 'environment_down';--> statement-breakpoint
ALTER TYPE "notification_type" ADD VALUE 'environment_recovered';--> statement-breakpoint
ALTER TABLE "environments" ADD COLUMN "health" jsonb;
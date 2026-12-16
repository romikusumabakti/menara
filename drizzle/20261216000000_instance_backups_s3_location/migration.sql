SET LOCAL lock_timeout = '5s';--> statement-breakpoint
ALTER TABLE "instance_backups" ADD COLUMN "s3_endpoint" text;--> statement-breakpoint
ALTER TABLE "instance_backups" ADD COLUMN "s3_bucket" text;--> statement-breakpoint
ALTER TABLE "instance_backups" ADD COLUMN "s3_key_prefix" text;--> statement-breakpoint
-- Best effort: rows written before this migration are assumed to sit under
-- today's destination (true when it never changed since they were written).
UPDATE "instance_backups" b SET "s3_endpoint" = s."backup_s3_endpoint", "s3_bucket" = s."backup_s3_bucket", "s3_key_prefix" = s."backup_s3_key_prefix" FROM "instance_settings" s WHERE s."id" = 1 AND s."backup_s3_bucket" IS NOT NULL AND b."location" = 's3' AND b."object_key" IS NOT NULL;

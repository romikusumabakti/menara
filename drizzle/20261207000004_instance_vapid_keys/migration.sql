ALTER TABLE "instance_settings" ADD COLUMN "vapid_public_key" text;--> statement-breakpoint
ALTER TABLE "instance_settings" ADD COLUMN "vapid_private_key" text;--> statement-breakpoint
ALTER TABLE "instance_settings" ADD CONSTRAINT "instance_settings_vapid_complete_check" CHECK (num_nonnulls("vapid_public_key", "vapid_private_key") in (0, 2));
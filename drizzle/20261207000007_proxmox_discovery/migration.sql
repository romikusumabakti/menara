CREATE TABLE "proxmox_connections" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"name" text NOT NULL UNIQUE,
	"api_url" text NOT NULL,
	"token_id" text NOT NULL,
	"token_secret" text NOT NULL,
	"fingerprint" text NOT NULL,
	"last_sync_at" timestamp,
	"last_error_code" text,
	"last_error_params" jsonb,
	"created_by" uuid,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "proxmox_guests" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"connection_id" uuid NOT NULL,
	"node" text NOT NULL,
	"vmid" integer NOT NULL,
	"type" text NOT NULL,
	"name" text NOT NULL,
	"status" text NOT NULL,
	"template" boolean DEFAULT false NOT NULL,
	"tags" text[] DEFAULT '{}'::text[] NOT NULL,
	"maxcpu" integer DEFAULT 0 NOT NULL,
	"cpu" real DEFAULT 0 NOT NULL,
	"maxmem" bigint DEFAULT 0 NOT NULL,
	"mem" bigint DEFAULT 0 NOT NULL,
	"maxdisk" bigint DEFAULT 0 NOT NULL,
	"uptime" integer DEFAULT 0 NOT NULL,
	"addresses" jsonb DEFAULT '[]' NOT NULL,
	"config_read_at" timestamp,
	"last_seen_at" timestamp NOT NULL,
	"missing_since" timestamp,
	"hidden_at" timestamp,
	"hidden_by" uuid
);
--> statement-breakpoint
ALTER TABLE "servers" ADD COLUMN "proxmox_guest_id" uuid;--> statement-breakpoint
ALTER TABLE "servers" ADD CONSTRAINT "servers_proxmox_guest_id_key" UNIQUE("proxmox_guest_id");--> statement-breakpoint
CREATE INDEX "proxmox_connections_created_by_idx" ON "proxmox_connections" ("created_by");--> statement-breakpoint
CREATE UNIQUE INDEX "proxmox_guests_connection_node_vmid_idx" ON "proxmox_guests" ("connection_id","node","vmid");--> statement-breakpoint
CREATE INDEX "proxmox_guests_hidden_by_idx" ON "proxmox_guests" ("hidden_by");--> statement-breakpoint
ALTER TABLE "proxmox_connections" ADD CONSTRAINT "proxmox_connections_created_by_users_id_fkey" FOREIGN KEY ("created_by") REFERENCES "users"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "proxmox_guests" ADD CONSTRAINT "proxmox_guests_connection_id_proxmox_connections_id_fkey" FOREIGN KEY ("connection_id") REFERENCES "proxmox_connections"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "proxmox_guests" ADD CONSTRAINT "proxmox_guests_hidden_by_users_id_fkey" FOREIGN KEY ("hidden_by") REFERENCES "users"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "servers" ADD CONSTRAINT "servers_proxmox_guest_id_proxmox_guests_id_fkey" FOREIGN KEY ("proxmox_guest_id") REFERENCES "proxmox_guests"("id") ON DELETE SET NULL;
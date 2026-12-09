SET LOCAL lock_timeout = '5s';--> statement-breakpoint
ALTER TABLE "db_client_history" DROP CONSTRAINT "db_client_history_outcome_check", ADD CONSTRAINT "db_client_history_outcome_check" CHECK ("outcome" in ('ok', 'error', 'canceled', 'cancelled'));--> statement-breakpoint
UPDATE "db_client_history" SET "outcome" = 'canceled' WHERE "outcome" = 'cancelled';

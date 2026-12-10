SET LOCAL lock_timeout = '5s';--> statement-breakpoint
-- qa and sandbox merge into dev (spec D): same rules everywhere. Postgres
-- cannot drop an enum value in place, so the type is recreated with the four
-- kinds and the column moved onto it; unset (NULL) rows stay unset.
UPDATE "environments" SET "kind" = 'dev' WHERE "kind" IN ('qa', 'sandbox');--> statement-breakpoint
ALTER TYPE "environment_kind" RENAME TO "environment_kind_old";--> statement-breakpoint
CREATE TYPE "environment_kind" AS ENUM('dev', 'release', 'prod', 'demo');--> statement-breakpoint
ALTER TABLE "environments" ALTER COLUMN "kind" SET DATA TYPE "environment_kind" USING "kind"::text::"environment_kind";--> statement-breakpoint
DROP TYPE "environment_kind_old";

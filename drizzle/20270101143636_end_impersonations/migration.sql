SET LOCAL lock_timeout = '5s';--> statement-breakpoint
-- An impersonation that an older version started carries no other sign of it
-- than this column, which deleting its administrator clears. Ended once, so
-- that none is left to turn into the person's own session.
DELETE FROM "sessions" WHERE "impersonated_by" IS NOT NULL;

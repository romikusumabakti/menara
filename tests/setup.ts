// lib/db builds a postgres client from DATABASE_URL at module load. postgres.js
// connects lazily, so a dummy URL is enough to import the modules under test.
process.env.DATABASE_URL ??= "postgres://user:pass@localhost:5432/db";

// Generated CI pipelines post their build notification to Menara's own URL.
process.env.BETTER_AUTH_URL ??= "https://app.example.net";

// Every deployment has a secrets key; the approval input hash is keyed from
// it (lib/actions/input-hash). A test that needs another one sets its own.
process.env.SECRETS_KEY ??= Buffer.alloc(32, 3).toString("base64");

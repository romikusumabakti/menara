import { execFileSync } from "node:child_process";
import postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  databaseLocationLockKey,
  withDatabaseLocationLock,
} from "@/lib/db-restore/lock";

// The per-location restore lock against a real Postgres: the local
// menara-postgres container's `postgres` database (advisory locks need no
// schema). A second session probes whether the lock is really held.
//
//   SAFE_RESTORE_SCRATCH_DB=1 env -u SECRETS_KEY bun --bun vitest run tests/db-restore-lock-scratch.test.ts
const enabled = process.env.SAFE_RESTORE_SCRATCH_DB === "1";
const CONTAINER = "menara-postgres";
const LOC = { serverId: "s1", dbLocation: "service:acme-db" };

describe.skipIf(!enabled)("withDatabaseLocationLock on Postgres", () => {
  let probe: ReturnType<typeof postgres>;
  let previousUrl: string | undefined;

  beforeAll(() => {
    const password = encodeURIComponent(
      execFileSync("podman", [
        "exec",
        CONTAINER,
        "printenv",
        "POSTGRES_PASSWORD",
      ])
        .toString()
        .trim()
    );
    const url = `postgres://postgres:${password}@127.0.0.1:5432/postgres`;
    previousUrl = process.env.DATABASE_URL;
    process.env.DATABASE_URL = url;
    probe = postgres(url, { max: 1 });
  });
  afterAll(async () => {
    await probe.end({ timeout: 1 });
    process.env.DATABASE_URL = previousUrl;
  });

  /** Whether another session could take the lock right now (and gives it back). */
  async function free(key: string): Promise<boolean> {
    const [row] = await probe<{ locked: boolean }[]>`
      select pg_try_advisory_lock(hashtextextended(${key}, 0)) as locked`;
    if (row?.locked) {
      await probe`select pg_advisory_unlock(hashtextextended(${key}, 0))`;
    }
    return row?.locked === true;
  }

  it("holds the lock in Postgres while the work runs, and releases it after", async () => {
    const key = databaseLocationLockKey(LOC, "postgres", "acme");
    let heldInside: boolean | null = null;
    let nested: unknown = null;
    await withDatabaseLocationLock(LOC, "postgres", "acme", async () => {
      heldInside = !(await free(key));
      nested = await withDatabaseLocationLock(
        LOC,
        "postgres",
        "acme",
        async () => "ran"
      ).catch((err) => err);
    });
    expect(heldInside).toBe(true);
    expect(nested).toMatchObject({
      code: "restoreLocationBusy",
      params: { database: "acme" },
    });
    expect(await free(key)).toBe(true);
  });

  it("releases the lock when the work fails", async () => {
    const key = databaseLocationLockKey(LOC, "postgres", "acme");
    await expect(
      withDatabaseLocationLock(LOC, "postgres", "acme", async () => {
        throw new Error("load failed");
      })
    ).rejects.toThrow("load failed");
    expect(await free(key)).toBe(true);
  });

  it("folds case for SQL Server, not for PostgreSQL, and keeps databases apart", async () => {
    await withDatabaseLocationLock(LOC, "mssql", "ACME", async () => {
      await expect(
        withDatabaseLocationLock(LOC, "mssql", "acme", async () => "ran")
      ).rejects.toMatchObject({ code: "restoreLocationBusy" });
      await expect(
        withDatabaseLocationLock(LOC, "mssql", "other", async () => "ran")
      ).resolves.toBe("ran");
    });
    await withDatabaseLocationLock(LOC, "postgres", "ACME", async () => {
      await expect(
        withDatabaseLocationLock(LOC, "postgres", "acme", async () => "ran")
      ).resolves.toBe("ran");
    });
  });
});

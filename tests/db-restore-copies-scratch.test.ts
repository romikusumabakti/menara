import { execFileSync, spawnSync } from "node:child_process";
import postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

// The previous-copy bookkeeping against a real Postgres: the local
// menara-postgres container, a scratch database migrated with `menara migrate`
// and dropped afterwards.
//
//   SAFE_RESTORE_SCRATCH_DB=1 env -u SECRETS_KEY bun --bun vitest run tests/db-restore-copies-scratch.test.ts
const enabled = process.env.SAFE_RESTORE_SCRATCH_DB === "1";
const CONTAINER = "menara-postgres";
const DB_NAME = "db_restore_copies_scratch";

function psql(db: string, args: string[]) {
  return execFileSync(
    "podman",
    [
      "exec",
      CONTAINER,
      "psql",
      "-U",
      "postgres",
      "-d",
      db,
      "-q",
      "-v",
      "ON_ERROR_STOP=1",
      ...args,
    ],
    { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }
  );
}

describe.skipIf(!enabled)("previous copies on Postgres", () => {
  let client: ReturnType<typeof postgres>;
  let previousUrl: string | undefined;
  let serverId = "";
  let otherServerId = "";
  let hostId = "";
  let userId = "";
  let runId = "";

  beforeAll(async () => {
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
    const url = `postgres://postgres:${password}@127.0.0.1:5432/${DB_NAME}`;
    psql("postgres", [
      "-c",
      `DROP DATABASE IF EXISTS ${DB_NAME} WITH (FORCE)`,
      "-c",
      `CREATE DATABASE ${DB_NAME}`,
    ]);
    const result = spawnSync("bun", ["scripts/cli.ts", "migrate"], {
      encoding: "utf8",
      env: {
        PATH: process.env.PATH ?? "",
        HOME: process.env.HOME ?? "",
        DATABASE_URL: url,
      },
    });
    if (result.status !== 0)
      throw new Error(`migrate failed: ${result.stderr}`);
    previousUrl = process.env.DATABASE_URL;
    process.env.DATABASE_URL = url;
    client = postgres(url, { max: 1, onnotice: () => {} });
    const [a] = await client`
      insert into servers (name, host, username)
      values ('acme-a', '10.0.0.5', 'deploy') returning id`;
    serverId = a?.id as string;
    const [b] = await client`
      insert into servers (name, host, username)
      values ('acme-b', '10.0.0.6', 'deploy') returning id`;
    otherServerId = b?.id as string;
    const [host] = await client`
      insert into database_hosts (server_id, container_name, backup_path, label)
      values (${serverId}::uuid, 'acme-pg', '/backups', 'ACME shared')
      returning id`;
    hostId = host?.id as string;
    const [user] = await client`
      insert into users (id, name, email, email_verified)
      values (uuidv7(), 'QA One', 'qa@example.com', true) returning id`;
    userId = user?.id as string;
    const [project] = await client`
      insert into projects (name, key) values ('ACME', 'ACME') returning id`;
    const [env] = await client`
      insert into environments (project_id, name, slug)
      values (${project?.id}::uuid, 'ACME env', 'acme-env') returning id`;
    const [run] = await client`
      insert into runs (environment_id, description, status, output, run_at)
      values (${env?.id}::uuid, 'restore', 'started', '', now())
      returning id`;
    runId = run?.id as string;
  }, 120_000);

  afterAll(async () => {
    await client?.end();
    process.env.DATABASE_URL = previousUrl;
    psql("postgres", ["-c", `DROP DATABASE IF EXISTS ${DB_NAME} WITH (FORCE)`]);
  });

  const copy = (copyName: string, sourceBackup: string) => ({
    mechanism: "swap" as const,
    copyName,
    copyFolder: null as string | null,
    sizeBytes: 1024,
    sourceBackup,
    runId,
    restoredBy: userId,
  });

  it("upserts, returning the row it replaced", async () => {
    const { getPreviousCopy, setPreviousCopy } = await import(
      "@/lib/db-restore/copies"
    );
    const loc = { serverId, dbLocation: "service:acme-pg" };
    expect(await getPreviousCopy(loc, "acme")).toBeNull();
    expect(
      await setPreviousCopy(loc, "acme", copy("acme__previous", "a.sql"))
    ).toBeNull();
    const replaced = await setPreviousCopy(loc, "acme", {
      ...copy("acme_previous_20261205010101.sql.gz", "b.sql"),
      mechanism: "dump",
      copyFolder: "/backups",
      sizeBytes: null,
    });
    expect(replaced).toMatchObject({
      mechanism: "swap",
      copyName: "acme__previous",
      sourceBackup: "a.sql",
      sizeBytes: 1024,
      runId,
      restoredBy: userId,
    });
    expect(await getPreviousCopy(loc, "acme")).toMatchObject({
      mechanism: "dump",
      copyName: "acme_previous_20261205010101.sql.gz",
      copyFolder: "/backups",
      sizeBytes: null,
      sourceBackup: "b.sql",
    });
    const [count] = await client`
      select count(*)::int as n from database_previous_copies
      where db_location = 'service:acme-pg' and database = 'acme'`;
    expect(count?.n).toBe(1);
  });

  it("is unique per server, location and database", async () => {
    const { getPreviousCopy, setPreviousCopy } = await import(
      "@/lib/db-restore/copies"
    );
    const loc = { serverId, dbLocation: "service:acme-unique" };
    await setPreviousCopy(loc, "one", copy("one__previous", "x.sql"));
    await setPreviousCopy(loc, "two", copy("two__previous", "y.sql"));
    await setPreviousCopy(
      { serverId: otherServerId, dbLocation: loc.dbLocation },
      "one",
      copy("other__previous", "z.sql")
    );
    await setPreviousCopy(
      { serverId, dbLocation: "service:acme-elsewhere" },
      "one",
      copy("elsewhere__previous", "w.sql")
    );
    expect((await getPreviousCopy(loc, "one"))?.copyName).toBe("one__previous");
    expect((await getPreviousCopy(loc, "two"))?.copyName).toBe("two__previous");
    await expect(
      client`
        insert into database_previous_copies
          (server_id, db_location, database, mechanism, copy_name, source_backup)
        values (${serverId}::uuid, 'service:acme-unique', 'one', 'swap', 'dup', 'q.sql')`
    ).rejects.toThrow(/duplicate key/);
  });

  it("rejects a mechanism other than swap or dump", async () => {
    await expect(
      client`
        insert into database_previous_copies
          (server_id, db_location, database, mechanism, copy_name, source_backup)
        values (${serverId}::uuid, 'service:x', 'x', 'rename', 'c', 's.sql')`
    ).rejects.toThrow();
  });

  it("two environments on the same shared database see the same row", async () => {
    const { dbLocationOf, getPreviousCopy, setPreviousCopy } = await import(
      "@/lib/db-restore/copies"
    );
    const envA = dbLocationOf({
      serverId,
      serviceName: "acme-app-a",
      dbKind: "shared",
      databaseHostId: hostId,
    });
    const envB = dbLocationOf({
      serverId,
      serviceName: "acme-app-b",
      dbKind: "shared",
      databaseHostId: hostId,
    });
    expect(envA).toEqual(envB);
    await setPreviousCopy(
      envA,
      "shared_db",
      copy("shared_db__previous", "s.sql")
    );
    expect((await getPreviousCopy(envB, "shared_db"))?.sourceBackup).toBe(
      "s.sql"
    );
  });

  it("renames a row to the new database name", async () => {
    const {
      deletePreviousCopy,
      getPreviousCopy,
      renamePreviousCopyDatabase,
      setPreviousCopy,
    } = await import("@/lib/db-restore/copies");
    const loc = { serverId, dbLocation: "service:acme-rename" };
    await setPreviousCopy(loc, "old_name", copy("old_name__previous", "r.sql"));
    await renamePreviousCopyDatabase(
      loc,
      "old_name",
      "new_name",
      "new_name__previous"
    );
    expect(await getPreviousCopy(loc, "old_name")).toBeNull();
    expect(await getPreviousCopy(loc, "new_name")).toMatchObject({
      copyName: "new_name__previous",
      sourceBackup: "r.sql",
    });
    await deletePreviousCopy(loc, "new_name");
    expect(await getPreviousCopy(loc, "new_name")).toBeNull();
  });

  it("cascades with the server and keeps the row when the run or user goes", async () => {
    const { setPreviousCopy } = await import("@/lib/db-restore/copies");
    const [s] = await client`
      insert into servers (name, host, username)
      values ('acme-c', '10.0.0.7', 'deploy') returning id`;
    const sid = s?.id as string;
    const [leaver] = await client`
      insert into users (id, name, email, email_verified)
      values (uuidv7(), 'Leaver', 'leaver@example.com', true) returning id`;
    await setPreviousCopy({ serverId: sid, dbLocation: "service:c" }, "c", {
      ...copy("c__previous", "c.sql"),
      restoredBy: leaver?.id as string,
    });
    await client`delete from users where id = ${leaver?.id}::uuid`;
    const [kept] = await client`
      select restored_by from database_previous_copies where server_id = ${sid}::uuid`;
    expect(kept?.restored_by).toBeNull();
    await client`delete from servers where id = ${sid}::uuid`;
    const [gone] = await client`
      select count(*)::int as n from database_previous_copies where server_id = ${sid}::uuid`;
    expect(gone?.n).toBe(0);
  });

  it("serializes two first writes of the same key", async () => {
    const { getPreviousCopy, setPreviousCopy } = await import(
      "@/lib/db-restore/copies"
    );
    const loc = { serverId, dbLocation: "service:acme-race" };
    const [a, b] = await Promise.all([
      setPreviousCopy(loc, "race", copy("race__previous", "first.sql")),
      setPreviousCopy(loc, "race", copy("race__previous", "second.sql")),
    ]);
    expect([a, b].filter((r) => r === null)).toHaveLength(1);
    const replaced = a ?? b;
    const winner = await getPreviousCopy(loc, "race");
    expect(replaced?.sourceBackup).not.toBe(winner?.sourceBackup);
    expect(["first.sql", "second.sql"]).toContain(replaced?.sourceBackup);
  });

  it("relocates copies of a renamed dedicated service, on the same server only", async () => {
    const {
      dbLocationOf,
      getPreviousCopy,
      relocatePreviousCopies,
      setPreviousCopy,
    } = await import("@/lib/db-restore/copies");
    const base = { dbKind: "container" as const, databaseHostId: null };
    const from = dbLocationOf({ ...base, serverId, serviceName: "acme-old" });
    const to = dbLocationOf({ ...base, serverId, serviceName: "acme-new" });
    expect(to).not.toEqual(from);
    await setPreviousCopy(from, "one", copy("one__previous", "m.sql"));
    await setPreviousCopy(from, "two", copy("two__previous", "n.sql"));
    // A row already at the new location for "two" is not overwritten.
    await setPreviousCopy(to, "two", copy("kept__previous", "k.sql"));
    expect(
      await relocatePreviousCopies(from, {
        serverId: otherServerId,
        dbLocation: to.dbLocation,
      })
    ).toBe(0);
    expect(await relocatePreviousCopies(from, to)).toBe(1);
    expect((await getPreviousCopy(to, "one"))?.sourceBackup).toBe("m.sql");
    expect((await getPreviousCopy(to, "two"))?.sourceBackup).toBe("k.sql");
    expect(await getPreviousCopy(from, "one")).toBeNull();
  });
  it("leaves the copies where they are while another database service still uses the old location", async () => {
    const { getPreviousCopy, relocatePreviousCopies, setPreviousCopy } =
      await import("@/lib/db-restore/copies");
    const from = { serverId, dbLocation: "service:acme-kept" };
    const to = { serverId, dbLocation: "service:acme-renamed" };
    await setPreviousCopy(from, "kept", copy("kept__previous", "k.sql"));
    // Another environment's database still runs in the old service.
    const [project] = await client`
      insert into projects (name, key) values ('ACME Kept', 'ACMK') returning id`;
    const [env] = await client`
      insert into environments (project_id, name, slug)
      values (${project?.id}::uuid, 'ACME kept', 'acme-kept') returning id`;
    await client`insert into environment_services
      (environment_id, role, server_id, service_type, service_name, db_type, db_name, db_backup_path)
      values (${env?.id}::uuid, 'db', ${serverId}::uuid, 'docker', 'acme-kept', 'postgres', 'kept', '/backups')`;
    expect(await relocatePreviousCopies(from, to)).toBe(0);
    expect((await getPreviousCopy(from, "kept"))?.sourceBackup).toBe("k.sql");
    expect(await getPreviousCopy(to, "kept")).toBeNull();
    // Once no service uses it any more, the copies follow.
    await client`delete from environments where id = ${env?.id}::uuid`;
    expect(await relocatePreviousCopies(from, to)).toBe(1);
    expect((await getPreviousCopy(to, "kept"))?.sourceBackup).toBe("k.sql");
  });

  it("lists the swap copies of a location, and finds a copy stranded by a server move", async () => {
    const {
      previousCopiesAt,
      recordedSwapCopies,
      setPreviousCopy,
      strandedPreviousCopy,
      deletePreviousCopyById,
    } = await import("@/lib/db-restore/copies");
    const here = { serverId, dbLocation: "service:acme-moved" };
    const old = { serverId: otherServerId, dbLocation: "service:acme-moved" };
    await setPreviousCopy(here, "kept", copy("kept__previous", "a.sql"));
    await setPreviousCopy(here, "dumped", {
      ...copy("dumped_previous_20261205100000.sql.gz", "b.sql"),
      mechanism: "dump",
      copyFolder: "/backups",
    });
    expect(await recordedSwapCopies(here)).toEqual([
      { database: "kept", copyName: "kept__previous" },
    ]);
    expect(
      (await previousCopiesAt(here)).sort((a, b) =>
        a.database < b.database ? -1 : 1
      )
    ).toEqual([
      {
        database: "dumped",
        mechanism: "dump",
        copyName: "dumped_previous_20261205100000.sql.gz",
      },
      { database: "kept", mechanism: "swap", copyName: "kept__previous" },
    ]);

    // The project of the run every copy() names.
    const [scope] = await client`
      select e.project_id from runs r join environments e on e.id = r.environment_id
      where r.id = ${runId}::uuid`;
    const projectId = scope?.project_id as string;
    const [otherProject] = await client`
      insert into projects (name, key) values ('ACME Other', 'ACMO') returning id`;

    // A copy recorded on the old server, which no db service uses any more.
    await setPreviousCopy(old, "moved", copy("moved__previous", "c.sql"));
    const stranded = await strandedPreviousCopy(here, "moved", projectId);
    expect(stranded?.serverId).toBe(otherServerId);
    // Only within the project whose run made it (Ruling 23).
    expect(
      await strandedPreviousCopy(here, "moved", otherProject?.id as string)
    ).toBeNull();
    // Not for a shared binding, nor for a database without one.
    expect(
      await strandedPreviousCopy(
        { serverId, dbLocation: "binding:x" },
        "moved",
        projectId
      )
    ).toBeNull();
    expect(await strandedPreviousCopy(here, "other", projectId)).toBeNull();
    // A copy without a run (adopted, or its run pruned) is never matched.
    await setPreviousCopy(old, "norun", {
      ...copy("norun__previous", "d.sql"),
      runId: null,
    });
    expect(await strandedPreviousCopy(here, "norun", projectId)).toBeNull();

    // While an environment's database still lives on the old server, the
    // copy is that environment's, not stranded.
    const [project] = await client`
      insert into projects (name, key) values ('ACME Moved', 'ACMV') returning id`;
    const [env] = await client`
      insert into environments (project_id, name, slug)
      values (${project?.id}::uuid, 'ACME old', 'acme-old') returning id`;
    await client`insert into environment_services
      (environment_id, role, server_id, service_type, service_name, db_type, db_name, db_backup_path)
      values (${env?.id}::uuid, 'db', ${otherServerId}::uuid, 'docker', 'acme-moved', 'postgres', 'moved', '/backups')`;
    expect(await strandedPreviousCopy(here, "moved", projectId)).toBeNull();
    await client`delete from environments where id = ${env?.id}::uuid`;

    // Delete by id removes that row only; a newer row of another key (or
    // the same key, rewritten under a new id) stays.
    await deletePreviousCopyById(stranded?.id as string);
    expect(await strandedPreviousCopy(here, "moved", projectId)).toBeNull();
    const { getPreviousCopy } = await import("@/lib/db-restore/copies");
    await client`delete from database_previous_copies where server_id = ${serverId}::uuid and db_location = 'service:acme-moved' and database = 'kept'`;
    await setPreviousCopy(here, "kept", copy("kept__previous", "newer.sql"));
    await deletePreviousCopyById(stranded?.id as string);
    expect((await getPreviousCopy(here, "kept"))?.sourceBackup).toBe(
      "newer.sql"
    );
  });

  it("claims a database run once, and only while it is started and untouched (Ruling 27)", async () => {
    const { claimRun } = await import("@/lib/run-progress");
    const { DATABASE_RUN_CLAIM } = await import("@/lib/db-restore/runs");
    const [base] =
      await client`select environment_id from runs where id = ${runId}::uuid`;
    const envId = base?.environment_id as string;
    const insert = async (status: string, output: string) => {
      const [row] = await client`
        insert into runs (environment_id, description, status, kind, output, run_at)
        values (${envId}::uuid, 'Claim test', ${status}, 'restore', ${output}, now())
        returning id`;
      return row?.id as string;
    };
    const fresh = await insert("started", "");
    expect(await claimRun(fresh, DATABASE_RUN_CLAIM)).toBe(true);
    expect(await claimRun(fresh, DATABASE_RUN_CLAIM)).toBe(false);
    const [claimed] =
      await client`select output from runs where id = ${fresh}::uuid`;
    expect(claimed?.output).toContain(DATABASE_RUN_CLAIM);
    expect(await claimRun(await insert("failed", ""), DATABASE_RUN_CLAIM)).toBe(
      false
    );
    expect(
      await claimRun(await insert("started", "[t] step\n"), DATABASE_RUN_CLAIM)
    ).toBe(false);
  });

  it("fails database runs a stopped worker left running, and only those (Ruling 27)", async () => {
    const { failInterruptedDatabaseRuns, DATABASE_RUN_CLAIM } = await import(
      "@/lib/db-restore/runs"
    );
    const [base] =
      await client`select environment_id from runs where id = ${runId}::uuid`;
    const envId = base?.environment_id as string;
    const insert = async (
      description: string,
      status: string,
      kind: string | null,
      output: string
    ) => {
      const [row] = await client`
        insert into runs (environment_id, description, status, kind, output, run_at)
        values (${envId}::uuid, ${description}, ${status}, ${kind}, ${output}, now())
        returning id`;
      return row?.id as string;
    };
    const claimed = `[2026-12-05T10:00:00.000Z] ${DATABASE_RUN_CLAIM}\n[2026-12-05T10:00:01.000Z] Swapping\n`;
    const restore = await insert("Restore acme", "started", "restore", claimed);
    const drop = await insert("Drop database (acme)", "started", null, claimed);
    // A long log whose claim line was cut off the kept tail.
    const clipped = await insert(
      "Restore big",
      "started",
      "restore",
      "[t] …\n"
    );
    const queued = await insert("Restore queued", "started", "restore", "");
    const backup = await insert("Backup", "started", "backup", "[t] dumping\n");
    const other = await insert(
      "Restart app",
      "started",
      null,
      "[t] restarting\n"
    );
    const done = await insert("Restore done", "success", "restore", claimed);
    // The claim test above left two started runs of its own.
    expect(await failInterruptedDatabaseRuns()).toBeGreaterThanOrEqual(3);
    const rows = await client`
      select id, status, error_code, error_params from runs
      where id in ${client([restore, drop, clipped, queued, backup, other, done])}`;
    const by = Object.fromEntries(rows.map((r) => [r.id as string, r]));
    for (const id of [restore, drop, clipped]) {
      expect(by[id]).toMatchObject({
        status: "failed",
        error_code: "restoreNeedsReview",
        error_params: { reason: "interrupted" },
      });
    }
    expect(by[queued]?.status).toBe("started");
    expect(by[backup]?.status).toBe("started");
    expect(by[other]?.status).toBe("started");
    expect(by[done]?.status).toBe("success");
  });

  it("finds the safety dumps any location recorded on a server, with their folders", async () => {
    const { recordedDumpCopiesOnServer, setPreviousCopy } = await import(
      "@/lib/db-restore/copies"
    );
    const dump = (name: string) => ({
      ...copy(name, "s.sql"),
      mechanism: "dump" as const,
      copyFolder: "/srv/shared-backups",
    });
    await setPreviousCopy(
      { serverId, dbLocation: "service:acme-shared-a" },
      "a",
      dump("a_previous_20261205100000.sql.gz")
    );
    await setPreviousCopy(
      { serverId, dbLocation: "binding:other-host" },
      "b",
      dump("b_previous_20261205100000.sql.gz")
    );
    await setPreviousCopy(
      { serverId: otherServerId, dbLocation: "service:acme-shared-a" },
      "c",
      dump("c_previous_20261205100000.sql.gz")
    );
    const names = (await recordedDumpCopiesOnServer(serverId))
      .filter((c) => c.copyFolder === "/srv/shared-backups")
      .map((c) => c.copyName)
      .sort();
    expect(names).toEqual([
      "a_previous_20261205100000.sql.gz",
      "b_previous_20261205100000.sql.gz",
    ]);
  });

  it("tells whether the run that recorded a copy succeeded", async () => {
    const { previousCopyRunSucceeded } = await import(
      "@/lib/db-restore/copies"
    );
    const [base] =
      await client`select environment_id from runs where id = ${runId}::uuid`;
    const envId = base?.environment_id as string;
    const insert = async (status: string) => {
      const [row] = await client`
        insert into runs (environment_id, description, status, kind, output, run_at)
        values (${envId}::uuid, 'Status test', ${status}, 'restore', '', now())
        returning id`;
      return row?.id as string;
    };
    expect(await previousCopyRunSucceeded(await insert("success"))).toBe(true);
    expect(await previousCopyRunSucceeded(await insert("failed"))).toBe(false);
    expect(await previousCopyRunSucceeded(await insert("started"))).toBe(false);
    expect(await previousCopyRunSucceeded(null)).toBe(false);
    expect(
      await previousCopyRunSucceeded("01a157b8-794f-7f5c-8a72-000000000000")
    ).toBe(false);
  });
});

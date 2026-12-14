import { execFileSync, spawnSync } from "node:child_process";
import postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

// Backup metadata repository (upsert, list, notes)
// against a real Postgres: the local menara-postgres container, a scratch
// database migrated with `menara migrate` and dropped afterwards.
//
//   BACKUP_META_SCRATCH_DB=1 env -u SECRETS_KEY bun --bun vitest run tests/backup-metadata-scratch.test.ts
const enabled = process.env.BACKUP_META_SCRATCH_DB === "1";
const CONTAINER = "menara-postgres";
const DB_NAME = "backup_meta_scratch";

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

describe.skipIf(!enabled)("backup metadata on Postgres", () => {
  let client: ReturnType<typeof postgres>;
  let previousUrl: string | undefined;
  let environmentId = "";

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
    const [project] = await client`
      insert into projects (name, key) values ('ACME', 'ACME') returning id`;
    const [env] = await client`
      insert into environments (project_id, name, slug)
      values (${project?.id}::uuid, 'ACME env', 'acme-env') returning id`;
    environmentId = env?.id as string;
  }, 120_000);

  afterAll(async () => {
    await client?.end();
    process.env.DATABASE_URL = previousUrl;
    psql("postgres", ["-c", `DROP DATABASE IF EXISTS ${DB_NAME} WITH (FORCE)`]);
  });

  const FILE = "acme_2026-12-01T01-00-00-000Z.sql.gz";
  let userId = "";
  let runId = "";

  async function seed() {
    const [user] = await client`
      insert into users (id, name, email, email_verified)
      values (uuidv7(), 'QA One', 'qa@example.com', true)
      returning id`;
    userId = user?.id as string;
    const [run] = await client`
      insert into runs (environment_id, description, status, output, run_at)
      values (${environmentId}::uuid, 'backup', 'started', '', now())
      returning id`;
    runId = run?.id as string;
  }

  it("inserts a row, then a re-run refreshes it but keeps the note", async () => {
    const { upsertBackupRecord, listBackupRecords } = await import(
      "@/lib/backups/metadata"
    );
    await seed();
    await upsertBackupRecord({
      environmentId,
      fileName: FILE,
      databaseName: "acme",
      sizeBytes: 100,
      createdById: userId,
      runId,
      note: "first",
    });
    await upsertBackupRecord({
      environmentId,
      fileName: FILE,
      databaseName: "acme",
      sizeBytes: 250,
      createdById: userId,
      runId,
      note: null,
    });
    const rows = await listBackupRecords(environmentId);
    expect(rows).toEqual([
      {
        fileName: FILE,
        note: "first",
        databaseName: "acme",
        runDescription: "backup",
        createdBy: { id: userId, name: "QA One", image: null },
      },
    ]);
    const [stored] = await client`
      select size_bytes from database_backups where file_name = ${FILE}`;
    expect(Number(stored?.size_bytes)).toBe(250);
  });

  it("lists only the requested file names and none for an empty list", async () => {
    const { listBackupRecords } = await import("@/lib/backups/metadata");
    expect(await listBackupRecords(environmentId, ["other.sql"])).toEqual([]);
    expect(await listBackupRecords(environmentId, [])).toEqual([]);
    expect(await listBackupRecords(environmentId, [FILE])).toHaveLength(1);
  });

  it("setBackupNote edits, clears, and creates a row for an unrecorded file", async () => {
    const { setBackupNote, listBackupRecords } = await import(
      "@/lib/backups/metadata"
    );
    await setBackupNote(environmentId, FILE, "changed", { id: userId });
    expect((await listBackupRecords(environmentId, [FILE]))[0]?.note).toBe(
      "changed"
    );
    await setBackupNote(environmentId, FILE, "  ", { id: userId });
    expect(
      (await listBackupRecords(environmentId, [FILE]))[0]?.note
    ).toBeNull();

    const outside = "legacy_2026-11-01T00-00-00-000Z.sql";
    await setBackupNote(environmentId, outside, "made by hand", {
      id: userId,
    });
    const [row] = await client`
      select database_name, size_bytes, created_by_id
      from database_backups where file_name = ${outside}`;
    expect(row).toMatchObject({
      database_name: "legacy",
      size_bytes: null,
      created_by_id: null,
    });
  });

  it("records activity with the note cut to 200 characters", async () => {
    const { setBackupNote } = await import("@/lib/backups/metadata");
    await setBackupNote(environmentId, FILE, "n".repeat(1500), {
      id: userId,
    });
    const [row] = await client`
      select actor_id, data from activity_log
      where action = 'database.backupNoteChanged'
      order by created_at desc limit 1`;
    expect(row?.actor_id).toBe(userId);
    expect(row?.data).toMatchObject({
      environment: "ACME env",
      database: "acme",
      file: FILE,
    });
    expect((row?.data as { note: string } | undefined)?.note).toHaveLength(200);
  });

  it("refuses a note over 2000 characters", async () => {
    const { setBackupNote } = await import("@/lib/backups/metadata");
    await expect(
      setBackupNote(environmentId, FILE, "x".repeat(2001), { id: userId })
    ).rejects.toThrow(/2000/);
  });
  it("deletes only the named rows of one environment", async () => {
    const { upsertBackupRecord, deleteBackupRecords, listBackupRecords } =
      await import("@/lib/backups/metadata");
    const keep = "acme_2026-11-30T00-00-00-000Z.sql.gz";
    const gone = "acme_2026-11-29T00-00-00-000Z.sql.gz";
    for (const fileName of [keep, gone]) {
      await upsertBackupRecord({
        environmentId,
        fileName,
        databaseName: "acme",
        sizeBytes: 1,
        createdById: null,
        runId: null,
      });
    }
    await deleteBackupRecords(environmentId, [gone]);
    await deleteBackupRecords(environmentId, []);
    const names = (await listBackupRecords(environmentId, [keep, gone])).map(
      (r) => r.fileName
    );
    expect(names).toEqual([keep]);
  });
  it("a backup run's snapshot names the file it made", async () => {
    const { upsertBackupRecord } = await import("@/lib/backups/metadata");
    const { getRunSnapshotFor } = await import("@/server/services/runs");
    const [env] = await client`
      select project_id from environments where id = ${environmentId}::uuid`;
    const scope = {
      userId,
      orgRole: "admin" as const,
      projectRoles: { [env?.project_id as string]: "engineer" as const },
      seesAllProjects: true,
    };
    const [made] = await client`
      insert into runs (environment_id, description, status, output, run_at)
      values (${environmentId}::uuid, 'backup', 'success', '', now())
      returning id`;
    const [other] = await client`
      insert into runs (environment_id, description, status, output, run_at)
      values (${environmentId}::uuid, 'deploy', 'success', '', now())
      returning id`;
    const file = "acme_2026-12-05T00-00-00-000Z.sql.gz";
    await upsertBackupRecord({
      environmentId,
      fileName: file,
      databaseName: "acme",
      sizeBytes: 1,
      createdById: userId,
      runId: made?.id as string,
      note: null,
    });
    expect(
      (await getRunSnapshotFor(scope, made?.id as string))?.backupFile
    ).toBe(file);
    expect(
      (await getRunSnapshotFor(scope, other?.id as string))?.backupFile
    ).toBeNull();
  });
});

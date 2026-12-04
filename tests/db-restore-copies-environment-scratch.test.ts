import { execFileSync, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import postgres from "postgres";
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";

// A dedicated database's previous copies follow a service rename through
// updateEnvironment, against a real Postgres: a throwaway database in the
// local menara-postgres container, migrated with `menara migrate` and dropped
// afterwards.
//
//   SAFE_RESTORE_SCRATCH_DB=1 env -u SECRETS_KEY bun --bun vitest run tests/db-restore-copies-environment-scratch.test.ts
const enabled = process.env.SAFE_RESTORE_SCRATCH_DB === "1";
const CONTAINER = "menara-postgres";
const DB_NAME = `db_restore_env_${randomBytes(4).toString("hex")}`;
process.env.SECRETS_KEY ??= randomBytes(32).toString("base64");

const session = vi.hoisted(() => ({
  user: { id: "", role: "admin", name: "Admin" },
  signInMethod: "passkey",
}));
vi.mock("@/lib/auth", () => ({
  auth: { api: { getSession: async () => null }, handler: vi.fn() },
}));
vi.mock("@/lib/auth-session", () => {
  const current = async () => ({
    user: session.user,
    session: { signInMethod: session.signInMethod },
  });
  return { requireSession: current, getServerSession: current };
});
vi.mock("@/lib/queue", () => ({
  enqueue: vi.fn(),
  scheduleInstanceBackup: vi.fn(async () => {}),
  INSTANCE_BACKUP_MANUAL_JOB_ID: "instance-backup-manual",
}));
vi.mock("@/server/i18n", () => ({
  getServerTranslator: async () => (key: string) => key,
}));

const ADMIN = "00000000-0000-7000-8000-00000000f001";
const PROJECT_A = "00000000-0000-7000-8000-00000000a001";
const ENV_A = "00000000-0000-7000-8000-00000000a0e1";
const SERVER = "00000000-0000-7000-8000-000000000051";
const OTHER_SERVER = "00000000-0000-7000-8000-000000000052";

const as = (id: string, role: string) => {
  session.user = { id, role, name: role };
};

async function rootSql() {
  const password = encodeURIComponent(
    execFileSync("podman", ["exec", CONTAINER, "printenv", "POSTGRES_PASSWORD"])
      .toString()
      .trim()
  );
  return {
    base: `postgres://postgres:${password}@127.0.0.1:5432`,
    root: postgres(`postgres://postgres:${password}@127.0.0.1:5432/postgres`, {
      max: 1,
      onnotice: () => {},
    }),
  };
}

describe.skipIf(!enabled)(
  "previous copies follow a database service rename",
  () => {
    let sql: ReturnType<typeof postgres>;
    let previousUrl: string | undefined;
    let svc: typeof import("@/server/services/environments");

    const locations = async () =>
      (
        await sql<{ server_id: string; db_location: string }[]>`
        select server_id, db_location from database_previous_copies
        order by db_location`
      ).map((r) => `${r.server_id === SERVER ? "S1" : "S2"}:${r.db_location}`);

    beforeAll(async () => {
      const { base, root } = await rootSql();
      await root.unsafe(`create database ${DB_NAME}`);
      await root.end();
      const url = `${base}/${DB_NAME}`;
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
      sql = postgres(url, { max: 1, onnotice: () => {} });
      await sql`insert into users (id, name, email, role)
      values (${ADMIN}, 'Ayu', 'ayu@example.com', 'admin')`;
      await sql`insert into projects (id, name, key) values (${PROJECT_A}, 'Kestrel', 'KES')`;
      await sql`insert into servers (id, name, host, username) values
      (${SERVER}, 'Kestrel box', '192.0.2.10', 'deploy'),
      (${OTHER_SERVER}, 'Kestrel box 2', '192.0.2.11', 'deploy')`;
      svc = await import("@/server/services/environments");
    });

    afterAll(async () => {
      await sql?.end();
      if (previousUrl === undefined) delete process.env.DATABASE_URL;
      else process.env.DATABASE_URL = previousUrl;
      if (!enabled) return;
      const { root } = await rootSql();
      await root.unsafe(`drop database if exists ${DB_NAME} with (force)`);
      await root.end();
    });

    beforeEach(async () => {
      await sql`delete from database_previous_copies`;
      await sql`delete from environments`;
      await sql`insert into environments (id, project_id, name, slug, created_slug)
      values (${ENV_A}, ${PROJECT_A}, 'Kestrel QA', 'qa', 'qa')`;
      await sql`insert into environment_services
      (environment_id, role, server_id, service_type, service_name, db_type, db_name, db_backup_path)
      values (${ENV_A}, 'db', ${SERVER}, 'docker', 'kes-db-1', 'postgres', 'kes_qa', '/backups/kes')`;
      await sql`insert into database_previous_copies
      (server_id, db_location, database, mechanism, copy_name, source_backup)
      values (${SERVER}, 'service:kes-db-1', 'kes_qa', 'swap', 'kes_qa__previous', 'a.sql')`;
      as(ADMIN, "admin");
    });

    it("moves the copies when the database service is renamed", async () => {
      const result = await svc.updateEnvironment(ENV_A, {
        dbServiceName: "kes-db-2",
      });
      expect(result).toMatchObject({ success: true });
      expect(await locations()).toEqual(["S1:service:kes-db-2"]);
    });

    it("leaves the copies alone when the server changes", async () => {
      const result = await svc.updateEnvironment(ENV_A, {
        dbServerId: OTHER_SERVER,
        dbServiceName: "kes-db-2",
      });
      expect(result).toMatchObject({ success: true });
      expect(await locations()).toEqual(["S1:service:kes-db-1"]);
    });

    it("leaves the copies alone when another field changes", async () => {
      const result = await svc.updateEnvironment(ENV_A, {
        name: "Kestrel QA 2",
      });
      expect(result).toMatchObject({ success: true });
      expect(await locations()).toEqual(["S1:service:kes-db-1"]);
    });
  }
);

import { execFileSync, spawnSync } from "node:child_process";
import postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { ServerDisk, ServerDiskMount } from "@/lib/disk/types";

// Disk monitoring against a real Postgres: the local menara-postgres
// container, a scratch database migrated with `menara migrate` and dropped
// afterwards. SSH is mocked.
//
//   DISK_MONITOR_SCRATCH_DB=1 env -u SECRETS_KEY bun --bun vitest run tests/disk-monitor-scratch.test.ts
const enabled = process.env.DISK_MONITOR_SCRATCH_DB === "1";
const CONTAINER = "menara-postgres";
const DB_NAME = "disk_monitor_scratch";

const ssh = vi.hoisted(() => ({ openSsh: vi.fn() }));
vi.mock("@/lib/ssh", () => ssh);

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

const GIB = 1024 ** 3;
const mount = (
  name: string,
  freeBytes: number,
  checkedAt: string
): ServerDiskMount => ({
  mount: name,
  paths: [name],
  totalBytes: 100 * GIB,
  freeBytes,
  checkedAt,
});

describe.skipIf(!enabled)("disk monitoring on Postgres", () => {
  let client: ReturnType<typeof postgres>;
  let previousUrl: string | undefined;
  let healthyId = "";
  let lockedOutId = "";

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
    // UTC like the app's own connection (lib/db), so default timestamps are
    // the naive UTC the monitor compares against.
    client = postgres(url, {
      max: 1,
      onnotice: () => {},
      connection: { TimeZone: "UTC" },
    });
    const [healthy] = await client`
      insert into servers (name, host, username, auth)
      values ('ACME 1', '192.0.2.10', 'ops', 'key') returning id`;
    const [lockedOut] = await client`
      insert into servers (name, host, username, auth)
      values ('ACME 2', '192.0.2.20', 'ops', 'key') returning id`;
    healthyId = healthy?.id as string;
    lockedOutId = lockedOut?.id as string;
    const [project] = await client`
      insert into projects (name, key) values ('ACME', 'ACME') returning id`;
    const [env] = await client`
      insert into environments (project_id, name, slug)
      values (${project?.id}::uuid, 'ACME env', 'acme-env') returning id`;
    await client`
      insert into environment_services
        (environment_id, role, server_id, service_type, service_name,
         db_type, db_name, db_backup_path)
      values (${env?.id}::uuid, 'db', ${healthyId}::uuid, 'systemd',
              'postgresql', 'postgres', 'acme', '/var/backups/acme')`;
  }, 120_000);

  afterAll(async () => {
    await client?.end();
    process.env.DATABASE_URL = previousUrl;
    psql("postgres", ["-c", `DROP DATABASE IF EXISTS ${DB_NAME} WITH (FORCE)`]);
  });

  async function storedDisk(id: string): Promise<ServerDisk | null> {
    const [row] = await client`select disk from servers where id = ${id}::uuid`;
    return (row?.disk as ServerDisk | null) ?? null;
  }

  it("merges per mount: the newer measurement wins, status recomputed", async () => {
    const { mergeServerDisk } = await import("@/lib/disk/monitor");
    const now = Date.now();
    const older = new Date(now - 60_000).toISOString();
    const newer = new Date(now).toISOString();

    await mergeServerDisk(healthyId, [
      mount("/", 50 * GIB, newer),
      mount("/srv", 50 * GIB, older),
    ]);
    // A second writer with an older "/" and a newer "/srv", concurrently with
    // a third that only measured "/var".
    await Promise.all([
      mergeServerDisk(healthyId, [
        mount("/", 1 * GIB, older),
        mount("/srv", 1 * GIB, newer),
      ]),
      mergeServerDisk(healthyId, [mount("/var", 40 * GIB, newer)]),
    ]);

    const disk = await storedDisk(healthyId);
    expect(disk?.mounts).toEqual([
      mount("/", 50 * GIB, newer),
      mount("/srv", 1 * GIB, newer),
      mount("/var", 40 * GIB, newer),
    ]);
    expect(disk?.status).toBe("critical");
  });

  it("sweeps every server, marking the one whose sign-in fails unknown", async () => {
    const { checkAllServersDisk } = await import("@/lib/disk/monitor");
    const header =
      "Filesystem 1-blocks Used Available Capacity Mounted on\n" +
      `/dev/sda1 ${100 * GIB} ${30 * GIB} ${70 * GIB} 30% /`;
    const commands: string[] = [];
    ssh.openSsh.mockImplementation(async (t: { host: string }) => {
      if (t.host === "192.0.2.20") {
        throw Object.assign(new Error("denied"), {
          level: "client-authentication",
        });
      }
      return {
        execCommand: async (command: string) => {
          commands.push(command);
          return {
            code: 0,
            signal: null,
            stderr: "",
            stdout: command.includes("__menara_docker_root__")
              ? "__menara_docker_root__\n__menara_deployments__\n"
              : `__menara_df_0__\n${header}\n__menara_df_1__\n${header}\n__menara_df_2__\n${header}`,
          };
        },
        dispose: () => {},
      };
    });

    await checkAllServersDisk();

    expect(await storedDisk(lockedOutId)).toMatchObject({
      status: "unknown",
      error: "authFailed",
      mounts: [],
    });
    const healthy = await storedDisk(healthyId);
    expect(healthy?.status).not.toBe("unknown");
    expect(healthy?.mounts.find((m) => m.mount === "/")).toMatchObject({
      paths: ["/", "/var", "/var/backups/acme"],
      freeBytes: 70 * GIB,
    });
    expect(commands.some((c) => c.includes("/var/backups/acme"))).toBe(true);

    // The next sweep leaves the locked-out server alone (repeated failed
    // sign-ins can lock the account) until its credentials change.
    const hosts = () =>
      ssh.openSsh.mock.calls.map((c) => (c[0] as { host: string }).host);
    ssh.openSsh.mockClear();
    await checkAllServersDisk();
    expect(hosts()).not.toContain("192.0.2.20");
    expect(hosts()).toContain("192.0.2.10");

    // An edit (as the servers service writes it) brings it back.
    await client`UPDATE servers SET updated_at = ${new Date()} WHERE id = ${lockedOutId}`;
    ssh.openSsh.mockClear();
    await checkAllServersDisk();
    expect(hosts()).toContain("192.0.2.20");
  });
});

import { execFileSync, spawnSync } from "node:child_process";
import postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { EnvironmentHealth } from "@/lib/health/types";

// Intentional stops against a real Postgres: the local menara-postgres
// container, a scratch database migrated with `menara migrate` and dropped
// afterwards. Notifications are captured, not delivered.
//
//   HEALTH_MONITOR_SCRATCH_DB=1 env -u SECRETS_KEY bun --bun vitest run tests/health-control-scratch.test.ts
const enabled = process.env.HEALTH_MONITOR_SCRATCH_DB === "1";
const CONTAINER = "menara-postgres";
const DB_NAME = "health_control_scratch";

const notices = vi.hoisted(() => ({ sent: [] as Record<string, unknown>[] }));
vi.mock("@/lib/notifications", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/notifications")>()),
  notifyEnvironmentHealth: async (notice: Record<string, unknown>) => {
    notices.sent.push(notice);
  },
}));

const ssh = vi.hoisted(() => ({ executeRemoteCommand: vi.fn() }));
vi.mock("@/lib/ssh", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/ssh")>()),
  ...ssh,
}));

// Runs just before a run is completed, to see what a sweep could see then.
const progress = vi.hoisted(() => ({
  beforeComplete: null as null | (() => Promise<void>),
}));
vi.mock("@/lib/run-progress", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/run-progress")>();
  return {
    ...actual,
    completeRun: async (...args: Parameters<typeof actual.completeRun>) => {
      await progress.beforeComplete?.();
      return actual.completeRun(...args);
    },
  };
});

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

describe.skipIf(!enabled)("intentional stops on Postgres", () => {
  let client: ReturnType<typeof postgres>;
  let previousUrl: string | undefined;
  let projectId = "";
  let userId = "";
  let serverId = "";
  let counter = 0;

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
    client = postgres(url, {
      max: 1,
      onnotice: () => {},
      connection: { TimeZone: "UTC" },
    });
    const [user] = await client`
      insert into users (id, name, email) values (uuidv7(), 'Engineer', 'eng@example.com') returning id`;
    userId = user?.id as string;
    const [project] = await client`
      insert into projects (name, key) values ('ACME', 'ACME') returning id`;
    projectId = project?.id as string;
    const [server] = await client`
      insert into servers (name, host, username, auth)
      values ('ACME srv', '192.0.2.10', 'ops', 'key') returning id`;
    serverId = server?.id as string;
  }, 120_000);

  afterAll(async () => {
    await client?.end();
    process.env.DATABASE_URL = previousUrl;
    psql("postgres", ["-c", `DROP DATABASE IF EXISTS ${DB_NAME} WITH (FORCE)`]);
  });

  async function addEnv(): Promise<string> {
    counter++;
    const [env] = await client`
      insert into environments (project_id, name, slug, url)
      values (${projectId}::uuid, ${`ACME ${counter}`}, ${`acme-${counter}`},
              'https://acme.example.com') returning id`;
    const id = env?.id as string;
    for (const role of ["backend", "frontend"]) {
      await client`
        insert into environment_services
          (environment_id, role, server_id, service_type, service_name)
        values (${id}::uuid, ${role}, ${serverId}::uuid, 'docker', ${`acme-${role}`})`;
    }
    return id;
  }

  async function control(
    environmentId: string,
    role: string,
    action: "start" | "stop" | "restart"
  ) {
    const [run] = await client`
      insert into runs (environment_id, user_id, description, status, run_at)
      values (${environmentId}::uuid, ${userId}::uuid, ${`${action} ${role}`}, 'started', now())
      returning id`;
    const { processJob } = await import("@/lib/jobs/processor");
    return processJob({
      name: "service/control.requested",
      data: { environmentId, role, action, runId: run?.id },
    } as never);
  }

  async function health(id: string) {
    const [row] =
      await client`select health from environments where id = ${id}::uuid`;
    return row?.health as EnvironmentHealth | null;
  }

  it("a stop writes the marker with the run's user, even before any sweep", async () => {
    const id = await addEnv();
    ssh.executeRemoteCommand.mockResolvedValue("");
    await control(id, "backend", "stop");
    expect(await health(id)).toMatchObject({
      status: "stopped",
      stoppedOnPurpose: [{ role: "backend", byUserId: userId }],
    });
  });

  it("start or restart of another role keeps it; of that role clears it", async () => {
    const id = await addEnv();
    ssh.executeRemoteCommand.mockResolvedValue("");
    await control(id, "backend", "stop");
    await control(id, "frontend", "restart");
    expect((await health(id))?.stoppedOnPurpose).toBeDefined();
    await control(id, "backend", "start");
    expect(await health(id)).toMatchObject({ status: "unknown" });
    expect((await health(id))?.stoppedOnPurpose).toBeUndefined();

    await control(id, "backend", "stop");
    await control(id, "backend", "restart");
    expect((await health(id))?.stoppedOnPurpose).toBeUndefined();
  });

  it("stays stopped while another role it stopped is still down", async () => {
    const id = await addEnv();
    ssh.executeRemoteCommand.mockResolvedValue("");
    await control(id, "backend", "stop");
    await control(id, "frontend", "stop");
    await control(id, "frontend", "start");
    expect(await health(id)).toMatchObject({
      status: "stopped",
      stoppedOnPurpose: [{ role: "backend" }],
    });
    await control(id, "backend", "start");
    expect(await health(id)).toMatchObject({ status: "unknown" });
    expect((await health(id))?.stoppedOnPurpose).toBeUndefined();
  });

  it("writes the marker and clears it before the run completes", async () => {
    const id = await addEnv();
    ssh.executeRemoteCommand.mockResolvedValue("");
    const seen: (EnvironmentHealth | null)[] = [];
    progress.beforeComplete = async () => {
      seen.push(await health(id));
    };
    try {
      await control(id, "backend", "stop");
      await control(id, "backend", "start");
    } finally {
      progress.beforeComplete = null;
    }
    // Once the run is complete a sweep is no longer skipped: by then the
    // marker must already say it was on purpose (and be gone after a start).
    expect(seen[0]).toMatchObject({
      status: "stopped",
      stoppedOnPurpose: [{ role: "backend" }],
    });
    expect(seen[1]).toMatchObject({ status: "unknown" });
    expect(seen[1]?.stoppedOnPurpose).toBeUndefined();
  });

  it("a failed stop writes nothing", async () => {
    const id = await addEnv();
    ssh.executeRemoteCommand.mockRejectedValue(new Error("ssh down"));
    await expect(control(id, "backend", "stop")).rejects.toThrow();
    expect(await health(id)).toBeNull();
  });
});

import { execFileSync, spawnSync } from "node:child_process";
import postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { EnvironmentHealth } from "@/lib/health/types";

// Health monitoring against a real Postgres: the local menara-postgres
// container, a scratch database migrated with `menara migrate` and dropped
// afterwards. Notifications are captured, not delivered.
//
//   HEALTH_MONITOR_SCRATCH_DB=1 env -u SECRETS_KEY bun --bun vitest run tests/health-monitor-scratch.test.ts
const enabled = process.env.HEALTH_MONITOR_SCRATCH_DB === "1";
const CONTAINER = "menara-postgres";
const DB_NAME = "health_monitor_scratch";

const notices = vi.hoisted(() => ({ sent: [] as Record<string, unknown>[] }));
vi.mock("@/lib/notifications", () => ({
  notifyEnvironmentHealth: async (notice: Record<string, unknown>) => {
    notices.sent.push(notice);
  },
}));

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

const T0 = "2026-12-18T10:00:00.000Z";
const down: EnvironmentHealth["latest"] = {
  checkedAt: T0,
  checks: [{ kind: "url", ok: false, code: "refused" }],
};
const up: EnvironmentHealth["latest"] = {
  checkedAt: T0,
  checks: [{ kind: "url", ok: true }],
};

describe.skipIf(!enabled)("health monitoring on Postgres", () => {
  let client: ReturnType<typeof postgres>;
  let previousUrl: string | undefined;
  let projectId = "";
  let ownerA = "";
  let ownerB = "";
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
    const [a] = await client`
      insert into users (id, name, email) values (uuidv7(), 'Owner A', 'a@example.com') returning id`;
    const [b] = await client`
      insert into users (id, name, email) values (uuidv7(), 'Owner B', 'b@example.com') returning id`;
    ownerA = a?.id as string;
    ownerB = b?.id as string;
    const [project] = await client`
      insert into projects (name, key) values ('ACME', 'ACME') returning id`;
    projectId = project?.id as string;
  }, 120_000);

  afterAll(async () => {
    await client?.end();
    process.env.DATABASE_URL = previousUrl;
    psql("postgres", ["-c", `DROP DATABASE IF EXISTS ${DB_NAME} WITH (FORCE)`]);
  });

  async function addEnv(owner: string | null): Promise<string> {
    counter++;
    const [env] = await client`
      insert into environments (project_id, name, slug, owner_id, url)
      values (${projectId}::uuid, ${`ACME ${counter}`}, ${`acme-${counter}`},
              ${owner}, 'https://acme.example.com') returning id`;
    return env?.id as string;
  }

  async function sweepOnce(id: string, result: EnvironmentHealth["latest"]) {
    const { updateEnvironmentHealth } = await import("@/lib/health/repository");
    const { nextHealth } = await import("@/lib/health/status");
    return updateEnvironmentHealth(id, (stored) =>
      nextHealth(stored, result, new Date(T0))
    );
  }

  it("sends the recovery notice to the owner at that time", async () => {
    const id = await addEnv(ownerA);
    notices.sent.length = 0;
    await sweepOnce(id, down);
    await sweepOnce(id, down);
    expect(notices.sent).toHaveLength(1);
    expect(notices.sent[0]).toMatchObject({
      kind: "down",
      ownerId: ownerA,
      projectKey: "ACME",
      envSlug: expect.stringMatching(/^acme-/),
      failing: down.checks,
    });

    await client`update environments set owner_id = ${ownerB}::uuid where id = ${id}::uuid`;
    await sweepOnce(id, up);
    await sweepOnce(id, up);
    expect(notices.sent).toHaveLength(2);
    expect(notices.sent[1]).toMatchObject({
      kind: "recovered",
      ownerId: ownerB,
    });
  });

  it("sends nothing without an owner but still advances notifiedStatus", async () => {
    const id = await addEnv(null);
    notices.sent.length = 0;
    await sweepOnce(id, down);
    const health = await sweepOnce(id, down);
    expect(notices.sent).toHaveLength(0);
    expect(health).toMatchObject({ status: "down", notifiedStatus: "down" });
    const [row] =
      await client`select health from environments where id = ${id}::uuid`;
    expect(row?.health).toMatchObject({ notifiedStatus: "down" });
  });

  it("returns null for an environment deleted before the update", async () => {
    const id = await addEnv(ownerA);
    await client`delete from environments where id = ${id}::uuid`;
    await expect(sweepOnce(id, down)).resolves.toBeNull();
  });

  it("leaves the stored health alone when a run started mid-probe", async () => {
    const id = await addEnv(ownerA);
    const { updateEnvironmentHealth } = await import("@/lib/health/repository");
    const { nextHealth } = await import("@/lib/health/status");
    await client`
      insert into runs (environment_id, description, status, run_at)
      values (${id}::uuid, 'deploy', 'started', now())`;
    const fn = vi.fn((stored) => nextHealth(stored, down, new Date(T0)));
    const out = await updateEnvironmentHealth(id, fn, {
      skipWhileRunning: true,
    });
    expect(out).toBeNull();
    expect(fn).not.toHaveBeenCalled();
    const [row] =
      await client`select health from environments where id = ${id}::uuid`;
    expect(row?.health).toBeNull();
  });

  it("clears the stored health of an environment no longer monitored", async () => {
    const id = await addEnv(ownerA);
    await sweepOnce(id, down);
    const { clearEnvironmentHealth } = await import("@/lib/health/repository");
    await expect(clearEnvironmentHealth(id)).resolves.toBe(true);
    const [row] =
      await client`select health from environments where id = ${id}::uuid`;
    expect(row?.health).toBeNull();
    // Already null: nothing to write.
    await expect(clearEnvironmentHealth(id)).resolves.toBe(false);
  });

  it("skips only for a run started within the last 2 hours: a stuck run does not stop monitoring", async () => {
    const { updateEnvironmentHealth, listSweepEnvironments } = await import(
      "@/lib/health/repository"
    );
    const { nextHealth } = await import("@/lib/health/status");
    const { HEALTH_RUN_SKIP_MAX_AGE_MS } = await import(
      "@/lib/health/repository"
    );
    expect(HEALTH_RUN_SKIP_MAX_AGE_MS).toBe(2 * 60 * 60_000);
    const fresh = await addEnv(ownerA);
    const stuck = await addEnv(ownerA);
    // Just inside and just outside the bound (run_at is naive UTC).
    await client`
      insert into runs (environment_id, description, status, run_at)
      values (${fresh}::uuid, 'deploy', 'started',
              (now() at time zone 'UTC') - interval '1 hour 59 minutes')`;
    await client`
      insert into runs (environment_id, description, status, run_at)
      values (${stuck}::uuid, 'deploy', 'started',
              (now() at time zone 'UTC') - interval '2 hours 1 minute')`;
    const listed = await listSweepEnvironments();
    expect(listed.find((e) => e.id === fresh)?.hasStartedRun).toBe(true);
    expect(listed.find((e) => e.id === stuck)?.hasStartedRun).toBe(false);

    const fn = (stored: EnvironmentHealth | null) =>
      nextHealth(stored, down, new Date(T0));
    await expect(
      updateEnvironmentHealth(fresh, fn, { skipWhileRunning: true })
    ).resolves.toBeNull();
    await expect(
      updateEnvironmentHealth(stuck, fn, { skipWhileRunning: true })
    ).resolves.toMatchObject({ pending: { status: "down", count: 1 } });
  });

  it("lists services and runs in progress for the sweep", async () => {
    const id = await addEnv(ownerA);
    const [server] = await client`
      insert into servers (name, host, username, auth)
      values ('ACME srv', '192.0.2.10', 'ops', 'key') returning id`;
    await client`
      insert into environment_services
        (environment_id, role, server_id, service_type, service_name)
      values (${id}::uuid, 'backend', ${server?.id}::uuid, 'docker', 'acme-backend')`;
    await client`
      insert into runs (environment_id, description, status, run_at)
      values (${id}::uuid, 'deploy', 'started', now())`;
    const { listSweepEnvironments } = await import("@/lib/health/repository");
    const env = (await listSweepEnvironments()).find((e) => e.id === id);
    expect(env).toMatchObject({
      url: "https://acme.example.com",
      hasStartedRun: true,
      services: [
        {
          role: "backend",
          serviceType: "docker",
          serviceName: "acme-backend",
        },
      ],
    });
  });
});

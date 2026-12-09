import { execFileSync, spawnSync } from "node:child_process";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { type ScratchSshd, startScratchSshd } from "./support/scratch-sshd";

// The exec bridge end to end against a THROWAWAY Postgres container the suite
// starts and removes by name (never menara-postgres: a bridge that goes wrong
// can make postgres restart every session). The in-process sshd
// (tests/support/scratch-sshd.ts) runs the inspect and bridge commands on
// local rootless Podman; the container's own address does not answer from
// this host, so resolveTarget falls back to the bridge for real.
//
// postgres is the container's PID 1 and reaps whatever the bridge leaves
// behind; it treats a reaped child that died by a signal as a crash. The
// cases below check the bridge never lets that happen and never outlives
// either side.
//
//   DB_CLIENT_SCRATCH_DB=1 bun --bun vitest run tests/db-client-bridge-scratch.test.ts
const enabled = process.env.DB_CLIENT_SCRATCH_DB === "1";
const CONTAINER = "dbc-bridge-pg";
const IMAGE = "docker.io/library/postgres:18";
const PG_PASSWORD = "bridge-scratch-pw";
const SSH_PASSWORD = "bridge-scratch-ssh";
const CRASH = "terminating any other active server processes";

const sshd = vi.hoisted(() => ({ port: 0 }));

vi.mock("@/lib/ssh-connect", () => ({
  connectConfig: async () => ({
    host: "127.0.0.1",
    port: sshd.port,
    username: "ops",
    password: "bridge-scratch-ssh",
    hostVerifier: () => true,
  }),
  connectError: (_config: unknown, error: unknown) => error,
  connectSucceeded: () => {},
  HostKeyMismatchError: class extends Error {},
}));
vi.mock("@/lib/environments", () => ({
  loadServerCredentials: async (serverId: string) => ({
    serverId,
    host: "127.0.0.1",
    username: "ops",
    password: "bridge-scratch-ssh",
    auth: "password",
  }),
}));

function podman(args: string[]): string {
  return execFileSync("podman", args, {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

function removeContainer() {
  spawnSync("podman", ["rm", "-f", "-t", "0", CONTAINER], { stdio: "ignore" });
}

function logs(): string {
  const result = spawnSync("podman", ["logs", CONTAINER], {
    encoding: "utf8",
  });
  return `${result.stdout}${result.stderr}`;
}

function containerProcesses(): string[] {
  return podman(["exec", CONTAINER, "ps", "-eo", "comm="])
    .split("\n")
    .map((line) => line.trim())
    .filter((name) => name !== "postgres" && name !== "ps" && name !== "");
}

async function eventually(check: () => boolean, ms = 10_000) {
  const until = Date.now() + ms;
  while (!check()) {
    if (Date.now() > until) throw new Error("condition not reached in time");
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

const allowed = (command: string) =>
  command ===
    `podman inspect -f '{{json .NetworkSettings.Networks}}' '${CONTAINER}'` ||
  command.startsWith(`podman exec -i '${CONTAINER}' bash -c 'trap `);

describe.skipIf(!enabled)("DB client exec bridge (throwaway Postgres)", () => {
  let sshdHandle: ScratchSshd;
  let mod: {
    pool: typeof import("@/lib/db-client/ssh-pool");
    target: typeof import("@/lib/db-client/target");
    handle: typeof import("@/lib/db-client/handle");
  };
  const creds = { user: "postgres", password: PG_PASSWORD };

  beforeAll(async () => {
    removeContainer();
    podman([
      "run",
      "-d",
      "--rm",
      "--name",
      CONTAINER,
      "--memory",
      "512m",
      "-e",
      `POSTGRES_PASSWORD=${PG_PASSWORD}`,
      IMAGE,
    ]);
    // The entrypoint initializes, restarts once, then accepts connections.
    await eventually(
      () =>
        logs().includes("PostgreSQL init process complete") &&
        spawnSync("podman", [
          "exec",
          CONTAINER,
          "psql",
          "-U",
          "postgres",
          "-Atc",
          "select 1",
        ]).status === 0,
      60_000
    );
    sshdHandle = await startScratchSshd({ password: SSH_PASSWORD, allowed });
    sshd.port = sshdHandle.port;
    mod = {
      pool: await import("@/lib/db-client/ssh-pool"),
      target: await import("@/lib/db-client/target"),
      handle: await import("@/lib/db-client/handle"),
    };
  }, 90_000);

  afterAll(async () => {
    mod?.pool.resetSshPoolForTests();
    await sshdHandle?.close();
    removeContainer();
  }, 60_000);

  const bridgeExecs = () =>
    sshdHandle.execs.filter((exec) => exec.command.includes(" exec -i "));

  async function openBridge() {
    const lease = await mod.pool.acquireSsh("srv-bridge");
    const target = await mod.target.resolveTarget(
      {
        serviceType: "docker",
        serviceName: CONTAINER,
        dbType: "postgres",
        databaseHost: null,
        runtime: { docker: null, podman: "5" },
      },
      "postgres",
      lease.client,
      { probeTimeoutMs: 1500 }
    );
    const before = bridgeExecs().length;
    const handle = await mod.handle.openDbHandle(target, creds, lease.client);
    const own = bridgeExecs()[before];
    if (!own) throw new Error("no bridge channel was opened");
    return { lease, target, handle, own };
  }

  it("falls back to the bridge and runs, streams and cancels through it", async () => {
    const { lease, target, handle } = await openBridge();
    expect(target.via).toEqual({
      kind: "bridge",
      container: CONTAINER,
      runtime: "podman",
      port: 5432,
    });
    const who = await handle.run(
      "select current_database(), host(inet_client_addr())"
    );
    // Inside the container the bridge connects over its loopback.
    expect(who.rows).toEqual([["postgres", "127.0.0.1"]]);
    const summary = await handle.stream(
      "select g from generate_series(1, 10000) g",
      () => {},
      { pageSize: 1000, maxRows: 50_000 }
    );
    expect(summary.rowCount).toBe(10000);
    // The cancel request travels over a second bridge channel.
    const running = handle.run("select pg_sleep(5)").then(
      () => null,
      (error: unknown) => error
    );
    await new Promise((resolve) => setTimeout(resolve, 300));
    await handle.cancel();
    expect(await running).toMatchObject({ code: "57014" });
    await handle.close();
    lease.release();
  }, 30_000);

  it("a SIGTERM to the exec client never makes postgres restart its sessions", async () => {
    const { lease, handle, own } = await openBridge();
    const other = await openBridge();
    await handle.run("select 1");
    // podman exec proxies the signal into the container, where the bridge
    // ignores it: the session carries on.
    own.child.kill("SIGTERM");
    await new Promise((resolve) => setTimeout(resolve, 1000));
    expect(logs()).not.toContain(CRASH);
    expect((await handle.run("select 3")).rows).toEqual([[3]]);
    // An exec client that dies outright (SIGKILL, not proxied) closes the
    // bridge's stdin: the bridge ends, again without a signal death.
    own.child.kill("SIGKILL");
    await own.exited;
    // Only the other session's bash and two cats remain.
    await eventually(() => containerProcesses().length === 3);
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect(logs()).not.toContain(CRASH);
    // The other session lived through it; this one reports a coded failure.
    expect((await other.handle.run("select 2")).rows).toEqual([[2]]);
    await expect(handle.run("select 1")).rejects.toMatchObject({
      code: "dbClientConnectionLost",
    });
    await handle.close();
    await other.handle.close();
    lease.release();
    other.lease.release();
  }, 30_000);

  it("ends the bridge when the database closes first, and the handle says so", async () => {
    const { lease, handle, own } = await openBridge();
    const [[pid]] = (await handle.run("select pg_backend_pid()")).rows as [
      [number],
    ];
    podman([
      "exec",
      CONTAINER,
      "psql",
      "-U",
      "postgres",
      "-Atc",
      `select pg_terminate_backend(${Number(pid)})`,
    ]);
    // The bridge process exits on its own.
    const code = await Promise.race([
      own.exited,
      new Promise<"hung">((resolve) => setTimeout(() => resolve("hung"), 5000)),
    ]);
    expect(code).not.toBe("hung");
    const started = Date.now();
    await expect(handle.run("select 1")).rejects.toMatchObject({
      code: "dbClientConnectionLost",
    });
    expect(Date.now() - started).toBeLessThan(5000);
    expect(logs()).not.toContain(CRASH);
    await handle.close();
    lease.release();
  }, 30_000);

  it("leaves no process behind in the container after a normal close", async () => {
    const { lease, handle, own } = await openBridge();
    await handle.run("select 1");
    await handle.close();
    await own.exited;
    await eventually(() => containerProcesses().length === 0, 5000);
    expect(containerProcesses()).toEqual([]);
    expect(logs()).not.toContain(CRASH);
    lease.release();
  }, 30_000);
});

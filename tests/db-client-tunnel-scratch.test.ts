import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import type { AddressInfo } from "node:net";
import net from "node:net";
import { Server, utils } from "ssh2";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

// The connection layer end to end against a real Postgres: an in-process
// sshd (ssh2's Server) stands in for the environment's server. It forwards
// direct-tcpip channels with net.connect, like sshd's AllowTcpForwarding, and
// runs the two container commands the layer sends (inspect and the exec
// bridge) on this machine's Podman, so the bridge splices into the local
// menara-postgres container for real. The container's own address is not
// reachable from this host (rootless Podman), which is exactly the case the
// bridge exists for.
//
//   DB_CLIENT_SCRATCH_DB=1 bun --bun vitest run tests/db-client-tunnel-scratch.test.ts
//
// A scratch database is created and dropped by name; nothing else is touched.
const enabled = process.env.DB_CLIENT_SCRATCH_DB === "1";
const CONTAINER = "menara-postgres";
const DB_NAME = "db_client_tunnel_scratch";
const SSH_PASSWORD = "tunnel-scratch-pw";

const sshd = vi.hoisted(() => ({ port: 0 }));

vi.mock("@/lib/ssh-connect", () => ({
  connectConfig: async () => ({
    host: "127.0.0.1",
    port: sshd.port,
    username: "ops",
    password: "tunnel-scratch-pw",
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
    password: "tunnel-scratch-pw",
    auth: "password",
  }),
}));

function psql(db: string, sql: string): string {
  return execFileSync(
    "podman",
    ["exec", CONTAINER, "psql", "-U", "postgres", "-d", db, "-Atqc", sql],
    { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }
  ).trim();
}

// Only the commands the connection layer sends for this container run.
function allowed(command: string): boolean {
  return (
    command ===
      `podman inspect -f '{{json .NetworkSettings.Networks}}' '${CONTAINER}'` ||
    command.startsWith(
      `podman exec -i '${CONTAINER}' bash -c 'exec 3<>/dev/tcp/127.0.0.1/`
    )
  );
}

describe.skipIf(!enabled)(
  "DB client connection layer over SSH (local Postgres)",
  () => {
    let server: Server;
    const children = new Set<ChildProcess>();
    const sockets = new Set<net.Socket>();
    const forwards: string[] = [];
    let creds: { user: string; password: string };
    let mod: {
      pool: typeof import("@/lib/db-client/ssh-pool");
      target: typeof import("@/lib/db-client/target");
      handle: typeof import("@/lib/db-client/handle");
    };

    beforeAll(async () => {
      creds = {
        user: execFileSync(
          "podman",
          ["exec", CONTAINER, "printenv", "POSTGRES_USER"],
          {
            encoding: "utf8",
          }
        ).trim(),
        password: execFileSync(
          "podman",
          ["exec", CONTAINER, "printenv", "POSTGRES_PASSWORD"],
          { encoding: "utf8" }
        ).trim(),
      };
      psql("postgres", `drop database if exists ${DB_NAME}`);
      psql("postgres", `create database ${DB_NAME}`);

      const hostKey = utils.generateKeyPairSync("ed25519").private;
      server = new Server({ hostKeys: [hostKey] }, (client) => {
        client.on("error", () => {});
        client.on("authentication", (ctx) => {
          if (ctx.method === "password" && ctx.password === SSH_PASSWORD)
            ctx.accept();
          else ctx.reject(["password"]);
        });
        client.on("tcpip", (accept, reject, info) => {
          forwards.push(`${info.destIP}:${info.destPort}`);
          const socket = net.connect(info.destPort, info.destIP);
          sockets.add(socket);
          socket.once("error", () => {
            sockets.delete(socket);
            reject?.();
          });
          socket.once("connect", () => {
            const channel = accept?.();
            if (!channel) {
              socket.destroy();
              return;
            }
            socket.pipe(channel).pipe(socket);
            channel.on("close", () => socket.destroy());
            socket.on("close", () => {
              sockets.delete(socket);
              channel.close();
            });
          });
        });
        client.on("session", (acceptSession) => {
          const session = acceptSession();
          session.on("exec", (acceptExec, rejectExec, info) => {
            if (!allowed(info.command)) {
              rejectExec?.();
              return;
            }
            const channel = acceptExec();
            const child = spawn("sh", ["-c", info.command], {
              stdio: ["pipe", "pipe", "pipe"],
            });
            children.add(child);
            channel.pipe(child.stdin);
            child.stdout.pipe(channel, { end: false });
            child.stderr.pipe(channel.stderr, { end: false });
            child.stdin.on("error", () => {});
            child.on("close", (code) => {
              children.delete(child);
              channel.exit(code ?? 1);
              channel.end();
            });
            // Like OpenSSH for a session without a pty: closing the channel
            // closes the command's pipes and sends no signal. (A signal would
            // reach the bridge's processes inside the container, whose
            // orphans the container's PID 1 — postgres — reaps; one that died
            // by a signal makes postgres restart every session.)
            channel.on("close", () => {
              child.stdin.end();
              child.stdout.unpipe(channel);
              child.stderr.unpipe(channel.stderr);
            });
          });
        });
      });
      await new Promise<void>((resolve) =>
        server.listen(0, "127.0.0.1", () => resolve())
      );
      sshd.port = (server.address() as AddressInfo).port;

      mod = {
        pool: await import("@/lib/db-client/ssh-pool"),
        target: await import("@/lib/db-client/target"),
        handle: await import("@/lib/db-client/handle"),
      };
    }, 60_000);

    afterAll(async () => {
      mod?.pool.resetSshPoolForTests();
      for (const child of children) child.stdin?.end();
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) =>
        server ? server.close(() => resolve()) : resolve()
      );
      psql("postgres", `drop database if exists ${DB_NAME} with (force)`);
    }, 60_000);

    const systemdService = () => ({
      serviceType: "systemd" as const,
      serviceName: "postgresql",
      dbType: "postgres" as const,
      databaseHost: null,
      runtime: null,
    });

    async function openTunnel() {
      const lease = await mod.pool.acquireSsh("srv-1");
      const target = await mod.target.resolveTarget(
        systemdService(),
        DB_NAME,
        lease.client
      );
      const handle = await mod.handle.openDbHandle(target, creds, lease.client);
      return { lease, target, handle };
    }

    it("runs a statement with parameters and typed columns through the tunnel", async () => {
      const { lease, target, handle } = await openTunnel();
      expect(target.via).toEqual({
        kind: "tunnel",
        host: "127.0.0.1",
        port: 5432,
      });
      const result = await handle.run(
        "select $1::int + 1 as n, $2::text as s, now() as ts, '{\"a\":1}'::jsonb as j, null::uuid as u",
        [41, "it's"]
      );
      expect(result.rows).toHaveLength(1);
      expect(result.rows[0]?.slice(0, 2)).toEqual([42, "it's"]);
      expect(result.columns.map((c) => [c.name, c.type])).toEqual([
        ["n", "integer"],
        ["s", "text"],
        ["ts", "timestamp with time zone"],
        ["j", "jsonb"],
        ["u", "uuid"],
      ]);
      expect(result).toMatchObject({ rowsAffected: null, truncated: false });
      expect(forwards).toContain("127.0.0.1:5432");

      // A type outside the built-in table is named by the server.
      const lsn = await handle.run("select '0/0'::pg_lsn as l");
      expect(lsn.columns).toEqual([{ name: "l", type: "pg_lsn" }]);

      const created = await handle.run(
        "create table items (id int primary key, label text)"
      );
      expect(created.rowsAffected).toBeNull();
      const inserted = await handle.run(
        "insert into items select g, 'item ' || g from generate_series(1, 3) g"
      );
      expect(inserted).toMatchObject({
        rowsAffected: 3,
        columns: [],
        rows: [],
      });
      await handle.close();
      lease.release();
    });

    it("streams 10,000 rows through a cursor in pages and caps a run at maxRows", async () => {
      const { lease, handle } = await openTunnel();
      const pages: number[] = [];
      let last: unknown;
      const summary = await handle.stream(
        "select g, md5(g::text) from generate_series(1, 10000) g",
        (rows, columns) => {
          pages.push(rows.length);
          last = rows.at(-1)?.[0];
          expect(columns.map((c) => c.name)).toEqual(["g", "md5"]);
        },
        { pageSize: 1000, maxRows: 50_000 }
      );
      expect(pages).toEqual(Array(10).fill(1000));
      expect(last).toBe(10000);
      expect(summary).toMatchObject({ rowCount: 10000, truncated: false });

      const capped = await handle.run(
        "select g from generate_series(1, 10000) g",
        [],
        {
          maxRows: 1000,
        }
      );
      expect(capped.rows).toHaveLength(1000);
      expect(capped.truncated).toBe(true);
      // The connection is free again after the cursor was closed early.
      const after = await handle.run("select 1 as ok");
      expect(after.rows).toEqual([[1]]);
      await handle.close();
      lease.release();
    });

    it("holds a transaction across statements and rolls it back", async () => {
      const a = await openTunnel();
      const b = await openTunnel();
      await a.handle.run("create table if not exists held (id int)");
      await a.handle.begin();
      expect(a.handle.inTransaction).toBe(true);
      await a.handle.run("insert into held values (1)");
      await new Promise((resolve) => setTimeout(resolve, 200));
      await a.handle.run("insert into held values (2)");
      const inside = await a.handle.run("select count(*)::int from held");
      const outside = await b.handle.run("select count(*)::int from held");
      expect(inside.rows).toEqual([[2]]);
      expect(outside.rows).toEqual([[0]]);
      await a.handle.rollback();
      expect(a.handle.inTransaction).toBe(false);
      const after = await b.handle.run("select count(*)::int from held");
      expect(after.rows).toEqual([[0]]);
      await a.handle.close();
      await b.handle.close();
      a.lease.release();
      b.lease.release();
    });

    it("cancels pg_sleep(5) with a cancel request and keeps the connection usable", async () => {
      const { lease, handle } = await openTunnel();
      const started = Date.now();
      // Settled at once: the rejection may land before cancel() resolves.
      const running = handle.run("select pg_sleep(5)").then(
        () => null,
        (error: unknown) => error
      );
      await new Promise((resolve) => setTimeout(resolve, 300));
      await handle.cancel();
      expect(await running).toMatchObject({ code: "57014" });
      expect(Date.now() - started).toBeLessThan(3000);
      const after = await handle.run("select 1 as ok");
      expect(after.rows).toEqual([[1]]);
      await handle.close();
      lease.release();
    });

    it("refuses a wrong password with dbClientAuthFailed", async () => {
      const lease = await mod.pool.acquireSsh("srv-1");
      const target = await mod.target.resolveTarget(
        systemdService(),
        DB_NAME,
        lease.client
      );
      await expect(
        mod.handle.openDbHandle(
          target,
          { user: creds.user, password: "wrong-password" },
          lease.client
        )
      ).rejects.toMatchObject({ code: "dbClientAuthFailed" });
      lease.release();
    });

    it("falls back to the exec bridge when the container address does not answer, and works through it", async () => {
      const lease = await mod.pool.acquireSsh("srv-1");
      const target = await mod.target.resolveTarget(
        {
          serviceType: "docker",
          serviceName: CONTAINER,
          dbType: "postgres",
          databaseHost: null,
          runtime: { docker: null, podman: "5" },
        },
        DB_NAME,
        lease.client,
        { probeTimeoutMs: 1500 }
      );
      expect(target.via).toEqual({
        kind: "bridge",
        container: CONTAINER,
        runtime: "podman",
        port: 5432,
      });
      const handle = await mod.handle.openDbHandle(target, creds, lease.client);
      const who = await handle.run(
        "select current_database(), host(inet_client_addr())"
      );
      // Inside the container the bridge connects over its loopback.
      expect(who.rows).toEqual([[DB_NAME, "127.0.0.1"]]);
      const summary = await handle.stream(
        "select g from generate_series(1, 10000) g",
        () => {},
        { pageSize: 1000, maxRows: 50_000 }
      );
      expect(summary.rowCount).toBe(10000);
      // The cancel request travels over a second bridge channel.
      // Settled at once: the rejection may land before cancel() resolves.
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
  }
);

import { execFileSync } from "node:child_process";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { type ScratchSshd, startScratchSshd } from "./support/scratch-sshd";

// The connection layer end to end against a real Postgres over the tunnel:
// an in-process sshd (tests/support/scratch-sshd.ts) stands in for the
// environment's server and forwards direct-tcpip channels to the local
// menara-postgres container's published 127.0.0.1:5432 (a systemd-style
// target). No exec bridge here: its cases run against a throwaway container
// in db-client-bridge-scratch.test.ts.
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

describe.skipIf(!enabled)(
  "DB client connection layer over SSH (local Postgres)",
  () => {
    let sshdHandle: ScratchSshd;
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

      sshdHandle = await startScratchSshd({
        password: SSH_PASSWORD,
        allowed: () => false,
      });
      sshd.port = sshdHandle.port;

      mod = {
        pool: await import("@/lib/db-client/ssh-pool"),
        target: await import("@/lib/db-client/target"),
        handle: await import("@/lib/db-client/handle"),
      };
    }, 60_000);

    afterAll(async () => {
      mod?.pool.resetSshPoolForTests();
      await sshdHandle?.close();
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
      expect(sshdHandle.forwards).toContain("127.0.0.1:5432");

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
  }
);

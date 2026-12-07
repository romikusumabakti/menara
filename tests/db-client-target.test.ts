import { EventEmitter } from "node:events";
import type { Client } from "ssh2";
import { describe, expect, it, vi } from "vitest";
import {
  bridgeCommand,
  type DbServiceRow,
  openTargetSocket,
  resolveTarget,
} from "@/lib/db-client/target";

// Target resolution against a scripted SSH client: `exec` answers the
// container inspect, `forwardOut` the reachability probe. No network.

type FakeChannel = EventEmitter & {
  stderr: EventEmitter;
  write: (chunk: unknown) => boolean;
  end: () => void;
  close: ReturnType<typeof vi.fn>;
  destroy: ReturnType<typeof vi.fn>;
};

function channel(): FakeChannel {
  const ch = new EventEmitter() as FakeChannel;
  ch.stderr = new EventEmitter();
  ch.write = () => true;
  ch.end = () => {};
  ch.close = vi.fn();
  ch.destroy = vi.fn();
  return ch;
}

type ForwardAnswer =
  | { ok: true }
  | { ok: false; reason: number }
  | { hang: true };

function fakeSsh(opts: {
  inspect?: string[];
  inspectCode?: number;
  inspectHang?: boolean;
  execRefused?: boolean;
  forward?: ForwardAnswer;
}) {
  const execs: string[] = [];
  const forwards: { host: string; port: number; channel: FakeChannel }[] = [];
  let inspectCall = 0;
  const channels: FakeChannel[] = [];
  const ssh = {
    exec(
      command: string,
      cb: (err: Error | undefined, ch: FakeChannel) => void
    ) {
      execs.push(command);
      const ch = channel();
      channels.push(ch);
      if (opts.execRefused) {
        cb(
          Object.assign(new Error("(SSH) Channel open failure: open failed"), {
            reason: 1,
          }),
          ch
        );
        return ssh;
      }
      cb(undefined, ch);
      if (command.includes(" inspect ") && !opts.inspectHang) {
        const out =
          opts.inspect?.[
            Math.min(inspectCall, (opts.inspect?.length ?? 1) - 1)
          ] ?? "";
        inspectCall += 1;
        queueMicrotask(() => {
          if (opts.inspectCode)
            ch.stderr.emit("data", Buffer.from("Error: no such object"));
          else ch.emit("data", Buffer.from(out));
          ch.emit("exit", opts.inspectCode ?? 0);
          ch.emit("close");
        });
      }
      return ssh;
    },
    forwardOut(
      _srcIp: string,
      _srcPort: number,
      host: string,
      port: number,
      cb: (err: Error | undefined, ch?: FakeChannel) => void
    ) {
      const answer = opts.forward ?? { ok: true };
      const ch = channel();
      forwards.push({ host, port, channel: ch });
      if ("hang" in answer) return ssh;
      queueMicrotask(() => {
        if (answer.ok) cb(undefined, ch);
        else
          cb(
            Object.assign(
              new Error("(SSH) Channel open failure: open failed"),
              {
                reason: answer.reason,
              }
            )
          );
      });
      return ssh;
    },
  };
  return { ssh: ssh as unknown as Client, execs, forwards, channels };
}

const NETWORKS = JSON.stringify({
  alpha_default: { IPAddress: "10.0.1.5" },
  app_net: { IPAddress: "10.0.2.7" },
});

function dockerService(overrides: Partial<DbServiceRow> = {}): DbServiceRow {
  return {
    serviceType: "docker",
    serviceName: "acme-db",
    dbType: "postgres",
    databaseHost: null,
    runtime: { docker: "27.1.0", podman: null },
    ...overrides,
  };
}

describe("resolveTarget", () => {
  it("picks the configured network of a multi-network container", async () => {
    const { ssh, execs, forwards } = fakeSsh({ inspect: [NETWORKS] });
    const target = await resolveTarget(
      dockerService({
        databaseHost: { containerName: "shared-pg", network: "app_net" },
      }),
      "acme_qa",
      ssh
    );
    expect(execs).toEqual([
      `docker inspect -f '{{json .NetworkSettings.Networks}}' 'shared-pg'`,
    ]);
    expect(target).toEqual({
      engine: "postgres",
      database: "acme_qa",
      via: { kind: "tunnel", host: "10.0.2.7", port: 5432 },
    });
    // The probe channel is opened to that address and closed again.
    expect(forwards.map((f) => [f.host, f.port])).toEqual([["10.0.2.7", 5432]]);
    expect(forwards[0]?.channel.close).toHaveBeenCalled();
  });

  it("takes the first network, never concatenated addresses, when none is configured", async () => {
    const { ssh } = fakeSsh({ inspect: [NETWORKS] });
    const target = await resolveTarget(dockerService(), "acme", ssh);
    expect(target.via).toEqual({
      kind: "tunnel",
      host: "10.0.1.5",
      port: 5432,
    });
  });

  it("re-resolves the container address on every call", async () => {
    const { ssh, execs } = fakeSsh({
      inspect: [
        JSON.stringify({ n: { IPAddress: "10.0.3.2" } }),
        JSON.stringify({ n: { IPAddress: "10.0.3.9" } }),
      ],
    });
    const first = await resolveTarget(dockerService(), "acme", ssh);
    const second = await resolveTarget(dockerService(), "acme", ssh);
    expect(first.via).toMatchObject({ host: "10.0.3.2" });
    expect(second.via).toMatchObject({ host: "10.0.3.9" });
    expect(execs).toHaveLength(2);
  });

  it("falls back to the exec bridge when the container address is unreachable", async () => {
    const { ssh } = fakeSsh({
      inspect: [NETWORKS],
      forward: { ok: false, reason: 2 },
    });
    const target = await resolveTarget(
      dockerService({ runtime: { docker: null, podman: "5.4.0" } }),
      "acme",
      ssh
    );
    expect(target.via).toEqual({
      kind: "bridge",
      container: "acme-db",
      runtime: "podman",
      port: 5432,
    });
    expect(
      bridgeCommand(
        target.via as Extract<typeof target.via, { kind: "bridge" }>
      )
    ).toBe(
      "podman exec -i 'acme-db' bash -c 'trap '\\'''\\'' PIPE TERM HUP INT; exec 3<>/dev/tcp/127.0.0.1/5432; cat <&3 & r=$!; cat <&0 >&3 & w=$!; exec 3>&-; wait -n; kill -KILL $r $w 2>/dev/null; wait'"
    );
  });

  it("falls back to the bridge when the probe does not answer in time", async () => {
    const { ssh } = fakeSsh({ inspect: [NETWORKS], forward: { hang: true } });
    const target = await resolveTarget(dockerService(), "acme", ssh, {
      probeTimeoutMs: 20,
    });
    expect(target.via).toEqual({
      kind: "bridge",
      container: "acme-db",
      runtime: "docker",
      port: 5432,
    });
  });

  it("uses the bridge when the container has no address on any network", async () => {
    const { ssh, forwards } = fakeSsh({
      inspect: [JSON.stringify({ pasta: { IPAddress: "" } })],
    });
    const target = await resolveTarget(dockerService(), "acme", ssh);
    expect(target.via.kind).toBe("bridge");
    expect(forwards).toHaveLength(0);
  });

  it("refuses with dbClientForwardingDisabled when the SSH server forbids forwarding", async () => {
    const { ssh } = fakeSsh({
      inspect: [NETWORKS],
      forward: { ok: false, reason: 1 },
    });
    await expect(
      resolveTarget(dockerService(), "acme", ssh)
    ).rejects.toMatchObject({
      code: "dbClientForwardingDisabled",
    });
  });

  it("reports an inspect failure as dbClientUnreachable", async () => {
    const { ssh } = fakeSsh({ inspect: [""], inspectCode: 1 });
    await expect(
      resolveTarget(dockerService(), "acme", ssh)
    ).rejects.toMatchObject({
      code: "dbClientUnreachable",
    });
  });

  it("tunnels to 127.0.0.1 for systemd, with each engine's port", async () => {
    for (const [dbType, port] of [
      ["postgres", 5432],
      ["mysql", 3306],
      ["mssql", 1433],
    ] as const) {
      const { ssh, execs } = fakeSsh({});
      const target = await resolveTarget(
        dockerService({ serviceType: "systemd", dbType }),
        "acme",
        ssh
      );
      expect(target.via).toEqual({ kind: "tunnel", host: "127.0.0.1", port });
      expect(execs).toEqual([]);
    }
  });

  it("refuses kubernetes with dbClientUnsupportedRuntime", async () => {
    const { ssh } = fakeSsh({});
    await expect(
      resolveTarget(dockerService({ serviceType: "kubernetes" }), "acme", ssh)
    ).rejects.toMatchObject({
      code: "dbClientUnsupportedRuntime",
      params: { runtime: "kubernetes" },
    });
  });

  it("sets trustServerCertificate for SQL Server targets, true unless the service says otherwise", async () => {
    const { ssh } = fakeSsh({});
    const base = dockerService({ serviceType: "systemd", dbType: "mssql" });
    expect((await resolveTarget(base, "acme", ssh)).tls).toEqual({
      trustServerCertificate: true,
    });
    expect(
      (
        await resolveTarget(
          { ...base, trustServerCertificate: false },
          "acme",
          ssh
        )
      ).tls
    ).toEqual({ trustServerCertificate: false });
    const pg = await resolveTarget(
      dockerService({ serviceType: "systemd" }),
      "acme",
      ssh
    );
    expect(pg.tls).toBeUndefined();
  });

  it("uses the service's own port when it has one", async () => {
    const { ssh } = fakeSsh({});
    const target = await resolveTarget(
      dockerService({ serviceType: "systemd", dbPort: 15432 }),
      "acme",
      ssh
    );
    expect(target.via).toEqual({
      kind: "tunnel",
      host: "127.0.0.1",
      port: 15432,
    });
  });
});

describe("session channels", () => {
  it("closes an inspect channel that does not answer in time", async () => {
    vi.useFakeTimers();
    try {
      const { ssh, channels } = fakeSsh({ inspectHang: true });
      const pending = resolveTarget(dockerService(), "acme", ssh).catch(
        (error: unknown) => error
      );
      await vi.advanceTimersByTimeAsync(15_001);
      expect(await pending).toMatchObject({ code: "dbClientUnreachable" });
      expect(channels[0]?.close).toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("maps a refused inspect channel to dbClientTooManySessions", async () => {
    const { ssh } = fakeSsh({ execRefused: true });
    await expect(
      resolveTarget(dockerService(), "acme", ssh)
    ).rejects.toMatchObject({ code: "dbClientTooManySessions" });
  });

  it("maps a refused bridge channel to dbClientTooManySessions", async () => {
    const { ssh } = fakeSsh({ execRefused: true });
    await expect(
      openTargetSocket(ssh, {
        kind: "bridge",
        container: "acme-db",
        runtime: "docker",
        port: 5432,
      })
    ).rejects.toMatchObject({ code: "dbClientTooManySessions" });
  });
});

describe("openTargetSocket", () => {
  it("opens a direct-tcpip channel and gives it the socket methods drivers call", async () => {
    const { ssh, forwards } = fakeSsh({});
    const socket = await openTargetSocket(ssh, {
      kind: "tunnel",
      host: "10.0.2.7",
      port: 5432,
    });
    expect(forwards.map((f) => [f.host, f.port])).toEqual([["10.0.2.7", 5432]]);
    expect(socket.setNoDelay()).toBe(socket);
    expect(socket.setKeepAlive()).toBe(socket);
    expect(socket.setTimeout(1)).toBe(socket);
    expect(socket.ref()).toBe(socket);
    expect(socket.unref()).toBe(socket);
  });

  it("maps a refused channel to a coded error", async () => {
    const { ssh } = fakeSsh({ forward: { ok: false, reason: 2 } });
    await expect(
      openTargetSocket(ssh, { kind: "tunnel", host: "10.0.2.7", port: 5432 })
    ).rejects.toMatchObject({
      code: "dbClientUnreachable",
      params: { host: "10.0.2.7", port: 5432 },
    });
  });

  it("runs the bridge command on an exec channel", async () => {
    const { ssh, execs } = fakeSsh({});
    await openTargetSocket(ssh, {
      kind: "bridge",
      container: "it's-db",
      runtime: "docker",
      port: 3306,
    });
    expect(execs).toEqual([
      "docker exec -i 'it'\\''s-db' bash -c 'trap '\\'''\\'' PIPE TERM HUP INT; exec 3<>/dev/tcp/127.0.0.1/3306; cat <&3 & r=$!; cat <&0 >&3 & w=$!; exec 3>&-; wait -n; kill -KILL $r $w 2>/dev/null; wait'",
    ]);
  });
});

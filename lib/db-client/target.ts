import type { Duplex } from "node:stream";
import type { Client, ClientChannel } from "ssh2";
import {
  dbClientUnreachable,
  dbClientUnsupportedRuntime,
  forwardError,
  isCodedDbClientError,
  sessionError,
} from "@/lib/db-client/errors";
import type { DatabaseType, ServiceType } from "@/lib/services";
import { shq } from "@/lib/sh";

// Where the DB client's driver socket goes for a database service, worked
// out per connection (a container's address can change between two opens):
//   - docker: the container's address on the network the SSH host reaches
//     (the shared database host's configured network, else the container's
//     first network), probed with a direct-tcpip channel. When the address
//     does not answer (rootless Podman: container addresses live in the
//     user's network namespace), the socket is an exec bridge instead: an
//     SSH exec channel running `<runtime> exec -i <container> bash -c …`
//     that splices stdin/stdout to 127.0.0.1:<port> inside the container;
//   - systemd: 127.0.0.1 on the server;
//   - kubernetes: not supported (coded refusal).
// The tunnel never targets a container's 127.0.0.1 through the host: that
// address is the server's own loopback, not the container's.

export type DbEngine = DatabaseType;

export type TunnelVia = { kind: "tunnel"; host: string; port: number };
export type BridgeVia = {
  kind: "bridge";
  container: string;
  runtime: "docker" | "podman";
  port: number;
};

export type DbTarget = {
  engine: DbEngine;
  database: string;
  via: TunnelVia | BridgeVia;
  // SQL Server only: whether a self-signed certificate is accepted.
  tls?: { trustServerCertificate: boolean };
};

/** The decrypted-free fields of a db service the target is worked out from. */
export type DbServiceRow = {
  serviceType: ServiceType;
  // The container (docker) the database runs in.
  serviceName: string;
  dbType: DatabaseType;
  // A shared binding's database host: its container and the network Menara
  // reaches it on (database_hosts.network), which win over serviceName.
  databaseHost: { containerName: string; network: string | null } | null;
  // The server's preflight runtime facts (servers.preflight.runtime); null
  // when the server was never scanned.
  runtime: { docker: string | null; podman: string | null } | null;
  // The port the engine listens on inside its container or on the host;
  // null/undefined means the engine's default.
  dbPort?: number | null;
  // SQL Server: accept a self-signed certificate (default true).
  trustServerCertificate?: boolean;
};

export const DEFAULT_PORTS: Record<DbEngine, number> = {
  postgres: 5432,
  mssql: 1433,
  mysql: 3306,
};

const PROBE_TIMEOUT_MS = 5_000;
const INSPECT_TIMEOUT_MS = 15_000;

/**
 * The container runtime CLI on the server. Existing commands call `docker`
 * (Podman hosts ship a `docker` shim); only a server whose preflight found
 * Podman and no Docker gets `podman`.
 */
export function containerRuntime(
  runtime: DbServiceRow["runtime"]
): "docker" | "podman" {
  return runtime?.podman && !runtime.docker ? "podman" : "docker";
}

/**
 * The exec bridge: the container's 127.0.0.1:<port> on stdin/stdout (bash
 * 4.3 or later for `wait -n`).
 *
 * The engine is often the container's PID 1 and reaps whatever the exec
 * leaves orphaned; Postgres restarts every session when such a child died
 * by a signal. So the shell and both copies ignore the usual signals, the
 * shell stays the parent of both until they are gone, and whichever side
 * ends first (the client's stdin, or the database closing the socket) ends
 * the other: `wait -n`, then SIGKILL to both (reaped by this shell, never
 * by the engine). The shell's own copy of fd 3 is closed so the socket
 * closes as soon as both copies are gone. Its "Killed" notice goes to the
 * ignored stderr. The writer's `<&0` is required: without job control bash
 * gives a background command /dev/null as stdin unless it redirects it.
 */
export function bridgeCommand(via: BridgeVia): string {
  const splice =
    `trap '' PIPE TERM HUP INT; exec 3<>/dev/tcp/127.0.0.1/${via.port}; ` +
    "cat <&3 & r=$!; cat <&0 >&3 & w=$!; exec 3>&-; wait -n; " +
    "kill -KILL $r $w 2>/dev/null; wait";
  return `${via.runtime} exec -i ${shq(via.container)} bash -c ${shq(splice)}`;
}

export async function resolveTarget(
  service: DbServiceRow,
  database: string,
  ssh: Client,
  opts: { probeTimeoutMs?: number } = {}
): Promise<DbTarget> {
  const engine = service.dbType;
  const port = service.dbPort ?? DEFAULT_PORTS[engine];
  const base = {
    engine,
    database,
    ...(engine === "mssql"
      ? {
          tls: {
            trustServerCertificate: service.trustServerCertificate ?? true,
          },
        }
      : {}),
  };

  if (service.serviceType === "kubernetes") {
    throw dbClientUnsupportedRuntime("kubernetes");
  }
  if (service.serviceType === "systemd") {
    return { ...base, via: { kind: "tunnel", host: "127.0.0.1", port } };
  }

  const container = service.databaseHost?.containerName ?? service.serviceName;
  const runtime = containerRuntime(service.runtime);
  const bridge: BridgeVia = { kind: "bridge", container, runtime, port };
  const host = await containerAddress(
    ssh,
    runtime,
    container,
    service.databaseHost?.network ?? null,
    port
  );
  if (host === null) return { ...base, via: bridge };

  const reachable = await probe(
    ssh,
    host,
    port,
    opts.probeTimeoutMs ?? PROBE_TIMEOUT_MS
  );
  return { ...base, via: reachable ? { kind: "tunnel", host, port } : bridge };
}

type Inspected = Record<string, { IPAddress?: string } | null>;

/**
 * The container's address on `network` (or its first network); null when it
 * has none there (host networking, rootless pasta).
 */
async function containerAddress(
  ssh: Client,
  runtime: "docker" | "podman",
  container: string,
  network: string | null,
  port: number
): Promise<string | null> {
  const command = `${runtime} inspect -f ${shq("{{json .NetworkSettings.Networks}}")} ${shq(container)}`;
  let networks: Inspected;
  try {
    const { code, stdout } = await execOnce(ssh, command, INSPECT_TIMEOUT_MS);
    if (code !== 0) throw new Error(`exit ${code}`);
    networks = JSON.parse(stdout) as Inspected;
  } catch (error) {
    if (isCodedDbClientError(error)) throw error;
    throw dbClientUnreachable(container, port);
  }
  const entries = Object.entries(networks ?? {});
  const chosen = network
    ? entries.find(([name]) => name === network)
    : entries[0];
  const address = chosen?.[1]?.IPAddress?.trim();
  return address ? address : null;
}

function execOnce(
  ssh: Client,
  command: string,
  timeoutMs: number
): Promise<{ code: number | null; stdout: string }> {
  return new Promise((resolve, reject) => {
    let opened: ClientChannel | null = null;
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      // A command that never ends must not keep its session channel open.
      opened?.close();
      reject(new Error("command timed out"));
    }, timeoutMs);
    ssh.exec(command, (err, channel) => {
      if (err) {
        clearTimeout(timer);
        reject(sessionError(err));
        return;
      }
      if (timedOut) {
        channel.close();
        return;
      }
      opened = channel;
      const out: Buffer[] = [];
      let code: number | null = null;
      channel.on("data", (chunk: Buffer) => out.push(chunk));
      channel.stderr.on("data", () => {});
      channel.on("exit", (exitCode: number | null) => {
        code = exitCode;
      });
      channel.on("close", () => {
        clearTimeout(timer);
        resolve({ code, stdout: Buffer.concat(out).toString("utf8").trim() });
      });
    });
  });
}

function forward(
  ssh: Client,
  host: string,
  port: number
): Promise<ClientChannel> {
  return new Promise((resolve, reject) => {
    ssh.forwardOut("127.0.0.1", 0, host, port, (err, channel) =>
      err ? reject(err) : resolve(channel)
    );
  });
}

/**
 * Whether host:port answers a direct-tcpip channel within `timeoutMs`. A
 * refusal to forward at all is thrown (dbClientForwardingDisabled): the
 * bridge would not help an operator who has to enable forwarding.
 */
async function probe(
  ssh: Client,
  host: string,
  port: number,
  timeoutMs: number
): Promise<boolean> {
  const opened = forward(ssh, host, port);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timedOut = new Promise<"timeout">((resolve) => {
    timer = setTimeout(() => resolve("timeout"), timeoutMs);
  });
  try {
    const result = await Promise.race([opened, timedOut]);
    if (result === "timeout") {
      // A late answer still opens a channel: close it then.
      opened.then(
        (channel) => channel.close(),
        () => {}
      );
      return false;
    }
    result.close();
    return true;
  } catch (error) {
    const coded = forwardError(error, host, port);
    if (coded.code === "dbClientForwardingDisabled") throw coded;
    return false;
  } finally {
    clearTimeout(timer);
  }
}

/** A channel with the net.Socket methods drivers call unconditionally. */
export type DbSocket = Duplex & {
  setNoDelay(noDelay?: boolean): DbSocket;
  setKeepAlive(enable?: boolean, delay?: number): DbSocket;
  setTimeout(ms: number, cb?: () => void): DbSocket;
  ref(): DbSocket;
  unref(): DbSocket;
};

/**
 * Gives an ssh2 channel the socket methods drivers poke at (tedious calls
 * setNoDelay unconditionally; postgres.js ref/unref).
 */
export function asSocket(channel: ClientChannel): DbSocket {
  const socket = channel as unknown as DbSocket & Record<string, unknown>;
  const self = () => socket;
  socket.setNoDelay ??= self;
  socket.setKeepAlive ??= self;
  socket.setTimeout ??= self;
  socket.ref ??= self;
  socket.unref ??= self;
  return socket;
}

/** A fresh driver socket to the target: a tunnel channel or an exec bridge. */
export async function openTargetSocket(
  ssh: Client,
  via: DbTarget["via"]
): Promise<DbSocket> {
  if (via.kind === "tunnel") {
    try {
      return asSocket(await forward(ssh, via.host, via.port));
    } catch (error) {
      throw forwardError(error, via.host, via.port);
    }
  }
  const channel = await new Promise<ClientChannel>((resolve, reject) => {
    ssh.exec(bridgeCommand(via), (err, ch) =>
      err
        ? reject(
            sessionError(err, dbClientUnreachable(via.container, via.port))
          )
        : resolve(ch)
    );
  });
  // The bridge's own diagnostics (no bash, nothing listening) end up here;
  // the driver sees the channel close.
  channel.stderr.on("data", () => {});
  return asSocket(channel);
}

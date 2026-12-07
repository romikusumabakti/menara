import type { Client, ClientChannel } from "ssh2";
import { loadServerCredentials } from "@/lib/environments";
import { openSsh, type SshSession } from "@/lib/ssh-session";

// Shared ssh2 connections per server for the DB client: every driver socket
// (tunnel channel, exec bridge, cancel request) is a channel on one of them.
// Connected through openSsh, so they get connectConfig's host key verifier
// like every other SSH client.
//
// OpenSSH allows MaxSessions (default 10) session channels per connection;
// exec channels (bridges, PG cancel requests over a bridge, inspects) are
// sessions, direct-tcpip channels are not. A connection is handed out while
// it has fewer than SESSIONS_PER_CONNECTION open session channels, else an
// additional connection to the same server is opened. The count is taken on
// the client's exec, so it covers whatever the holders open.
//
// Each connection is reference-counted and closes SSH_IDLE_CLOSE_MS after
// its last holder released it; one that died is replaced on the next acquire
// (holders of the dead one see their driver connection fail).

export const SSH_IDLE_CLOSE_MS = 60_000;
export const SESSIONS_PER_CONNECTION = 8;

const TUNING = {
  readyTimeout: 10_000,
  keepaliveInterval: 15_000,
  keepaliveCountMax: 3,
};

type Pooled = {
  refs: number;
  sessions: number;
  session: SshSession | null;
  connecting: Promise<SshSession> | null;
  closeTimer: ReturnType<typeof setTimeout> | null;
};

const pool = new Map<string, Pooled[]>();

export type SshLease = { client: Client; release(): void };

export async function acquireSsh(serverId: string): Promise<SshLease> {
  const list = pool.get(serverId) ?? [];
  pool.set(serverId, list);
  const usable = (entry: Pooled) =>
    entry.sessions < SESSIONS_PER_CONNECTION &&
    (entry.connecting !== null || entry.session?.isConnected() === true);
  // A connection that died is reconnected in place (its holders keep the
  // dead client and fail on it); only when every connection is full does a
  // new one join the list.
  const dead = (entry: Pooled) =>
    entry.connecting === null && entry.session?.isConnected() !== true;
  let entry = list.find(usable) ?? list.find(dead);
  if (!entry) {
    entry = {
      refs: 0,
      sessions: 0,
      session: null,
      connecting: null,
      closeTimer: null,
    };
    list.push(entry);
  }
  const held = entry;
  if (held.closeTimer) {
    clearTimeout(held.closeTimer);
    held.closeTimer = null;
  }
  held.refs += 1;

  let session: SshSession;
  try {
    session = await connected(serverId, held);
  } catch (error) {
    releaseRef(serverId, held);
    throw error;
  }

  let released = false;
  return {
    client: session.client,
    release() {
      if (released) return;
      released = true;
      releaseRef(serverId, held);
    },
  };
}

function connected(serverId: string, entry: Pooled): Promise<SshSession> {
  if (entry.session?.isConnected()) return Promise.resolve(entry.session);
  if (entry.session) {
    entry.session.dispose();
    entry.session = null;
    entry.sessions = 0;
  }
  if (!entry.connecting) {
    entry.connecting = (async () => {
      const target = await loadServerCredentials(serverId);
      if (!target) throw new Error(`server ${serverId} not found`);
      return openSsh(target, TUNING);
    })().then(
      (session) => {
        entry.connecting = null;
        entry.session = session;
        countSessions(session.client, entry);
        return session;
      },
      (error: unknown) => {
        entry.connecting = null;
        throw error;
      }
    );
  }
  return entry.connecting;
}

type ExecCallback = (err: Error | undefined, channel: ClientChannel) => void;

/** Counts the client's open session (exec) channels into `entry.sessions`. */
function countSessions(client: Client, entry: Pooled): void {
  const exec = client.exec.bind(client) as (...args: unknown[]) => Client;
  (client as unknown as { exec: (...args: unknown[]) => Client }).exec = (
    ...args: unknown[]
  ) => {
    const callback = args.at(-1) as ExecCallback;
    entry.sessions += 1;
    let counted = true;
    const uncount = () => {
      if (!counted) return;
      counted = false;
      entry.sessions = Math.max(0, entry.sessions - 1);
    };
    return exec(
      ...args.slice(0, -1),
      (err: Error | undefined, channel: ClientChannel) => {
        if (err) uncount();
        else channel.once("close", uncount);
        callback(err, channel);
      }
    );
  };
}

function releaseRef(serverId: string, entry: Pooled): void {
  entry.refs = Math.max(0, entry.refs - 1);
  if (entry.refs > 0 || entry.closeTimer) return;
  entry.closeTimer = setTimeout(() => {
    entry.closeTimer = null;
    if (entry.refs > 0) return;
    discard(serverId, entry);
  }, SSH_IDLE_CLOSE_MS);
  // An idle connection never keeps the process alive.
  entry.closeTimer.unref?.();
}

function discard(serverId: string, entry: Pooled): void {
  if (entry.closeTimer) clearTimeout(entry.closeTimer);
  entry.closeTimer = null;
  entry.session?.dispose();
  entry.session = null;
  const list = pool.get(serverId);
  if (!list || entry.connecting) return;
  const index = list.indexOf(entry);
  if (index >= 0) list.splice(index, 1);
  if (list.length === 0) pool.delete(serverId);
}

/** Drops every pooled connection (tests). */
export function resetSshPoolForTests(): void {
  for (const list of pool.values()) {
    for (const entry of list) {
      if (entry.closeTimer) clearTimeout(entry.closeTimer);
      entry.session?.dispose();
    }
  }
  pool.clear();
}

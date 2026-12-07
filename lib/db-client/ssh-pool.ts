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
// sessions, direct-tcpip channels are not. The cap is enforced per exec call,
// not per lease: a lease's client is one pooled connection, but each exec on
// it takes a slot synchronously when called and, when that connection already
// has SESSIONS_PER_CONNECTION session channels, is opened on another
// connection to the same server (an existing one with room, else a new one).
// So leases acquired together, or one holder opening several channels, never
// push a connection past the cap. A lease only prefers a connection with room
// as its own; in a burst (many bridged sessions opening at once) routing to
// another connection is common, which costs nothing but a second SSH login.
//
// Each connection is reference-counted (its leases plus its open session
// channels) and closes SSH_IDLE_CLOSE_MS after the last one went. One that
// died is dropped from the pool and a new connection, with its own counters,
// takes its place on the next acquire (holders of the dead one see their
// driver connection fail; their late channel closes only touch its counters).

export const SSH_IDLE_CLOSE_MS = 60_000;
export const SESSIONS_PER_CONNECTION = 8;

const TUNING = {
  readyTimeout: 10_000,
  keepaliveInterval: 15_000,
  keepaliveCountMax: 3,
};

type ExecArgs = unknown[];
type ExecCallback = (err: Error | undefined, channel: ClientChannel) => void;
type RawExec = (...args: ExecArgs) => unknown;

/** One SSH connection; a reconnect is a new Pooled, never this one reused. */
type Pooled = {
  refs: number;
  sessions: number;
  session: SshSession | null;
  connecting: Promise<SshSession> | null;
  // The client's own exec, before the pool's routing wrapper.
  rawExec: RawExec | null;
  closeTimer: ReturnType<typeof setTimeout> | null;
};

const pool = new Map<string, Pooled[]>();

export type SshLease = { client: Client; release(): void };

export async function acquireSsh(serverId: string): Promise<SshLease> {
  const held = pickEntry(serverId);
  hold(held);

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

/**
 * The server's live (or connecting) connections, after dropping the ones
 * that died or never connected.
 */
function liveEntries(serverId: string): Pooled[] {
  const list = pool.get(serverId) ?? [];
  pool.set(serverId, list);
  for (const entry of [...list]) {
    if (entry.connecting !== null || entry.session?.isConnected() === true) {
      continue;
    }
    entry.session?.dispose();
    list.splice(list.indexOf(entry), 1);
  }
  return list;
}

/** A connection with a free session slot, a new one when all are full. */
function pickEntry(serverId: string): Pooled {
  const list = liveEntries(serverId);
  const free = list.find((entry) => entry.sessions < SESSIONS_PER_CONNECTION);
  if (free) return free;
  const entry: Pooled = {
    refs: 0,
    sessions: 0,
    session: null,
    connecting: null,
    rawExec: null,
    closeTimer: null,
  };
  list.push(entry);
  return entry;
}

function hold(entry: Pooled): void {
  if (entry.closeTimer) {
    clearTimeout(entry.closeTimer);
    entry.closeTimer = null;
  }
  entry.refs += 1;
}

function connected(serverId: string, entry: Pooled): Promise<SshSession> {
  // A session that died meanwhile is handed out as is: its holder fails on it.
  if (entry.session) return Promise.resolve(entry.session);
  if (!entry.connecting) {
    entry.connecting = (async () => {
      const target = await loadServerCredentials(serverId);
      if (!target) throw new Error(`server ${serverId} not found`);
      return openSsh(target, TUNING);
    })().then(
      (session) => {
        entry.connecting = null;
        entry.session = session;
        routeSessions(serverId, session.client, entry);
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

/**
 * Replaces the client's exec: each call takes a session slot on this
 * connection, or on another one of the server when this one is full, and
 * gives it back when the channel closes (or failed to open).
 */
function routeSessions(serverId: string, client: Client, own: Pooled): void {
  const raw = client.exec.bind(client) as RawExec;
  own.rawExec = raw;
  (client as unknown as { exec: RawExec }).exec = (...args: ExecArgs) => {
    const callback = args.at(-1) as ExecCallback;
    const rest = args.slice(0, -1);
    const entry =
      own.sessions < SESSIONS_PER_CONNECTION ? own : pickEntry(serverId);
    entry.sessions += 1;
    hold(entry);
    let counted = true;
    const uncount = () => {
      if (!counted) return;
      counted = false;
      entry.sessions = Math.max(0, entry.sessions - 1);
      releaseRef(serverId, entry);
    };
    const opened = (err: Error | undefined, channel: ClientChannel) => {
      if (err) uncount();
      else channel.once("close", uncount);
      callback(err, channel);
    };
    if (entry === own) return raw(...rest, opened);
    connected(serverId, entry).then(
      () => (entry.rawExec as RawExec)(...rest, opened),
      (error: unknown) => {
        uncount();
        callback(error as Error, undefined as unknown as ClientChannel);
      }
    );
    return true;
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

import type { Client } from "ssh2";
import { loadServerCredentials } from "@/lib/environments";
import { openSsh, type SshSession } from "@/lib/ssh-session";

// One shared ssh2 connection per server for the DB client: every driver
// socket (tunnel channel, exec bridge, cancel request) is a channel on it.
// Connected through openSsh, so it gets connectConfig's host key verifier
// like every other SSH client. Reference-counted: the connection closes
// SSH_IDLE_CLOSE_MS after the last holder released it, and a connection that
// died is replaced on the next acquire (holders of the dead one see their
// driver connection fail and open a new one).

export const SSH_IDLE_CLOSE_MS = 60_000;

const TUNING = {
  readyTimeout: 10_000,
  keepaliveInterval: 15_000,
  keepaliveCountMax: 3,
};

type Entry = {
  refs: number;
  session: SshSession | null;
  connecting: Promise<SshSession> | null;
  closeTimer: ReturnType<typeof setTimeout> | null;
};

const pool = new Map<string, Entry>();

export type SshLease = { client: Client; release(): void };

export async function acquireSsh(serverId: string): Promise<SshLease> {
  let entry = pool.get(serverId);
  if (!entry) {
    entry = { refs: 0, session: null, connecting: null, closeTimer: null };
    pool.set(serverId, entry);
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

function connected(serverId: string, entry: Entry): Promise<SshSession> {
  if (entry.session?.isConnected()) return Promise.resolve(entry.session);
  if (entry.session) {
    entry.session.dispose();
    entry.session = null;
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

function releaseRef(serverId: string, entry: Entry): void {
  entry.refs = Math.max(0, entry.refs - 1);
  if (entry.refs > 0 || entry.closeTimer) return;
  entry.closeTimer = setTimeout(() => {
    entry.closeTimer = null;
    if (entry.refs > 0) return;
    entry.session?.dispose();
    entry.session = null;
    if (pool.get(serverId) === entry && !entry.connecting) {
      pool.delete(serverId);
    }
  }, SSH_IDLE_CLOSE_MS);
  // An idle connection never keeps the process alive.
  entry.closeTimer.unref?.();
}

/** Drops every pooled connection (tests). */
export function resetSshPoolForTests(): void {
  for (const entry of pool.values()) {
    if (entry.closeTimer) clearTimeout(entry.closeTimer);
    entry.session?.dispose();
  }
  pool.clear();
}

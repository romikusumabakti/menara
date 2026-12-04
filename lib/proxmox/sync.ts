// The Proxmox inventory sync: every minute (the `proxmox.sync` job) and on
// "Sync now", read each connection's guests, store them, and link servers
// that match a guest's config address. Permission checks belong to callers;
// the job runs without a session.

import { recordActivity } from "@/lib/activity";
import type { ProxmoxConnection } from "@/lib/db/schema";
import {
  type AddressCandidate,
  addressCandidates,
  nameGuess,
} from "@/lib/proxmox/addresses";
import {
  type ClusterGuest,
  getGuestConfig,
  listGuests,
  type ProxmoxCreds,
  ProxmoxError,
} from "@/lib/proxmox/client";
import { computeLinks } from "@/lib/proxmox/matching";
import {
  defaultResolve,
  isDnsName,
  normalizeHost,
  type Resolve,
  resolveNames,
  serverAddrs,
} from "@/lib/proxmox/resolve";
import {
  findSyncConnection,
  type GuestWrite,
  type KnownGuest,
  linkServerToGuest,
  listKnownGuests,
  listSyncConnections,
  loadLinkInputs,
  recordSyncFailure,
  saveResolvedAddresses,
  saveSyncedGuests,
} from "@/lib/proxmox/sync-repository";
import { decryptSecret } from "@/lib/secrets";

/** A guest's config is re-read when the last read is older than this. */
export const CONFIG_MAX_AGE_MS = 15 * 60_000;
// Config reads in flight per connection: a first sync of a node reads every
// guest's config, and each read is its own TLS connection.
const CONFIG_READ_CONCURRENCY = 4;

export type SyncOptions = {
  now?: Date;
  /** IPv4 addresses of a DNS name; a rejection keeps the stored value. */
  resolve?: Resolve;
};

export type ConnectionSyncResult = { guests: number; error?: string };

/** A connection's credentials with the secret decrypted. Server side only. */
export function connectionCreds(row: ProxmoxConnection): ProxmoxCreds {
  return {
    apiUrl: row.apiUrl,
    tokenId: row.tokenId,
    tokenSecret: decryptSecret(row.tokenSecret),
    fingerprint: row.fingerprint,
  };
}

const guestKey = (g: { node: string; vmid: number }) => `${g.node}/${g.vmid}`;

function needsConfig(
  known: KnownGuest | undefined,
  guest: ClusterGuest,
  now: Date
): boolean {
  if (!known || known.name !== guest.name || !known.configReadAt) return true;
  return now.getTime() - known.configReadAt.getTime() > CONFIG_MAX_AGE_MS;
}

// The stored config addresses with the name guess of the current name.
function keptAddresses(
  known: KnownGuest | undefined,
  name: string,
  apiUrl: string
): AddressCandidate[] {
  const out = (known?.addresses ?? []).filter((a) => a.source === "config");
  const guess = nameGuess(name, apiUrl);
  if (guess && !out.some((a) => a.address === guess))
    out.push({ address: guess, source: "name" });
  return out;
}

async function mapLimit<T, R>(
  items: T[],
  limit: number,
  fn: (item: T) => Promise<R>
): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i] as T);
    }
  };
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, worker)
  );
  return out;
}

// Read one connection's guests and the configs that are due. Throws a
// ProxmoxError when the guest list cannot be read; a failed config read only
// keeps that guest's stored addresses.
async function readInventory(
  row: ProxmoxConnection,
  now: Date
): Promise<GuestWrite[]> {
  const creds = connectionCreds(row);
  const listed = new Map<string, ClusterGuest>();
  for (const g of await listGuests(creds)) listed.set(guestKey(g), g);
  const known = new Map(
    (await listKnownGuests(row.id)).map((g) => [guestKey(g), g])
  );

  return mapLimit([...listed.values()], CONFIG_READ_CONCURRENCY, async (g) => {
    const prev = known.get(guestKey(g));
    // Templates are never adopted or linked: no addresses, no config reads.
    if (g.template) return { ...g, addresses: [], configReadAt: null };
    if (needsConfig(prev, g, now)) {
      try {
        const config = await getGuestConfig(creds, g.node, g.type, g.vmid);
        return {
          ...g,
          addresses: addressCandidates(g, config, row.apiUrl),
          configReadAt: now,
        };
      } catch (error) {
        if (!(error instanceof ProxmoxError)) throw error;
      }
    }
    return {
      ...g,
      addresses: keptAddresses(prev, g.name, row.apiUrl),
      configReadAt: null,
    };
  });
}

async function syncRow(
  row: ProxmoxConnection,
  now: Date
): Promise<ConnectionSyncResult> {
  try {
    const guests = await readInventory(row, now);
    await saveSyncedGuests(row.id, now, guests);
    return { guests: guests.length };
  } catch (error) {
    const coded = error instanceof ProxmoxError;
    // A non-Proxmox failure (an undecryptable secret, a database error) is
    // ours to look into; its message never carries the token secret.
    if (!coded) console.error(`Proxmox sync of ${row.name} failed:`, error);
    const code = coded ? error.code : "proxmoxSyncFailed";
    await recordSyncFailure(
      row.id,
      code,
      coded ? (error.params ?? null) : null
    ).catch((recordError: unknown) => {
      console.error(
        `Recording the Proxmox sync error of ${row.name} failed:`,
        recordError
      );
    });
    return { guests: 0, error: code };
  }
}

/**
 * Resolve every DNS-named server host (each distinct name once) and store
 * the answers; a failed lookup keeps the stored value and its time. Then
 * auto-link every unlinked server whose comparable addresses match exactly
 * one candidate guest's config address. Uses the same inputs and candidate
 * rule (computeLinks) as the readers' suggestions and drift.
 */
export async function refreshLinks(resolve: Resolve, now: Date): Promise<void> {
  const inputs = await loadLinkInputs();
  const resolved = await resolveNames(
    inputs.servers.filter((s) => isDnsName(s.host)).map((s) => s.host),
    resolve
  );
  for (const [name, addresses] of resolved)
    if (addresses) await saveResolvedAddresses(name, addresses, now);
  const current = inputs.servers.map((s) => {
    const fresh = resolved.get(normalizeHost(s.host));
    return fresh ? { ...s, resolvedAddresses: fresh } : s;
  });

  if (inputs.guests.length === 0) return;
  const addrs = serverAddrs(current);
  const { autoLinks } = computeLinks(addrs, inputs.guests);
  const serverById = new Map(current.map((s, i) => [s.id, { s, i }]));
  const guestById = new Map(inputs.guests.map((g) => [g.guestId, g]));
  for (const link of autoLinks) {
    if (!(await linkServerToGuest(link.serverId, link.guestId))) continue;
    const server = serverById.get(link.serverId);
    const guest = guestById.get(link.guestId);
    if (!server || !guest) continue;
    const own = new Set(addrs[server.i]?.addresses ?? []);
    const address =
      guest.addresses.find((a) => a.source === "config" && own.has(a.address))
        ?.address ?? "";
    // No actor: the sync made the link. A wrong one (a reused IP) is traced
    // back from here.
    await recordActivity({
      actorId: null,
      action: "server.proxmoxAutoLinked",
      entityType: "server",
      entityId: server.s.id,
      data: {
        server: server.s.name,
        connection: guest.connectionName,
        node: guest.node,
        vmid: guest.vmid,
        address,
      },
    });
  }
}

async function linkSafely(resolve: Resolve, now: Date): Promise<void> {
  await refreshLinks(resolve, now).catch((error: unknown) => {
    console.error("Linking servers to Proxmox guests failed:", error);
  });
}

/** Sync one connection, then link servers. */
export async function syncConnection(
  id: string,
  options: SyncOptions = {}
): Promise<ConnectionSyncResult> {
  const row = await findSyncConnection(id);
  if (!row) throw new Error(`Proxmox connection ${id} not found`);
  const now = options.now ?? new Date();
  const result = await syncRow(row, now);
  await linkSafely(options.resolve ?? defaultResolve, now);
  return result;
}

/**
 * Sync every connection, one at a time; one connection's failure is recorded
 * on it and never stops the others. Then link servers once.
 */
export async function syncAll(
  options: SyncOptions = {}
): Promise<Array<ConnectionSyncResult & { connectionId: string }>> {
  const now = options.now ?? new Date();
  const results: Array<ConnectionSyncResult & { connectionId: string }> = [];
  for (const row of await listSyncConnections())
    results.push({ connectionId: row.id, ...(await syncRow(row, now)) });
  if (results.length > 0)
    await linkSafely(options.resolve ?? defaultResolve, now);
  return results;
}

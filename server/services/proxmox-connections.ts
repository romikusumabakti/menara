import { eq, getTableColumns, sql } from "drizzle-orm";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import { z } from "zod";
import { type AccessScope, accessScopeFromSession } from "@/lib/access-scope";
import { recordActivity, type WriteVia } from "@/lib/activity";
import { viaActivityData } from "@/lib/activity-via";
import { db } from "@/lib/db";
import {
  type ProxmoxConnection,
  proxmoxConnections,
  proxmoxGuests,
} from "@/lib/db/schema";
import { isUniqueViolation } from "@/lib/people/names";
import type { OrgPermissions } from "@/lib/permissions";
import {
  fetchCertificateFingerprint,
  getPermissions,
  getVersion,
  listGuests,
  type ProxmoxCreds,
  ProxmoxError,
  type ProxmoxErrorCode,
} from "@/lib/proxmox/client";
import { connectionCreds, syncAll } from "@/lib/proxmox/sync";
import {
  PROXMOX_SYNC_LOCK_KEY,
  PROXMOX_SYNC_LOCK_TTL_MS,
  runExclusive,
} from "@/lib/queue";
import { encryptSecret } from "@/lib/secrets";
import { CodedHTTPException, notFound } from "@/server/errors";
import { requireStrongOrgPermissionIn } from "@/server/services/database-actor";

/**
 * Proxmox connections: one per node or cluster Menara reads guests from. The
 * token secret is write-only (stored encrypted, reduced to `hasToken` on
 * read); the certificate is pinned by the fingerprint the admin confirmed.
 *
 * Every exported function checks org server:manage itself (a strong org
 * right). The `…For(scope)` cores are the agent actions' too: the UI's strong
 * sign-in, an agent's strong-read grant for a read, or its strong approval for
 * a write.
 */

const MANAGE: OrgPermissions = { server: ["manage"] };

export type SafeProxmoxConnection = Omit<ProxmoxConnection, "tokenSecret"> & {
  hasToken: boolean;
};

function toSafe(row: ProxmoxConnection): SafeProxmoxConnection {
  const { tokenSecret, ...rest } = row;
  return { ...rest, hasToken: !!tokenSecret };
}

// The privileges of the built-in PVEAuditor role that the sync relies on.
const REQUIRED_PRIVILEGES = ["VM.Audit", "Sys.Audit"] as const;
const DEFAULT_PORT = "8006";

type ConnectionErrorCode =
  | ProxmoxErrorCode
  | "proxmoxInvalidToken"
  | "proxmoxInvalidFingerprint"
  | "proxmoxConnectionNameTaken";

// English fallbacks; the UI words each refusal from its code.
const MESSAGES: Record<ConnectionErrorCode, string> = {
  proxmoxCertificateChanged:
    "The node presents a different certificate than the one confirmed",
  proxmoxUnauthorized: "Proxmox rejected the API token",
  proxmoxForbidden: "The API token lacks a privilege for this request",
  proxmoxUnreachable: "The Proxmox node could not be reached",
  proxmoxBadResponse: "The Proxmox node answered with something unexpected",
  proxmoxInvalidUrl: "Enter the API URL as https://<host>:8006",
  proxmoxInvalidToken: "Enter the API token as user@realm!name and its secret",
  proxmoxInvalidFingerprint:
    "Enter the certificate's SHA-256 fingerprint (64 hex digits)",
  proxmoxConnectionNameTaken: "Another Proxmox connection has this name",
};

const STATUS: Partial<Record<ConnectionErrorCode, ContentfulStatusCode>> = {
  proxmoxCertificateChanged: 409,
  proxmoxConnectionNameTaken: 409,
  proxmoxInvalidUrl: 400,
  proxmoxInvalidToken: 400,
  proxmoxInvalidFingerprint: 400,
};

function refuse(
  code: ConnectionErrorCode,
  params?: Record<string, string | number>
): never {
  // A failed call to the node is a bad gateway, never a 401/403 of our own.
  throw new CodedHTTPException(
    STATUS[code] ?? 502,
    code,
    MESSAGES[code],
    params
  );
}

/** Rethrow a ProxmoxError as its coded refusal; anything else unchanged. */
async function callProxmox<T>(call: () => Promise<T>): Promise<T> {
  try {
    return await call();
  } catch (error) {
    if (error instanceof ProxmoxError) refuse(error.code, error.params);
    throw error;
  }
}

/**
 * `https://host:port`: https only, port 8006 unless one is given, path, query
 * and hash dropped.
 */
export function normalizeApiUrl(raw: string): string {
  const input = raw.trim();
  let url: URL;
  try {
    url = new URL(input);
  } catch {
    refuse("proxmoxInvalidUrl", { reason: "unparsable" });
  }
  if (url.protocol !== "https:")
    refuse("proxmoxInvalidUrl", { reason: "notHttps" });
  if (!url.hostname) refuse("proxmoxInvalidUrl", { reason: "unparsable" });
  // URL drops a port equal to the scheme default, so an explicit :443 is
  // read from the input itself.
  const authority = /^[a-z][a-z0-9+.-]*:\/\/([^/?#]*)/i.exec(input)?.[1] ?? "";
  const explicit = /:(\d+)$/.exec(authority.replace(/^.*@/, ""))?.[1];
  const port = url.port || explicit || DEFAULT_PORT;
  return `https://${url.hostname}:${Number(port)}`;
}

/** `AA:BB:…` (32 pairs) from any case, with or without colons. */
export function canonicalFingerprint(raw: string): string {
  const hex = raw.replace(/[\s:]/g, "").toUpperCase();
  if (!/^[0-9A-F]{64}$/.test(hex)) refuse("proxmoxInvalidFingerprint");
  const pin = (hex.match(/../g) ?? []).join(":");
  if (!/^([0-9A-F]{2}:){31}[0-9A-F]{2}$/.test(pin))
    refuse("proxmoxInvalidFingerprint");
  return pin;
}

const TOKEN_ID = /^[^\s@!]+@[^\s@!]+![A-Za-z0-9_.-]+$/;
// Printable ASCII without spaces: nothing that could break the header.
const TOKEN_SECRET = /^[\x21-\x7E]+$/;

function checkTokenId(tokenId: string): void {
  if (!TOKEN_ID.test(tokenId))
    refuse("proxmoxInvalidToken", { field: "tokenId" });
}

function checkTokenSecret(secret: string): void {
  if (!TOKEN_SECRET.test(secret))
    refuse("proxmoxInvalidToken", { field: "tokenSecret" });
}

// The admin confirms exactly the certificate Menara sees now.
async function confirmPresented(
  apiUrl: string,
  fingerprint: string
): Promise<void> {
  const presented = await callProxmox(() =>
    fetchCertificateFingerprint(apiUrl)
  );
  if (presented !== fingerprint)
    refuse("proxmoxCertificateChanged", {
      expected: fingerprint,
      actual: presented,
    });
}

// The token works: Proxmox answers and lets it list guests.
async function checkToken(creds: ProxmoxCreds): Promise<void> {
  await callProxmox(async () => {
    await getVersion(creds);
    await listGuests(creds);
  });
}

async function findConnection(id: string): Promise<ProxmoxConnection> {
  const [row] = await db
    .select()
    .from(proxmoxConnections)
    .where(eq(proxmoxConnections.id, id))
    .limit(1);
  return row ?? notFound();
}

const name = z.string().trim().min(1).max(120);
const tokenId = z.string().trim().max(255);
const tokenSecret = z.string().trim().max(255);

export const previewConnectionSchema = z.object({
  apiUrl: z.string().max(2048),
});

export const createConnectionSchema = z.object({
  name,
  apiUrl: z.string().max(2048),
  tokenId,
  tokenSecret,
  fingerprint: z.string().max(200),
});

// A blank secret keeps the stored one.
export const updateConnectionSchema = z.object({
  name: name.optional(),
  tokenId: tokenId.optional(),
  tokenSecret: tokenSecret.optional(),
});

export const trustCertificateSchema = z.object({
  fingerprint: z.string().max(200),
});

export type ConnectionRow = SafeProxmoxConnection & { guestCount: number };

export async function listConnections(): Promise<ConnectionRow[]> {
  return listConnectionsFor(await accessScopeFromSession());
}

/** The connections for an explicit scope: a strong read. */
export async function listConnectionsFor(
  scope: AccessScope,
  via?: WriteVia
): Promise<ConnectionRow[]> {
  await requireStrongOrgPermissionIn(scope, MANAGE, via, "read");
  const rows = await db
    .select({
      ...getTableColumns(proxmoxConnections),
      // Guests Proxmox still reports; missing ones are kept but not counted.
      guestCount: sql<number>`(
        select count(*)::int from ${proxmoxGuests}
        where ${proxmoxGuests.connectionId} = ${proxmoxConnections.id}
          and ${proxmoxGuests.missingSince} is null)`,
    })
    .from(proxmoxConnections)
    .orderBy(proxmoxConnections.name);
  return rows.map(({ guestCount, ...row }) => ({
    ...toSafe(row),
    guestCount,
  }));
}

/** The fingerprint of the certificate at `apiUrl`, for the admin to confirm. */
export async function previewConnection(
  input: z.infer<typeof previewConnectionSchema>
): Promise<{ fingerprint: string }> {
  return previewConnectionFor(await accessScopeFromSession(), input);
}

/** previewConnection for an explicit scope: a strong read. */
export async function previewConnectionFor(
  scope: AccessScope,
  input: z.infer<typeof previewConnectionSchema>,
  via?: WriteVia
): Promise<{ fingerprint: string }> {
  await requireStrongOrgPermissionIn(scope, MANAGE, via, "read");
  const apiUrl = normalizeApiUrl(input.apiUrl);
  return {
    fingerprint: await callProxmox(() => fetchCertificateFingerprint(apiUrl)),
  };
}

export async function createConnection(
  input: z.infer<typeof createConnectionSchema>
): Promise<SafeProxmoxConnection> {
  return createConnectionFor(await accessScopeFromSession(), input);
}

/** createConnection for an explicit scope: a strong write. */
export async function createConnectionFor(
  scope: AccessScope,
  input: z.infer<typeof createConnectionSchema>,
  via?: WriteVia
): Promise<SafeProxmoxConnection> {
  await requireStrongOrgPermissionIn(scope, MANAGE, via, "write");
  const apiUrl = normalizeApiUrl(input.apiUrl);
  checkTokenId(input.tokenId);
  checkTokenSecret(input.tokenSecret);
  const fingerprint = canonicalFingerprint(input.fingerprint);
  await confirmPresented(apiUrl, fingerprint);
  await checkToken({
    apiUrl,
    tokenId: input.tokenId,
    tokenSecret: input.tokenSecret,
    fingerprint,
  });

  let saved: ProxmoxConnection | undefined;
  try {
    [saved] = await db
      .insert(proxmoxConnections)
      .values({
        name: input.name,
        apiUrl,
        tokenId: input.tokenId,
        tokenSecret: encryptSecret(input.tokenSecret),
        fingerprint,
        createdBy: scope.userId,
      })
      .returning();
  } catch (error) {
    if (isUniqueViolation(error)) refuse("proxmoxConnectionNameTaken");
    throw error;
  }
  if (!saved) throw new Error("Proxmox connection was not saved");

  await recordActivity({
    actorId: scope.userId,
    action: "proxmox.connection.created",
    entityType: "proxmox_connection",
    entityId: saved.id,
    data: {
      connection: saved.name,
      apiUrl,
      tokenId: input.tokenId,
      ...viaActivityData(via),
    },
  });
  return toSafe(saved);
}

export async function updateConnection(
  id: string,
  input: z.infer<typeof updateConnectionSchema>
): Promise<SafeProxmoxConnection> {
  return updateConnectionFor(await accessScopeFromSession(), id, input);
}

/** updateConnection for an explicit scope: a strong write. */
export async function updateConnectionFor(
  scope: AccessScope,
  id: string,
  input: z.infer<typeof updateConnectionSchema>,
  via?: WriteVia
): Promise<SafeProxmoxConnection> {
  await requireStrongOrgPermissionIn(scope, MANAGE, via, "write");
  const current = await findConnection(id);
  const newSecret = input.tokenSecret || undefined;
  const newTokenId =
    input.tokenId !== undefined && input.tokenId !== current.tokenId
      ? input.tokenId
      : undefined;

  const patch: Partial<typeof proxmoxConnections.$inferInsert> = {
    updatedAt: new Date(),
  };
  const fields: string[] = [];
  if (input.name !== undefined && input.name !== current.name) {
    patch.name = input.name;
    fields.push("name");
  }
  if (newTokenId !== undefined || newSecret !== undefined) {
    if (newTokenId !== undefined) checkTokenId(newTokenId);
    // A secret belongs to its token: a new token id needs its secret.
    if (newSecret === undefined)
      refuse("proxmoxInvalidToken", { field: "tokenSecret" });
    checkTokenSecret(newSecret);
    // Built from the new secret alone: an old secret that no longer
    // decrypts (a rotated key) must not block replacing it.
    await checkToken({
      apiUrl: current.apiUrl,
      tokenId: newTokenId ?? current.tokenId,
      tokenSecret: newSecret,
      fingerprint: current.fingerprint,
    });
    if (newTokenId !== undefined) {
      patch.tokenId = newTokenId;
      fields.push("tokenId");
    }
    patch.tokenSecret = encryptSecret(newSecret);
    fields.push("tokenSecret");
  }
  if (fields.length === 0) return toSafe(current);

  let saved: ProxmoxConnection | undefined;
  try {
    [saved] = await db
      .update(proxmoxConnections)
      .set(patch)
      .where(eq(proxmoxConnections.id, id))
      .returning();
  } catch (error) {
    if (isUniqueViolation(error)) refuse("proxmoxConnectionNameTaken");
    throw error;
  }
  if (!saved) return notFound();

  // Field names only: the secret's value is never logged.
  await recordActivity({
    actorId: scope.userId,
    action: "proxmox.connection.updated",
    entityType: "proxmox_connection",
    entityId: id,
    data: {
      connection: saved.name,
      fields: fields.join(", "),
      ...viaActivityData(via),
    },
  });
  return toSafe(saved);
}

/**
 * Delete a connection. Its guests go with it; servers linked to them stay and
 * lose the link (on delete set null).
 */
export async function deleteConnection(id: string): Promise<{ id: string }> {
  return deleteConnectionFor(await accessScopeFromSession(), id);
}

/** deleteConnection for an explicit scope: a strong write. */
export async function deleteConnectionFor(
  scope: AccessScope,
  id: string,
  via?: WriteVia
): Promise<{ id: string }> {
  await requireStrongOrgPermissionIn(scope, MANAGE, via, "write");
  const [deleted] = await db
    .delete(proxmoxConnections)
    .where(eq(proxmoxConnections.id, id))
    .returning({ id: proxmoxConnections.id, name: proxmoxConnections.name });
  if (!deleted) return notFound();
  await recordActivity({
    actorId: scope.userId,
    action: "proxmox.connection.deleted",
    entityType: "proxmox_connection",
    entityId: id,
    data: { connection: deleted.name, ...viaActivityData(via) },
  });
  return { id };
}

/**
 * Pin the certificate the node presents now, after the admin compared it
 * (e.g. once a node was reinstalled and sync stopped with
 * proxmoxCertificateChanged).
 */
export async function trustCertificate(
  id: string,
  input: z.infer<typeof trustCertificateSchema>
): Promise<SafeProxmoxConnection> {
  return trustCertificateFor(await accessScopeFromSession(), id, input);
}

/** trustCertificate for an explicit scope: a strong write. */
export async function trustCertificateFor(
  scope: AccessScope,
  id: string,
  input: z.infer<typeof trustCertificateSchema>,
  via?: WriteVia
): Promise<SafeProxmoxConnection> {
  await requireStrongOrgPermissionIn(scope, MANAGE, via, "write");
  const current = await findConnection(id);
  const fingerprint = canonicalFingerprint(input.fingerprint);
  await confirmPresented(current.apiUrl, fingerprint);

  const patch: Partial<typeof proxmoxConnections.$inferInsert> = {
    fingerprint,
    updatedAt: new Date(),
  };
  if (current.lastErrorCode === "proxmoxCertificateChanged") {
    patch.lastErrorCode = null;
    patch.lastErrorParams = null;
  }
  const [saved] = await db
    .update(proxmoxConnections)
    .set(patch)
    .where(eq(proxmoxConnections.id, id))
    .returning();
  if (!saved) return notFound();

  await recordActivity({
    actorId: scope.userId,
    action: "proxmox.connection.certificateTrusted",
    entityType: "proxmox_connection",
    entityId: id,
    data: {
      connection: saved.name,
      previous: current.fingerprint,
      fingerprint,
      ...viaActivityData(via),
    },
  });
  return toSafe(saved);
}

export type ConnectionTest = {
  nodes: string[];
  guestCount: number;
  /** PVEAuditor privileges the token lacks on `/`. */
  missingPrivileges: string[];
};

/** What the stored token can see, and which privileges it lacks. */
export async function testConnection(id: string): Promise<ConnectionTest> {
  return testConnectionFor(await accessScopeFromSession(), id);
}

/** testConnection for an explicit scope: a strong read. */
export async function testConnectionFor(
  scope: AccessScope,
  id: string,
  via?: WriteVia
): Promise<ConnectionTest> {
  await requireStrongOrgPermissionIn(scope, MANAGE, via, "read");
  const creds = connectionCreds(await findConnection(id));
  const [guests, permissions] = await callProxmox(async () => [
    await listGuests(creds),
    await getPermissions(creds),
  ]);
  const root = permissions["/"] ?? {};
  return {
    nodes: [...new Set(guests.map((g) => g.node))].sort(),
    guestCount: guests.length,
    missingPrivileges: REQUIRED_PRIVILEGES.filter((p) => !(p in root)),
  };
}

export type SyncNowResult =
  | { running: true }
  | { running: false; results: Awaited<ReturnType<typeof syncAll>> };

/**
 * Sync every connection now, under the same lock as the one-minute job. While
 * a sync runs it answers `{ running: true }` at once instead of waiting.
 */
export async function syncNow(): Promise<SyncNowResult> {
  return syncNowFor(await accessScopeFromSession());
}

/** syncNow for an explicit scope: a strong write, under the same lock. */
export async function syncNowFor(
  scope: AccessScope,
  via?: WriteVia
): Promise<SyncNowResult> {
  await requireStrongOrgPermissionIn(scope, MANAGE, via, "write");
  let results: Awaited<ReturnType<typeof syncAll>> = [];
  const ran = await runExclusive(
    PROXMOX_SYNC_LOCK_KEY,
    PROXMOX_SYNC_LOCK_TTL_MS,
    async () => {
      results = await syncAll();
    }
  );
  if (!ran) return { running: true };
  // A person's or an agent's sync is a write; the one-minute job records none.
  await recordActivity({
    actorId: scope.userId,
    action: "proxmox.synced",
    entityType: "proxmox_connection",
    data: {
      connections: results.length,
      guests: results.reduce((sum, r) => sum + r.guests, 0),
      failed: results.filter((r) => r.error).length,
      ...viaActivityData(via),
    },
  });
  return { running: false, results };
}

import { eq } from "drizzle-orm";
import { z } from "zod";
import { type AccessScope, accessScopeFromSession } from "@/lib/access-scope";
import { recordActivity, type WriteVia } from "@/lib/activity";
import { viaActivityData } from "@/lib/activity-via";
import {
  CloudflareApiError,
  type CloudflareCreds,
  listAccessPolicies,
  listIdentityProviders,
  listTunnels,
  verifyAccount,
} from "@/lib/cloudflare/api";
import { db } from "@/lib/db";
import { type CloudflareAccount, cloudflareAccounts } from "@/lib/db/schema";
import { DOMAIN_ERRORS } from "@/lib/domains/errors";
import { decryptSecret, encryptSecret } from "@/lib/secrets";
import { CodedHTTPException } from "@/server/errors";
import { requireStrongOrgPermissionIn } from "@/server/services/database-actor";

/**
 * The Cloudflare account Menara manages tunnels, Access apps and DNS
 * records in. The token is write-only: stored encrypted, reduced to a
 * `hasToken` flag on read, and never returned.
 *
 * Every exported admin function checks org server:manage itself (a strong org
 * right). The `…For(scope)` cores are the agent actions' too: the UI's strong
 * sign-in, an agent's strong-read grant for a read, or its strong approval for
 * a write.
 */

const MANAGE = { server: ["manage"] } as const;

export type SafeCloudflareAccount = Omit<CloudflareAccount, "apiToken"> & {
  hasToken: boolean;
};

function toSafe(row: CloudflareAccount): SafeCloudflareAccount {
  const { apiToken, ...rest } = row;
  return { ...rest, hasToken: !!apiToken };
}

// The column is kept (expand/contract) but no longer edited: the first save
// stores this label and later saves leave it alone.
const DEFAULT_ACCOUNT_NAME = "Cloudflare";

// A blank token keeps the stored one; a non-blank one is trimmed.
export const cloudflareAccountInputSchema = z.object({
  accountId: z
    .string()
    .trim()
    .regex(/^[0-9a-f]{32}$/, "Invalid account id"),
  apiToken: z.string().trim().max(2048).optional(),
  accessIdpId: z.string().trim().max(255).nullable().optional(),
});

async function findAccount(): Promise<CloudflareAccount | null> {
  const [row] = await db.select().from(cloudflareAccounts).limit(1);
  return row ?? null;
}

export async function getCloudflareAccount(): Promise<SafeCloudflareAccount | null> {
  return getCloudflareAccountFor(await accessScopeFromSession());
}

/** getCloudflareAccount for an explicit scope: a strong read. */
export async function getCloudflareAccountFor(
  scope: AccessScope,
  via?: WriteVia
): Promise<SafeCloudflareAccount | null> {
  await requireStrongOrgPermissionIn(scope, MANAGE, via, "read");
  const row = await findAccount();
  return row ? toSafe(row) : null;
}

export async function saveCloudflareAccount(
  input: z.infer<typeof cloudflareAccountInputSchema>
): Promise<SafeCloudflareAccount> {
  return saveCloudflareAccountFor(await accessScopeFromSession(), input);
}

/** saveCloudflareAccount for an explicit scope: a strong write. */
export async function saveCloudflareAccountFor(
  scope: AccessScope,
  input: z.infer<typeof cloudflareAccountInputSchema>,
  via?: WriteVia
): Promise<SafeCloudflareAccount> {
  await requireStrongOrgPermissionIn(scope, MANAGE, via, "write");
  const current = await findAccount();
  const newToken = input.apiToken || undefined;

  let saved: CloudflareAccount | undefined;
  if (!current) {
    if (!newToken) {
      throw new CodedHTTPException(
        400,
        "cloudflareTokenRequired",
        "Enter the API token"
      );
    }
    [saved] = await db
      .insert(cloudflareAccounts)
      .values({
        accountId: input.accountId,
        name: DEFAULT_ACCOUNT_NAME,
        apiToken: encryptSecret(newToken),
        accessIdpId: input.accessIdpId || null,
      })
      .returning();
  } else {
    // The stored token must not follow the record to another account.
    if (input.accountId !== current.accountId && !newToken) {
      throw new CodedHTTPException(
        400,
        "cloudflareTokenRequiredForAccountChange",
        "Enter the API token again when changing the account id"
      );
    }
    const patch: Partial<typeof cloudflareAccounts.$inferInsert> = {
      accountId: input.accountId,
      updatedAt: new Date(),
    };
    if (newToken) patch.apiToken = encryptSecret(newToken);
    if (input.accessIdpId !== undefined) {
      patch.accessIdpId = input.accessIdpId || null;
    }
    [saved] = await db
      .update(cloudflareAccounts)
      .set(patch)
      .where(eq(cloudflareAccounts.id, current.id))
      .returning();
  }
  if (!saved) throw new Error("Cloudflare account was not saved");

  // Field names only: neither the token nor any other value is logged.
  const fields = ["accountId", "accessIdpId"];
  if (newToken) fields.push("apiToken");
  await recordActivity({
    actorId: scope.userId,
    action: "cloudflare_account.update",
    entityType: "cloudflare_account",
    entityId: saved.id,
    data: { fields: fields.join(", "), ...viaActivityData(via) },
  });
  return toSafe(saved);
}

/**
 * The account's credentials (token decrypted) and the IdP Menara's Access
 * apps allow, or null when no account is set up. For the provisioning job; the
 * same rules as getCloudflareCreds apply.
 */
export async function loadCloudflareAccount(): Promise<{
  creds: CloudflareCreds;
  accessIdpId: string | null;
} | null> {
  const row = await findAccount();
  if (!row) return null;
  return {
    creds: { accountId: row.accountId, apiToken: decryptSecret(row.apiToken) },
    accessIdpId: row.accessIdpId,
  };
}

/**
 * The account's id and decrypted token for API calls. Does not check a
 * permission: callers must do that first, and the token must never leave the
 * server.
 */
export async function getCloudflareCreds(): Promise<CloudflareCreds> {
  const account = await loadCloudflareAccount();
  if (!account) {
    throw new CodedHTTPException(
      409,
      "cloudflareNotConfigured",
      DOMAIN_ERRORS.cloudflareNotConfigured
    );
  }
  return account.creds;
}

// Cloudflare's own error text (already free of headers and the token) is the
// useful part of a failed call, so it is passed on as a bad gateway.
// The caller has checked its own permission.
export async function callCloudflare<T>(
  call: (creds: CloudflareCreds) => Promise<T>
): Promise<T> {
  const creds = await getCloudflareCreds();
  try {
    return await call(creds);
  } catch (error) {
    if (error instanceof CloudflareApiError) {
      throw new CodedHTTPException(502, "cloudflareApiError", error.message);
    }
    throw error;
  }
}

// The account's probes and listings: strong reads (the UI's strong sign-in,
// or an agent's strong-read grant).
async function withCloudflareFor<T>(
  scope: AccessScope,
  via: WriteVia | undefined,
  call: (creds: CloudflareCreds) => Promise<T>
): Promise<T> {
  await requireStrongOrgPermissionIn(scope, MANAGE, via, "read");
  return callCloudflare(call);
}

const withCloudflare = async <T>(
  call: (creds: CloudflareCreds) => Promise<T>
) => withCloudflareFor(await accessScopeFromSession(), undefined, call);

export const verifyCloudflareAccount = () => withCloudflare(verifyAccount);
export const listCloudflareTunnels = () => withCloudflare(listTunnels);
export const listCloudflareAccessPolicies = () =>
  withCloudflare(listAccessPolicies);
export const listCloudflareIdentityProviders = () =>
  withCloudflare(listIdentityProviders);

/** The probes and listings above for an explicit scope: strong reads. */
export const verifyCloudflareAccountFor = (
  scope: AccessScope,
  via?: WriteVia
) => withCloudflareFor(scope, via, verifyAccount);
export const listCloudflareTunnelsFor = (scope: AccessScope, via?: WriteVia) =>
  withCloudflareFor(scope, via, listTunnels);
export const listCloudflareAccessPoliciesFor = (
  scope: AccessScope,
  via?: WriteVia
) => withCloudflareFor(scope, via, listAccessPolicies);
export const listCloudflareIdentityProvidersFor = (
  scope: AccessScope,
  via?: WriteVia
) => withCloudflareFor(scope, via, listIdentityProviders);

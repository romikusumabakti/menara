import { and, eq, isNull } from "drizzle-orm";
import { db } from "@/lib/db";
import { instanceSettings } from "@/lib/db/schema";
import { generateVapidKeys, type SendWebPushOptions } from "@/lib/push/send";
import { decryptSecret, encryptSecret } from "@/lib/secrets";

export { generateVapidKeys } from "@/lib/push/send";

/**
 * The VAPID subject (RFC 8292 §2.1): the instance's own origin from
 * BETTER_AUTH_URL, so a push service can reach whoever runs it. Push services
 * only take https: (or mailto:) subjects; a development instance served over
 * http://localhost names the same host under https.
 */
export function vapidSubject(
  baseUrl = process.env.BETTER_AUTH_URL ?? "http://localhost:3000"
): string {
  return `https://${new URL(baseUrl).host}`;
}

type Vapid = SendWebPushOptions["vapid"];

let cached: Vapid | null = null;
let inflight: Promise<Vapid> | null = null;

async function readStored(): Promise<{
  publicKey: string;
  privateKey: string;
} | null> {
  const [row] = await db
    .select({
      publicKey: instanceSettings.vapidPublicKey,
      privateKey: instanceSettings.vapidPrivateKey,
    })
    .from(instanceSettings)
    .where(eq(instanceSettings.id, 1))
    .limit(1);
  if (!row) throw new Error("instance_settings row 1 is missing");
  if (row.publicKey === null || row.privateKey === null) return null;
  return { publicKey: row.publicKey, privateKey: row.privateKey };
}

async function loadOrCreate(): Promise<Vapid> {
  let stored = await readStored();
  if (!stored) {
    const fresh = generateVapidKeys();
    // Only fills empty columns: when two processes race on first use, the
    // first write wins and the other reads it back below.
    await db
      .update(instanceSettings)
      .set({
        vapidPublicKey: fresh.publicKey,
        vapidPrivateKey: encryptSecret(fresh.privateKey),
      })
      .where(
        and(eq(instanceSettings.id, 1), isNull(instanceSettings.vapidPublicKey))
      );
    stored = await readStored();
    if (!stored) throw new Error("VAPID keys were not stored");
  }
  return {
    publicKey: stored.publicKey,
    privateKey: decryptSecret(stored.privateKey),
    subject: vapidSubject(),
  };
}

/**
 * The instance's VAPID keys and subject, ready for sendWebPush. Generated and
 * stored (private key encrypted) on first use, then kept in memory: the pair
 * never changes, since every browser subscription is bound to its public key.
 */
export async function getVapidKeys(): Promise<Vapid> {
  if (cached) return cached;
  if (inflight) return inflight;
  const promise = loadOrCreate()
    .then((value) => {
      cached = value;
      return value;
    })
    .finally(() => {
      if (inflight === promise) inflight = null;
    });
  inflight = promise;
  return promise;
}

/** Tests only: forget the in-memory keys. */
export function resetVapidKeysCache(): void {
  cached = null;
  inflight = null;
}

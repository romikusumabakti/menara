import { generateRequestDetails, generateVAPIDKeys } from "web-push";

// Web Push (RFC 8030) with message encryption (RFC 8291, aes128gcm) and VAPID
// (RFC 8292). The maintained `web-push` package builds the request (it runs
// on Bun: node:crypto ECDH, HKDF and AES-GCM, ES256 JWT); the request itself
// goes out through fetch, so the HTTP status reaches the caller as is and
// tests capture it (tests/push-send.test.ts decrypts the captured body).
//
// Never log a key: the VAPID private key and the subscription's auth secret
// stay out of every message and error this module produces.

export type PushSubscriptionKeys = {
  endpoint: string;
  /** The subscription's P-256 public key, base64url (65-byte point). */
  p256dh: string;
  /** The subscription's auth secret, base64url (16 bytes). */
  auth: string;
};

export type VapidKeys = {
  /** base64url uncompressed P-256 point (65 bytes). */
  publicKey: string;
  /** base64url P-256 scalar (32 bytes). */
  privateKey: string;
};

export type SendWebPushOptions = {
  vapid: VapidKeys & {
    /** https: origin (or mailto:) the push service can contact. */
    subject: string;
  };
  /** Seconds the push service keeps an undelivered message. */
  ttl: number;
  urgency: "normal" | "high";
  /** Replaces an undelivered message with the same topic (≤ 32 base64url chars). */
  topic?: string;
};

/** RFC 8030 §7.2: push services must accept a message of 4096 octets. */
export const MAX_PUSH_MESSAGE_BYTES = 4096;

const REQUEST_TIMEOUT_MS = 10_000;

/** The encrypted message would exceed 4096 octets; nothing was sent. */
export class PushPayloadTooLargeError extends Error {
  readonly code = "push_payload_too_large";
  readonly params: { size: number; limit: number };
  constructor(size: number) {
    super(
      `Push payload is ${size} bytes once encrypted; the limit is ${MAX_PUSH_MESSAGE_BYTES}`
    );
    this.name = "PushPayloadTooLargeError";
    this.params = { size, limit: MAX_PUSH_MESSAGE_BYTES };
  }
}

/** The endpoint is not a known push service over https; nothing was sent. */
export class PushEndpointInvalidError extends Error {
  readonly code = "push_endpoint_invalid";
  constructor() {
    super("Push subscription endpoint is not a known push service");
    this.name = "PushEndpointInvalidError";
  }
}

/** A fresh VAPID key pair (P-256), base64url encoded. */
export function generateVapidKeys(): VapidKeys {
  const { publicKey, privateKey } = generateVAPIDKeys();
  return { publicKey, privateKey };
}

// The push services browsers hand out subscriptions for. An endpoint comes
// from a browser, so anything else (an internal address, another site) is
// refused here, at the only place Menara sends to it.
const PUSH_HOSTS = new Set(["fcm.googleapis.com"]);
const PUSH_HOST_SUFFIXES = [
  ".push.services.mozilla.com", // updates.push.services.mozilla.com
  ".push.apple.com", // web.push.apple.com
  ".notify.windows.com",
  ".wns.windows.com",
];

/**
 * Whether `endpoint` is an https URL on a known push service (FCM, Mozilla,
 * Apple, Windows) on the default port, with no credentials. Checked before
 * every send; also meant for subscribe time.
 */
export function isAllowedPushEndpoint(endpoint: string): boolean {
  let url: URL;
  try {
    url = new URL(endpoint);
  } catch {
    return false;
  }
  if (url.protocol !== "https:" || url.port !== "") return false;
  if (url.username !== "" || url.password !== "") return false;
  const host = url.hostname.toLowerCase();
  return (
    PUSH_HOSTS.has(host) ||
    PUSH_HOST_SUFFIXES.some((suffix) => host.endsWith(suffix))
  );
}

/**
 * Sends one encrypted push message to one subscription. Resolves with the
 * push service's HTTP status whatever it is: every non-2xx status comes back
 * as is, 3xx included (redirects are not followed), and callers must treat
 * any non-2xx as a failed delivery (404 and 410 mean the subscription is
 * gone; 429 and 5xx are worth a retry). Throws only for what never got an
 * answer: an endpoint outside the known push services
 * (PushEndpointInvalidError), an invalid key, a payload over 4096 octets once
 * encrypted (PushPayloadTooLargeError), a network failure, or no answer
 * within 10 s.
 */
export async function sendWebPush(
  sub: PushSubscriptionKeys,
  payload: string,
  opts: SendWebPushOptions
): Promise<{ status: number }> {
  if (!isAllowedPushEndpoint(sub.endpoint)) {
    throw new PushEndpointInvalidError();
  }

  const details = generateRequestDetails(
    { endpoint: sub.endpoint, keys: { p256dh: sub.p256dh, auth: sub.auth } },
    payload,
    {
      vapidDetails: {
        subject: opts.vapid.subject,
        publicKey: opts.vapid.publicKey,
        privateKey: opts.vapid.privateKey,
      },
      TTL: opts.ttl,
      urgency: opts.urgency,
      topic: opts.topic,
      contentEncoding: "aes128gcm",
    }
  );

  const body = details.body;
  if (body && body.length > MAX_PUSH_MESSAGE_BYTES) {
    throw new PushPayloadTooLargeError(body.length);
  }

  const headers = new Headers();
  for (const [name, value] of Object.entries(details.headers)) {
    // fetch computes Content-Length from the body itself.
    if (name.toLowerCase() === "content-length") continue;
    headers.set(name, String(value));
  }

  const response = await fetch(details.endpoint, {
    method: "POST",
    headers,
    body: body ? new Uint8Array(body) : null,
    // A push service answers; it never redirects a message elsewhere.
    redirect: "manual",
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  // Drain the body so the connection can be reused.
  await response.body?.cancel();
  return { status: response.status };
}

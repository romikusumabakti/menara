import { afterEach, describe, expect, it, vi } from "vitest";
import {
  generateVapidKeys,
  isAllowedPushEndpoint,
  PushEndpointInvalidError,
  PushPayloadTooLargeError,
  sendWebPush,
} from "@/lib/push/send";

// Web Push sending (RFC 8030 / 8291 / 8292). Every request is captured by a
// mocked fetch, never sent; the body is decrypted here by an independent
// RFC 8291 (aes128gcm) decryptor on Web Crypto, itself checked against the
// RFC 8291 Section 5 / Appendix A example.

const subtle = globalThis.crypto.subtle;
const enc = new TextEncoder();

type Bytes = Uint8Array<ArrayBuffer>;

function b64u(bytes: Bytes): string {
  return Buffer.from(bytes).toString("base64url");
}
function unb64u(value: string): Bytes {
  return new Uint8Array(Buffer.from(value.replace(/\s+/g, ""), "base64url"));
}
function concat(...parts: Bytes[]): Bytes {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

async function hkdf(
  salt: Bytes,
  ikm: Bytes,
  info: Bytes,
  length: number
): Promise<Bytes> {
  const key = await subtle.importKey("raw", ikm, "HKDF", false, ["deriveBits"]);
  const bits = await subtle.deriveBits(
    { name: "HKDF", hash: "SHA-256", salt, info },
    key,
    length * 8
  );
  return new Uint8Array(bits);
}

/** Imports a raw P-256 private scalar together with its public point. */
async function importUaPrivate(d: Bytes, publicRaw: Bytes) {
  return subtle.importKey(
    "jwk",
    {
      kty: "EC",
      crv: "P-256",
      d: b64u(d),
      x: b64u(publicRaw.slice(1, 33)),
      y: b64u(publicRaw.slice(33, 65)),
      ext: true,
    },
    { name: "ECDH", namedCurve: "P-256" },
    false,
    ["deriveBits"]
  );
}

/** RFC 8291 Section 3.4 + RFC 8188: the user agent's side. */
async function decryptAes128gcm(
  body: Bytes,
  uaPrivate: CryptoKey,
  uaPublicRaw: Bytes,
  authSecret: Bytes
): Promise<string> {
  const salt = body.slice(0, 16);
  const rs = new DataView(body.buffer, body.byteOffset + 16, 4).getUint32(0);
  const idlen = body[20] as number;
  expect(idlen).toBe(65);
  const asPublicRaw = body.slice(21, 21 + idlen);
  const records = body.slice(21 + idlen);
  // One record only: a push message fits in a single 4096-octet record.
  expect(records.length).toBeLessThanOrEqual(rs);

  const asPublic = await subtle.importKey(
    "raw",
    asPublicRaw,
    { name: "ECDH", namedCurve: "P-256" },
    false,
    []
  );
  const ecdhSecret = new Uint8Array(
    await subtle.deriveBits({ name: "ECDH", public: asPublic }, uaPrivate, 256)
  );
  const keyInfo = concat(
    enc.encode("WebPush: info\0"),
    uaPublicRaw,
    asPublicRaw
  );
  const ikm = await hkdf(authSecret, ecdhSecret, keyInfo, 32);
  const cek = await hkdf(
    salt,
    ikm,
    enc.encode("Content-Encoding: aes128gcm\0"),
    16
  );
  const nonce = await hkdf(
    salt,
    ikm,
    enc.encode("Content-Encoding: nonce\0"),
    12
  );
  const key = await subtle.importKey("raw", cek, "AES-GCM", false, ["decrypt"]);
  const padded = new Uint8Array(
    await subtle.decrypt({ name: "AES-GCM", iv: nonce }, key, records)
  );
  let end = padded.length - 1;
  while (end >= 0 && padded[end] === 0) end -= 1;
  // 0x02 = the delimiter of the last record.
  expect(padded[end]).toBe(2);
  return new TextDecoder().decode(padded.slice(0, end));
}

async function makeSubscription(
  endpoint = "https://fcm.googleapis.com/fcm/send/abc"
) {
  const pair = (await subtle.generateKey(
    { name: "ECDH", namedCurve: "P-256" },
    true,
    ["deriveBits"]
  )) as CryptoKeyPair;
  const publicRaw = new Uint8Array(
    await subtle.exportKey("raw", pair.publicKey)
  );
  const authSecret = globalThis.crypto.getRandomValues(new Uint8Array(16));
  return {
    sub: { endpoint, p256dh: b64u(publicRaw), auth: b64u(authSecret) },
    uaPrivate: pair.privateKey,
    uaPublicRaw: publicRaw,
    authSecret,
  };
}

type Captured = { url: string; init: RequestInit };

function mockFetch(status = 201) {
  const calls: Captured[] = [];
  const spy = vi
    .spyOn(globalThis, "fetch")
    .mockImplementation(async (input, init) => {
      calls.push({ url: String(input), init: init ?? {} });
      return new Response(null, { status });
    });
  return { calls, spy };
}

function headersOf(call: Captured): Headers {
  return new Headers(call.init.headers);
}

async function bodyOf(call: Captured): Promise<Bytes> {
  return new Uint8Array(await new Response(call.init.body).arrayBuffer());
}

const SUBJECT = "https://menara.example.com";

afterEach(() => {
  vi.restoreAllMocks();
});

describe("test-side RFC 8291 decryptor", () => {
  it("decrypts the RFC 8291 Section 5 example message", async () => {
    const uaPublicRaw = unb64u(
      "BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4"
    );
    const uaPrivate = await importUaPrivate(
      unb64u("q1dXpw3UpT5VOmu_cf_v6ih07Aems3njxI-JWgLcM94"),
      uaPublicRaw
    );
    const authSecret = unb64u("BTBZMqHH6r4Tts7J_aSIgg");
    const header =
      unb64u(`DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z 9KsN6nGRTbVYI_c7VJSPQTBtkgcy27ml
      mlMoZIIgDll6e3vCYLocInmYWAmS6Tlz AC8wEqKK6PBru3jl7A8`);
    expect(header.length).toBe(86);
    const ciphertext =
      unb64u(`8pfeW0KbunFT06SuDKoJH9Ql87S1QUrd irN6GcG7sFz1y1sqLgVi1VhjVkHsUoEs
      bI_0LpXMuGvnzQ`);
    const plaintext = await decryptAes128gcm(
      concat(header, ciphertext),
      uaPrivate,
      uaPublicRaw,
      authSecret
    );
    expect(plaintext).toBe("When I grow up, I want to be a watermelon");
  });
});

describe("generateVapidKeys", () => {
  it("returns a P-256 key pair as base64url: 65-byte point, 32-byte scalar", () => {
    const keys = generateVapidKeys();
    expect(keys.publicKey).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(keys.privateKey).toMatch(/^[A-Za-z0-9_-]+$/);
    const pub = unb64u(keys.publicKey);
    expect(pub.length).toBe(65);
    expect(pub[0]).toBe(4);
    expect(unb64u(keys.privateKey).length).toBe(32);
    expect(generateVapidKeys().privateKey).not.toBe(keys.privateKey);
  });
});

describe("sendWebPush", () => {
  it("encrypts the payload with aes128gcm so the subscriber can decrypt it", async () => {
    const { calls } = mockFetch(201);
    const s = await makeSubscription();
    const vapid = { ...generateVapidKeys(), subject: SUBJECT };
    const payload = JSON.stringify({
      title: "ACME-12 assigned to you",
      body: "Fix the login page",
      href: "/issues/ACME-12",
    });

    const result = await sendWebPush(s.sub, payload, {
      vapid,
      ttl: 86_400,
      urgency: "high",
      topic: "issue-ACME-12",
    });

    expect(result).toEqual({ status: 201 });
    expect(calls).toHaveLength(1);
    const call = calls[0] as Captured;
    expect(call.url).toBe(s.sub.endpoint);
    expect(call.init.method).toBe("POST");
    const headers = headersOf(call);
    expect(headers.get("TTL")).toBe("86400");
    expect(headers.get("Urgency")).toBe("high");
    expect(headers.get("Topic")).toBe("issue-ACME-12");
    expect(headers.get("Content-Encoding")).toBe("aes128gcm");
    expect(headers.get("Content-Type")).toBe("application/octet-stream");

    const body = await bodyOf(call);
    // A fresh ephemeral key per message, never the VAPID key.
    expect(b64u(body.slice(21, 86))).not.toBe(vapid.publicKey);
    expect(
      await decryptAes128gcm(body, s.uaPrivate, s.uaPublicRaw, s.authSecret)
    ).toBe(payload);
  });

  it("signs a VAPID JWT for the endpoint's origin, at most 24 h ahead", async () => {
    const { calls } = mockFetch(201);
    const s = await makeSubscription(
      "https://updates.push.services.mozilla.com/wpush/v2/token?x=1"
    );
    const vapid = { ...generateVapidKeys(), subject: SUBJECT };
    const before = Math.floor(Date.now() / 1000);

    await sendWebPush(s.sub, "hello", { vapid, ttl: 60, urgency: "normal" });

    const authorization = headersOf(calls[0] as Captured).get("Authorization");
    const match = /^vapid t=([^,\s]+), k=([A-Za-z0-9_-]+)$/.exec(
      authorization ?? ""
    );
    expect(match).not.toBeNull();
    const [, jwt, k] = match as unknown as [string, string, string];
    expect(k).toBe(vapid.publicKey);

    const [h, p, sig] = jwt.split(".") as [string, string, string];
    expect(JSON.parse(Buffer.from(h, "base64url").toString())).toEqual({
      typ: "JWT",
      alg: "ES256",
    });
    const claims = JSON.parse(Buffer.from(p, "base64url").toString());
    expect(claims.aud).toBe("https://updates.push.services.mozilla.com");
    expect(claims.sub).toBe(SUBJECT);
    expect(claims.exp).toBeGreaterThan(before);
    expect(claims.exp).toBeLessThanOrEqual(before + 24 * 60 * 60);

    const verifyKey = await subtle.importKey(
      "raw",
      unb64u(vapid.publicKey),
      { name: "ECDSA", namedCurve: "P-256" },
      false,
      ["verify"]
    );
    const signature = unb64u(sig);
    expect(signature.length).toBe(64); // JOSE r || s, not DER
    expect(
      await subtle.verify(
        { name: "ECDSA", hash: "SHA-256" },
        verifyKey,
        signature,
        enc.encode(`${h}.${p}`)
      )
    ).toBe(true);
  });

  it("omits the Topic header when no topic is given", async () => {
    const { calls } = mockFetch(201);
    const s = await makeSubscription();
    await sendWebPush(s.sub, "hi", {
      vapid: { ...generateVapidKeys(), subject: SUBJECT },
      ttl: 0,
      urgency: "normal",
    });
    const headers = headersOf(calls[0] as Captured);
    expect(headers.has("Topic")).toBe(false);
    expect(headers.get("TTL")).toBe("0");
    expect(headers.get("Urgency")).toBe("normal");
  });

  it.each([400, 404, 410, 413, 429, 500, 503])(
    "returns status %i without throwing",
    async (status) => {
      mockFetch(status);
      const s = await makeSubscription();
      await expect(
        sendWebPush(s.sub, "hi", {
          vapid: { ...generateVapidKeys(), subject: SUBJECT },
          ttl: 60,
          urgency: "normal",
        })
      ).resolves.toEqual({ status });
    }
  );

  it("does not follow redirects from the push service", async () => {
    const { calls } = mockFetch(201);
    const s = await makeSubscription();
    await sendWebPush(s.sub, "hi", {
      vapid: { ...generateVapidKeys(), subject: SUBJECT },
      ttl: 60,
      urgency: "normal",
    });
    expect((calls[0] as Captured).init.redirect).toBe("manual");
  });

  it("sends the largest payload that fits one 4096-octet message", async () => {
    const { calls } = mockFetch(201);
    const s = await makeSubscription();
    // 4096 - 86 (header) - 1 (delimiter) - 16 (tag)
    const payload = "x".repeat(3993);
    await sendWebPush(s.sub, payload, {
      vapid: { ...generateVapidKeys(), subject: SUBJECT },
      ttl: 60,
      urgency: "normal",
    });
    const body = await bodyOf(calls[0] as Captured);
    expect(body.length).toBe(4096);
    expect(
      await decryptAes128gcm(body, s.uaPrivate, s.uaPublicRaw, s.authSecret)
    ).toBe(payload);
  });

  it("rejects a payload over 4096 octets once encrypted, before any request", async () => {
    const { spy } = mockFetch(201);
    const s = await makeSubscription();
    const error = await sendWebPush(s.sub, "é".repeat(1997), {
      vapid: { ...generateVapidKeys(), subject: SUBJECT },
      ttl: 60,
      urgency: "normal",
    }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(PushPayloadTooLargeError);
    expect(error).toMatchObject({
      code: "push_payload_too_large",
      params: { size: 4097, limit: 4096 },
    });
    expect(spy).not.toHaveBeenCalled();
  });

  it("rejects an endpoint that is not https, before any request", async () => {
    const { spy } = mockFetch(201);
    const s = await makeSubscription("http://192.0.2.10/push");
    const error = await sendWebPush(s.sub, "hi", {
      vapid: { ...generateVapidKeys(), subject: SUBJECT },
      ttl: 60,
      urgency: "normal",
    }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(PushEndpointInvalidError);
    expect(error).toMatchObject({ code: "push_endpoint_invalid" });
    expect(spy).not.toHaveBeenCalled();
  });

  it.each([
    "https://fcm.googleapis.com/fcm/send/abc",
    "https://updates.push.services.mozilla.com/wpush/v2/abc",
    "https://updates-autopush.stage.push.services.mozilla.com/wpush/v2/abc",
    "https://web.push.apple.com/QGx1",
    "https://db5p.notify.windows.com/w/?token=abc",
    "https://wns2-db5p.wns.windows.com/w/?token=abc",
    "https://fcm.googleapis.com:443/fcm/send/abc",
  ])("sends to the push service at %s", async (endpoint) => {
    expect(isAllowedPushEndpoint(endpoint)).toBe(true);
    const { calls } = mockFetch(201);
    const s = await makeSubscription(endpoint);
    await sendWebPush(s.sub, "hi", {
      vapid: { ...generateVapidKeys(), subject: SUBJECT },
      ttl: 60,
      urgency: "normal",
    });
    expect(calls).toHaveLength(1);
  });

  it.each([
    "https://10.0.0.5:8443/x",
    "https://127.0.0.1/x",
    "https://[::1]/x",
    "https://evil.example.com/x",
    "https://fcm.googleapis.com.evil.com/x",
    "https://fcm.googleapis.com:8443/x",
    "https://evil-fcm.googleapis.com/x",
    "https://push.apple.com/x",
    "https://push.apple.com.evil.com/x",
    "https://notify.windows.com.evil.com/x",
    "https://evilpush.services.mozilla.com/x",
    "https://user:pass@fcm.googleapis.com/x",
    "http://fcm.googleapis.com/x",
    "not a url",
  ])("rejects %s without any request", async (endpoint) => {
    expect(isAllowedPushEndpoint(endpoint)).toBe(false);
    const { spy } = mockFetch(201);
    const s = await makeSubscription(endpoint);
    const error = await sendWebPush(s.sub, "hi", {
      vapid: { ...generateVapidKeys(), subject: SUBJECT },
      ttl: 60,
      urgency: "normal",
    }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(PushEndpointInvalidError);
    expect(spy).not.toHaveBeenCalled();
  });

  it("gives up on a push service that does not answer within 10 s", async () => {
    const timeout = vi.spyOn(AbortSignal, "timeout");
    mockFetch(201);
    const s = await makeSubscription();
    await sendWebPush(s.sub, "hi", {
      vapid: { ...generateVapidKeys(), subject: SUBJECT },
      ttl: 60,
      urgency: "normal",
    });
    expect(timeout).toHaveBeenCalledWith(10_000);
  });

  it("never logs or echoes the keys, also when the subscription is bad", async () => {
    mockFetch(201);
    const logged: unknown[] = [];
    for (const level of ["log", "info", "warn", "error", "debug"] as const) {
      vi.spyOn(console, level).mockImplementation((...args) => {
        logged.push(...args);
      });
    }
    const s = await makeSubscription();
    const vapid = { ...generateVapidKeys(), subject: SUBJECT };
    await sendWebPush(s.sub, "hi", { vapid, ttl: 60, urgency: "normal" });
    const bad = await sendWebPush({ ...s.sub, p256dh: "AAAA" }, "hi", {
      vapid,
      ttl: 60,
      urgency: "normal",
    }).catch((e: unknown) => e);
    expect(bad).toBeInstanceOf(Error);
    const text = [...logged, String((bad as Error).message)].join("\n");
    expect(text).not.toContain(vapid.privateKey);
    expect(text).not.toContain(s.sub.auth);
  });
});

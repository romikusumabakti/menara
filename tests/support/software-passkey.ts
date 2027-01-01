import {
  createHash,
  generateKeyPairSync,
  type KeyObject,
  randomBytes,
  sign,
} from "node:crypto";

// A passkey without a browser: answers better-auth's registration and sign-in
// options the way an authenticator does (ES256, "none" attestation).

type Cbor = number | string | Uint8Array | Map<number | string, Cbor>;

/** The little of CBOR an attestation needs: integers, text, bytes, maps. */
function cbor(value: Cbor): Buffer {
  const head = (major: number, n: number) => {
    if (n < 24) return Buffer.from([(major << 5) | n]);
    if (n < 256) return Buffer.from([(major << 5) | 24, n]);
    return Buffer.from([(major << 5) | 25, n >> 8, n & 0xff]);
  };
  if (typeof value === "number") {
    return value >= 0 ? head(0, value) : head(1, -1 - value);
  }
  if (typeof value === "string") {
    const text = Buffer.from(value);
    return Buffer.concat([head(3, text.length), text]);
  }
  if (value instanceof Map) {
    const entries = [...value].flatMap(([k, v]) => [cbor(k), cbor(v)]);
    return Buffer.concat([head(5, value.size), ...entries]);
  }
  return Buffer.concat([head(2, value.length), value]);
}

const PRESENT_AND_VERIFIED = 0x05;
const HAS_CREDENTIAL = 0x40;

export function softwarePasskey(origin: string) {
  const keys = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const privateKey: KeyObject = keys.privateKey;
  const jwk = keys.publicKey.export({ format: "jwk" });
  const id = randomBytes(32);
  const rpIdHash = createHash("sha256")
    .update(new URL(origin).hostname)
    .digest();
  const coordinate = (value = "") => Buffer.from(value, "base64url");

  const clientData = (type: string, challenge: string) =>
    Buffer.from(JSON.stringify({ type, challenge, origin }));
  const authenticatorData = (flags: number, rest = Buffer.alloc(0)) =>
    Buffer.concat([rpIdHash, Buffer.from([flags, 0, 0, 0, 0]), rest]);
  const credential = (response: Record<string, string>) => ({
    id: id.toString("base64url"),
    rawId: id.toString("base64url"),
    type: "public-key",
    clientExtensionResults: {},
    response,
  });

  return {
    register(options: { challenge: string }) {
      const publicKey = cbor(
        new Map<number, Cbor>([
          [1, 2],
          [3, -7],
          [-1, 1],
          [-2, coordinate(jwk.x)],
          [-3, coordinate(jwk.y)],
        ])
      );
      const authData = authenticatorData(
        PRESENT_AND_VERIFIED | HAS_CREDENTIAL,
        Buffer.concat([Buffer.alloc(16), Buffer.from([0, 32]), id, publicKey])
      );
      const attestation = cbor(
        new Map<string, Cbor>([
          ["fmt", "none"],
          ["attStmt", new Map()],
          ["authData", authData],
        ])
      );
      return credential({
        clientDataJSON: clientData(
          "webauthn.create",
          options.challenge
        ).toString("base64url"),
        attestationObject: attestation.toString("base64url"),
      });
    },
    signIn(options: { challenge: string }) {
      const client = clientData("webauthn.get", options.challenge);
      const authData = authenticatorData(PRESENT_AND_VERIFIED);
      const signed = Buffer.concat([
        authData,
        createHash("sha256").update(client).digest(),
      ]);
      return credential({
        clientDataJSON: client.toString("base64url"),
        authenticatorData: authData.toString("base64url"),
        signature: sign("sha256", signed, privateKey).toString("base64url"),
      });
    },
  };
}

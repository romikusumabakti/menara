import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";

// lib/push/vapid.ts against an in-memory instance_settings row: generated on
// first use, private key stored encrypted, kept in memory afterwards, and a
// concurrent first write by another process wins.

const mocks = vi.hoisted(() => ({
  row: {
    publicKey: null as string | null,
    privateKey: null as string | null,
  },
  selects: 0,
  updates: [] as Record<string, unknown>[],
  // Simulates another process storing its pair between our read and write.
  racer: null as { publicKey: string; privateKey: string } | null,
}));

vi.mock("@/lib/db", () => {
  const select = () => {
    const chain: Record<string, unknown> = {};
    chain.from = () => chain;
    chain.where = () => chain;
    chain.limit = async () => {
      mocks.selects += 1;
      return [{ ...mocks.row }];
    };
    return chain;
  };
  const update = () => {
    const chain: Record<string, unknown> = {};
    let values: Record<string, unknown> = {};
    chain.set = (v: Record<string, unknown>) => {
      values = v;
      return chain;
    };
    chain.where = async () => {
      mocks.updates.push(values);
      if (mocks.racer) {
        mocks.row = { ...mocks.racer };
        return;
      }
      // where id = 1 and vapid_public_key is null
      if (mocks.row.publicKey === null) {
        mocks.row = {
          publicKey: values.vapidPublicKey as string,
          privateKey: values.vapidPrivateKey as string,
        };
      }
    };
    return chain;
  };
  return { db: { select, update } };
});

beforeAll(() => {
  process.env.SECRETS_KEY = Buffer.alloc(32, 9).toString("base64");
});

afterEach(() => {
  vi.unstubAllEnvs();
});

beforeEach(async () => {
  mocks.row = { publicKey: null, privateKey: null };
  mocks.selects = 0;
  mocks.updates = [];
  mocks.racer = null;
  const { resetVapidKeysCache } = await import("@/lib/push/vapid");
  resetVapidKeysCache();
});

describe("getVapidKeys", () => {
  it("generates a pair on first use and stores the private key encrypted", async () => {
    vi.stubEnv("BETTER_AUTH_URL", "https://app.example.net");
    const { getVapidKeys } = await import("@/lib/push/vapid");
    const { decryptSecret, isEncrypted } = await import("@/lib/secrets");

    const keys = await getVapidKeys();

    expect(mocks.updates).toHaveLength(1);
    const stored = mocks.updates[0] as Record<string, string>;
    expect(stored.vapidPublicKey).toBe(keys.publicKey);
    expect(isEncrypted(stored.vapidPrivateKey as string)).toBe(true);
    expect(stored.vapidPrivateKey).not.toContain(keys.privateKey);
    expect(decryptSecret(stored.vapidPrivateKey as string)).toBe(
      keys.privateKey
    );
    expect(Buffer.from(keys.publicKey, "base64url").length).toBe(65);
    expect(Buffer.from(keys.privateKey, "base64url").length).toBe(32);
    expect(keys.subject).toBe("https://app.example.net");
  });

  it("reads a stored pair and keeps it in memory", async () => {
    const { getVapidKeys } = await import("@/lib/push/vapid");
    const { generateVapidKeys } = await import("@/lib/push/send");
    const { encryptSecret } = await import("@/lib/secrets");
    const pair = generateVapidKeys();
    mocks.row = {
      publicKey: pair.publicKey,
      privateKey: encryptSecret(pair.privateKey),
    };

    const [a, b] = await Promise.all([getVapidKeys(), getVapidKeys()]);
    const c = await getVapidKeys();

    expect(a).toMatchObject(pair);
    expect(b).toBe(a);
    expect(c).toBe(a);
    expect(mocks.selects).toBe(1);
    expect(mocks.updates).toHaveLength(0);
  });

  it("uses the pair another process stored first", async () => {
    const { getVapidKeys } = await import("@/lib/push/vapid");
    const { generateVapidKeys } = await import("@/lib/push/send");
    const { encryptSecret } = await import("@/lib/secrets");
    const winner = generateVapidKeys();
    mocks.racer = {
      publicKey: winner.publicKey,
      privateKey: encryptSecret(winner.privateKey),
    };

    const keys = await getVapidKeys();

    expect(mocks.updates).toHaveLength(1);
    expect(keys).toMatchObject(winner);
  });
});

describe("vapidSubject", () => {
  it("is the instance's https origin", async () => {
    const { vapidSubject } = await import("@/lib/push/vapid");
    expect(vapidSubject("https://menara.example.com/")).toBe(
      "https://menara.example.com"
    );
    expect(vapidSubject("https://menara.example.com:8443/app")).toBe(
      "https://menara.example.com:8443"
    );
  });

  it("names a plain-http development host under https", async () => {
    const { vapidSubject } = await import("@/lib/push/vapid");
    expect(vapidSubject("http://localhost:5173")).toBe(
      "https://localhost:5173"
    );
  });
});

import { beforeEach, describe, expect, it, vi } from "vitest";

// Push on this browser (web/push-device.ts) against a fake browser: the
// PushManager, Notification and ServiceWorkerRegistration below. Nothing
// reaches a real push service; the API wrappers are mocked.

const api = vi.hoisted(() => ({
  saved: [] as unknown[],
  modes: [] as string[],
  removed: [] as string[],
  failSave: false,
  /** The server answers 409 pushEndpointTaken (another account's endpoint). */
  taken: false,
}));
vi.mock("@/web/api/notifications", async () => {
  const { ApiError } = await import("@/web/api/client");
  return {
    saveDeviceSubscription: async (
      json: unknown,
      mode: "enable" | "refresh" = "enable"
    ) => {
      api.modes.push(mode);
      if (api.failSave) throw new Error("refused");
      if (api.taken) {
        throw new ApiError(409, "taken", "pushEndpointTaken");
      }
      api.saved.push(json);
      return { success: true };
    },
    removeDeviceSubscription: async (endpoint: string) => {
      api.removed.push(endpoint);
      return { removed: true };
    },
  };
});

const {
  forgetDevicePush,
  devicePushSupport,
  readDevicePushState,
  enableDevicePush,
  disableDevicePush,
  syncDevicePush,
  unsubscribeIfOwner,
} = await import("@/web/push-device");

// A real-looking VAPID public key: 65 bytes, base64url.
const SERVER_KEY = Buffer.alloc(65, 7).toString("base64url");
const OTHER_KEY = Buffer.alloc(65, 9).toString("base64url");

const ME = "user-a";
const OTHER = "user-b";
const KEY = "menara:push-endpoint";

/** What the app remembered for this browser: whose endpoint it is. */
function remember(endpoint: string, userId: string | null = ME) {
  fake.storage.items.set(
    KEY,
    userId === null ? endpoint : JSON.stringify({ endpoint, userId })
  );
}

function keyBytes(key: string): ArrayBuffer {
  const bytes = Buffer.from(key, "base64url");
  return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.length);
}

class FakeSubscription {
  unsubscribed = false;
  constructor(
    readonly endpoint: string,
    readonly options: { applicationServerKey: ArrayBuffer | null }
  ) {}
  toJSON() {
    return {
      endpoint: this.endpoint,
      expirationTime: null,
      keys: { p256dh: "p256dh-of-device", auth: "auth-of-device" },
    };
  }
  async unsubscribe() {
    this.unsubscribed = true;
    fake.subscription = null;
    return true;
  }
}

const fake = {
  subscription: null as FakeSubscription | null,
  subscribeCalls: [] as { userVisibleOnly: boolean; key: Uint8Array }[],
  permission: "default" as NotificationPermission,
  answer: "granted" as NotificationPermission,
  registration: true,
  standalone: false,
  userAgent: "Mozilla/5.0 (X11; Linux x86_64) Firefox/140.0",
  maxTouchPoints: 0,
  storage: memoryStorage(),
};

/** localStorage stand-in. */
function memoryStorage() {
  const items = new Map<string, string>();
  return {
    items,
    getItem: (key: string) => items.get(key) ?? null,
    setItem: (key: string, value: string) => {
      items.set(key, value);
    },
    removeItem: (key: string) => {
      items.delete(key);
    },
  };
}

let seq = 0;
const pushManager = {
  getSubscription: async () => fake.subscription,
  subscribe: async (opts: {
    userVisibleOnly: boolean;
    applicationServerKey: Uint8Array;
  }) => {
    fake.subscribeCalls.push({
      userVisibleOnly: opts.userVisibleOnly,
      key: opts.applicationServerKey,
    });
    seq += 1;
    const key = opts.applicationServerKey;
    fake.subscription = new FakeSubscription(
      `https://fcm.googleapis.com/fcm/send/device-${seq}`,
      {
        applicationServerKey: key.buffer.slice(
          key.byteOffset,
          key.byteOffset + key.byteLength
        ) as ArrayBuffer,
      }
    );
    return fake.subscription;
  },
};

function env(overrides: Record<string, unknown> = {}) {
  const registration = { pushManager };
  return {
    navigator: {
      userAgent: fake.userAgent,
      maxTouchPoints: fake.maxTouchPoints,
      standalone: fake.standalone,
      serviceWorker: {
        getRegistration: async () =>
          fake.registration ? registration : undefined,
        register: async () => registration,
        ready: Promise.resolve(registration),
      },
    },
    PushManager: {},
    Notification: {
      get permission() {
        return fake.permission;
      },
      requestPermission: async () => {
        fake.permission = fake.answer;
        return fake.answer;
      },
    },
    matchMedia: (query: string) => ({
      matches: query === "(display-mode: standalone)" && fake.standalone,
    }),
    storage: fake.storage,
    ...overrides,
  } as never;
}

beforeEach(() => {
  api.saved = [];
  api.modes = [];
  api.removed = [];
  api.failSave = false;
  api.taken = false;
  fake.subscription = null;
  fake.subscribeCalls = [];
  fake.permission = "default";
  fake.answer = "granted";
  fake.registration = true;
  fake.standalone = false;
  fake.userAgent = "Mozilla/5.0 (X11; Linux x86_64) Firefox/140.0";
  fake.maxTouchPoints = 0;
  fake.storage = memoryStorage();
});

describe("devicePushSupport", () => {
  it("is unsupported without service workers or the Push API", () => {
    expect(devicePushSupport(env({ PushManager: undefined }))).toBe(
      "unsupported"
    );
    expect(
      devicePushSupport(
        env({ navigator: { userAgent: fake.userAgent, maxTouchPoints: 0 } })
      )
    ).toBe("unsupported");
    expect(devicePushSupport(env({ Notification: undefined }))).toBe(
      "unsupported"
    );
  });

  it("asks iOS Safari to install first, on iPhone and on iPadOS", () => {
    fake.userAgent =
      "Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) Version/18.1 Mobile/15E148 Safari/604.1";
    // Before installing, iOS Safari has no Push API at all.
    expect(devicePushSupport(env({ PushManager: undefined }))).toBe(
      "ios-install"
    );
    fake.userAgent =
      "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Version/18.1 Safari/605.1.15";
    fake.maxTouchPoints = 5;
    expect(devicePushSupport(env())).toBe("ios-install");
    fake.standalone = true;
    expect(devicePushSupport(env())).toBe("supported");
  });

  it("is supported in a desktop browser", () => {
    expect(devicePushSupport(env())).toBe("supported");
  });
});

describe("readDevicePushState", () => {
  it("reports denied, not subscribed and subscribed", async () => {
    fake.permission = "denied";
    expect(await readDevicePushState(ME, env())).toBe("denied");
    fake.permission = "default";
    expect(await readDevicePushState(ME, env())).toBe("off");
    fake.permission = "granted";
    expect(await readDevicePushState(ME, env())).toBe("off");
    await pushManager.subscribe({
      userVisibleOnly: true,
      applicationServerKey: new Uint8Array(keyBytes(SERVER_KEY)),
    });
    remember(fake.subscription?.endpoint ?? "");
    expect(await readDevicePushState(ME, env())).toBe("on");
    expect(await readDevicePushState(ME, env({ PushManager: undefined }))).toBe(
      "unsupported"
    );
  });
});

describe("enableDevicePush", () => {
  it("is the explicit enable: the one save that may move an endpoint", async () => {
    fake.permission = "granted";
    await enableDevicePush(async () => SERVER_KEY, ME, env());
    expect(api.modes).toEqual(["enable"]);
  });

  it("asks for permission, subscribes with the server's key and stores the subscription", async () => {
    expect(await enableDevicePush(async () => SERVER_KEY, ME, env())).toBe(
      "on"
    );
    expect(fake.subscribeCalls).toHaveLength(1);
    expect(fake.subscribeCalls[0]?.userVisibleOnly).toBe(true);
    expect(
      Buffer.from(fake.subscribeCalls[0]?.key ?? []).toString("base64url")
    ).toBe(SERVER_KEY);
    expect(api.saved).toEqual([fake.subscription?.toJSON()]);
  });

  it("asks for permission before fetching the key, while the click still counts", async () => {
    const getKey = vi.fn(async () => {
      expect(fake.permission).toBe("granted");
      return SERVER_KEY;
    });
    expect(await enableDevicePush(getKey, ME, env())).toBe("on");
    expect(getKey).toHaveBeenCalledOnce();
  });

  it("stops at a refused or dismissed permission", async () => {
    fake.answer = "denied";
    expect(await enableDevicePush(async () => SERVER_KEY, ME, env())).toBe(
      "denied"
    );
    fake.permission = "default";
    fake.answer = "default";
    expect(await enableDevicePush(async () => SERVER_KEY, ME, env())).toBe(
      "off"
    );
    expect(fake.subscribeCalls).toEqual([]);
    expect(api.saved).toEqual([]);
  });

  it("drops the browser subscription when the server refuses it", async () => {
    api.failSave = true;
    await expect(
      enableDevicePush(async () => SERVER_KEY, ME, env())
    ).rejects.toThrow("refused");
    expect(fake.subscription).toBeNull();
  });
});

describe("disableDevicePush", () => {
  it("unsubscribes the browser and removes the endpoint on the server", async () => {
    fake.permission = "granted";
    await enableDevicePush(async () => SERVER_KEY, ME, env());
    const sub = fake.subscription;
    expect(await disableDevicePush(ME, env())).toBe("off");
    expect(sub?.unsubscribed).toBe(true);
    expect(api.removed).toEqual([sub?.endpoint]);
  });
});

describe("syncDevicePush", () => {
  const getKey = vi.fn(async () => SERVER_KEY);
  beforeEach(() => getKey.mockClear());

  it("does nothing without permission or a subscription", async () => {
    expect(await syncDevicePush(ME, getKey, env())).toBe("none");
    fake.permission = "granted";
    expect(await syncDevicePush(ME, getKey, env())).toBe("none");
    fake.registration = false;
    expect(await syncDevicePush(ME, getKey, env())).toBe("none");
    expect(api.saved).toEqual([]);
    expect(getKey).not.toHaveBeenCalled();
  });

  it("re-sends an existing subscription made with the server's key", async () => {
    fake.permission = "granted";
    fake.subscription = new FakeSubscription(
      "https://fcm.googleapis.com/fcm/send/kept",
      { applicationServerKey: keyBytes(SERVER_KEY) }
    );
    remember(fake.subscription.endpoint);
    expect(await syncDevicePush(ME, getKey, env())).toBe("resent");
    expect(api.saved).toEqual([fake.subscription.toJSON()]);
    expect(fake.subscribeCalls).toEqual([]);
  });

  it("only refreshes: it never asks the server to move an endpoint", async () => {
    fake.permission = "granted";
    fake.subscription = new FakeSubscription(
      "https://fcm.googleapis.com/fcm/send/kept",
      { applicationServerKey: keyBytes(SERVER_KEY) }
    );
    remember(fake.subscription.endpoint);
    await syncDevicePush(ME, getKey, env());
    const old = new FakeSubscription(
      "https://fcm.googleapis.com/fcm/send/old",
      { applicationServerKey: keyBytes(OTHER_KEY) }
    );
    fake.subscription = old;
    await syncDevicePush(ME, getKey, env());
    expect(api.modes).toEqual(["refresh", "refresh", "refresh"]);
  });

  it("leaves another account's subscription alone when the server says it is taken", async () => {
    fake.permission = "granted";
    const theirs = new FakeSubscription(
      "https://fcm.googleapis.com/fcm/send/theirs",
      { applicationServerKey: keyBytes(SERVER_KEY) }
    );
    fake.subscription = theirs;
    remember(theirs.endpoint);
    api.taken = true;
    expect(await syncDevicePush(ME, getKey, env())).toBe("none");
    expect(theirs.unsubscribed).toBe(false);
    expect(fake.storage.items.get(KEY)).toBe(
      JSON.stringify({ endpoint: theirs.endpoint, userId: ME })
    );
    expect(api.removed).toEqual([]);
  });

  it("renews a subscription made with another key", async () => {
    fake.permission = "granted";
    const old = new FakeSubscription(
      "https://fcm.googleapis.com/fcm/send/old",
      { applicationServerKey: keyBytes(OTHER_KEY) }
    );
    fake.subscription = old;
    remember(old.endpoint);
    expect(await syncDevicePush(ME, getKey, env())).toBe("renewed");
    expect(old.unsubscribed).toBe(true);
    expect(fake.subscribeCalls).toHaveLength(1);
    // The old one is refreshed first (is it the caller's?), then replaced.
    expect(api.saved).toEqual([old.toJSON(), fake.subscription?.toJSON()]);
    expect(api.removed).toEqual([old.endpoint]);
  });

  it("does not renew another account's subscription made with another key", async () => {
    fake.permission = "granted";
    const theirs = new FakeSubscription(
      "https://fcm.googleapis.com/fcm/send/theirs-old",
      { applicationServerKey: keyBytes(OTHER_KEY) }
    );
    fake.subscription = theirs;
    remember(theirs.endpoint);
    api.taken = true;
    expect(await syncDevicePush(ME, getKey, env())).toBe("none");
    expect(theirs.unsubscribed).toBe(false);
    expect(fake.subscribeCalls).toEqual([]);
    expect(api.removed).toEqual([]);
  });
});

describe("this browser's endpoint is remembered", () => {
  it("from enable until disable", async () => {
    await enableDevicePush(async () => SERVER_KEY, ME, env());
    const endpoint = fake.subscription?.endpoint;
    expect([...fake.storage.items.values()]).toEqual([
      JSON.stringify({ endpoint, userId: ME }),
    ]);
    await disableDevicePush(ME, env());
    expect(fake.storage.items.size).toBe(0);
  });
});

describe("syncDevicePush when permission was revoked", () => {
  const getKey = vi.fn(async () => SERVER_KEY);

  it("drops the browser subscription and the server row", async () => {
    await enableDevicePush(async () => SERVER_KEY, ME, env());
    const sub = fake.subscription;
    fake.permission = "denied";
    expect(await syncDevicePush(ME, getKey, env())).toBe("forgotten");
    expect(sub?.unsubscribed).toBe(true);
    expect(api.removed).toEqual([sub?.endpoint]);
    expect(fake.storage.items.size).toBe(0);
    expect(getKey).not.toHaveBeenCalled();
  });

  it("forgets the remembered endpoint when the browser already dropped it", async () => {
    await enableDevicePush(async () => SERVER_KEY, ME, env());
    const endpoint = fake.subscription?.endpoint;
    fake.subscription = null;
    fake.permission = "denied";
    expect(await syncDevicePush(ME, getKey, env())).toBe("forgotten");
    expect(api.removed).toEqual([endpoint]);
  });

  it("does nothing when nothing was ever enabled here", async () => {
    fake.permission = "denied";
    expect(await syncDevicePush(ME, getKey, env())).toBe("none");
    expect(api.removed).toEqual([]);
  });
});

describe("forgetDevicePush (before sign-out)", () => {
  it("unsubscribes the browser and deletes the server row", async () => {
    await enableDevicePush(async () => SERVER_KEY, ME, env());
    const sub = fake.subscription;
    await forgetDevicePush(ME, env());
    expect(sub?.unsubscribed).toBe(true);
    expect(api.removed).toEqual([sub?.endpoint]);
    expect(fake.storage.items.size).toBe(0);
  });

  it("uses the remembered endpoint where push is unsupported now", async () => {
    await enableDevicePush(async () => SERVER_KEY, ME, env());
    const endpoint = fake.subscription?.endpoint;
    await forgetDevicePush(ME, env({ PushManager: undefined }));
    expect(api.removed).toEqual([endpoint]);
  });

  it("is a no-op without a subscription", async () => {
    await forgetDevicePush(ME, env());
    expect(api.removed).toEqual([]);
  });
});

describe("one browser profile, two accounts", () => {
  const getKey = vi.fn(async () => SERVER_KEY);
  beforeEach(() => {
    getKey.mockClear();
    fake.permission = "granted";
    fake.subscription = new FakeSubscription(
      "https://fcm.googleapis.com/fcm/send/a-device",
      { applicationServerKey: keyBytes(SERVER_KEY) }
    );
  });

  it("does not register the device for an account that did not enable it", async () => {
    remember(fake.subscription?.endpoint ?? "", ME);
    expect(await syncDevicePush(OTHER, getKey, env())).toBe("none");
    expect(api.modes).toEqual([]);
    expect(fake.subscription?.unsubscribed).toBe(false);
    expect(getKey).not.toHaveBeenCalled();
  });

  it("refreshes for the account that enabled it", async () => {
    remember(fake.subscription?.endpoint ?? "", ME);
    expect(await syncDevicePush(ME, getKey, env())).toBe("resent");
    expect(api.modes).toEqual(["refresh"]);
  });

  it("treats the old string format as having no owner", async () => {
    remember(fake.subscription?.endpoint ?? "", null);
    expect(await syncDevicePush(ME, getKey, env())).toBe("none");
    expect(api.modes).toEqual([]);
    expect(await readDevicePushState(ME, env())).toBe("off");
  });

  it("keeps today's behavior when storage is unavailable", async () => {
    const noStorage = env({ storage: undefined });
    expect(await readDevicePushState(ME, noStorage)).toBe("on");
    expect(await syncDevicePush(ME, getKey, noStorage)).toBe("resent");
  });

  it("shows off to the other account, on to the owner", async () => {
    remember(fake.subscription?.endpoint ?? "", ME);
    expect(await readDevicePushState(OTHER, env())).toBe("off");
    expect(await readDevicePushState(ME, env())).toBe("on");
  });

  it("moves the device to the account that clicks Enable", async () => {
    remember(fake.subscription?.endpoint ?? "", ME);
    expect(await enableDevicePush(async () => SERVER_KEY, OTHER, env())).toBe(
      "on"
    );
    expect(api.modes).toEqual(["enable"]);
    expect(fake.storage.items.get(KEY)).toBe(
      JSON.stringify({
        endpoint: fake.subscription?.endpoint,
        userId: OTHER,
      })
    );
  });

  it("does not let the other account's Disable drop the owner's subscription", async () => {
    const theirs = fake.subscription;
    remember(theirs?.endpoint ?? "", ME);
    await disableDevicePush(OTHER, env());
    expect(theirs?.unsubscribed).toBe(false);
    expect(api.removed).toEqual([]);
    expect(fake.storage.items.get(KEY)).toBe(
      JSON.stringify({ endpoint: theirs?.endpoint, userId: ME })
    );
  });

  it("unsubscribes a given subscription only for its owner", async () => {
    const sub = fake.subscription;
    remember(sub?.endpoint ?? "", ME);
    await unsubscribeIfOwner(OTHER, sub as never, env());
    expect(sub?.unsubscribed).toBe(false);
    await unsubscribeIfOwner(ME, sub as never, env());
    expect(sub?.unsubscribed).toBe(true);
  });
});

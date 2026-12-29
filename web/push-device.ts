import { ApiError } from "@/web/api/client";
import {
  removeDeviceSubscription,
  saveDeviceSubscription,
} from "@/web/api/notifications";

// Web Push on this browser: whether it can receive pushes, its permission and
// subscription, turning push on and off, and keeping the server's copy of the
// subscription current. The browser APIs come in through `env` (the real
// window by default) so tests can hand in a fake PushManager.
//
// public/sw.js has no `pushsubscriptionchange` handler: the browser may
// renew a subscription on its own, so every app load re-sends the current
// one (an idempotent upsert), and renews one made with a VAPID key the
// server no longer uses.

type Registration = {
  pushManager: {
    getSubscription(): Promise<BrowserSubscription | null>;
    subscribe(options: {
      userVisibleOnly: boolean;
      applicationServerKey: Uint8Array<ArrayBuffer>;
    }): Promise<BrowserSubscription>;
  };
};

type BrowserSubscription = {
  readonly endpoint: string;
  readonly options: { readonly applicationServerKey: ArrayBuffer | null };
  toJSON(): PushSubscriptionJSON;
  unsubscribe(): Promise<boolean>;
};

export type PushEnv = {
  navigator: {
    userAgent: string;
    maxTouchPoints?: number;
    /** iOS Safari: true when opened from the Home Screen. */
    standalone?: boolean;
    serviceWorker?: {
      getRegistration(scope?: string): Promise<Registration | undefined>;
      register(url: string, options?: { scope: string }): Promise<Registration>;
    };
  };
  PushManager?: unknown;
  Notification?: {
    readonly permission: NotificationPermission;
    requestPermission(): Promise<NotificationPermission>;
  };
  matchMedia?: (query: string) => { matches: boolean };
  /** Remembers this browser's endpoint (localStorage). */
  storage?: Pick<Storage, "getItem" | "setItem" | "removeItem">;
};

function browserStorage(): PushEnv["storage"] {
  try {
    return globalThis.localStorage ?? undefined;
  } catch {
    // Storage disabled for this site.
    return undefined;
  }
}

function browserEnv(): PushEnv {
  const g = globalThis as unknown as Partial<PushEnv> & {
    navigator: PushEnv["navigator"];
  };
  return {
    navigator: g.navigator,
    PushManager: g.PushManager,
    Notification: g.Notification,
    matchMedia:
      typeof g.matchMedia === "function" ? g.matchMedia.bind(g) : undefined,
    storage: browserStorage(),
  };
}

// The endpoint this browser last stored on the server, and the account that
// stored it. A browser may drop its subscription on its own (permission
// revoked, site data cleared) and then no longer tells the endpoint; this
// copy lets the app still delete the server's row. The owner keeps a second
// account on the same browser profile from registering, or switching off,
// a device it never enabled.
const ENDPOINT_KEY = "menara:push-endpoint";

type Remembered = { endpoint: string; userId: string | null };

function remembered(env: PushEnv): Remembered | null {
  try {
    const raw = env.storage?.getItem(ENDPOINT_KEY);
    if (!raw) return null;
    try {
      const value: unknown = JSON.parse(raw);
      if (
        value &&
        typeof value === "object" &&
        typeof (value as Remembered).endpoint === "string"
      ) {
        const { endpoint, userId } = value as Remembered;
        return { endpoint, userId: typeof userId === "string" ? userId : null };
      }
    } catch {
      // The old format: the bare endpoint, no owner.
    }
    return { endpoint: raw, userId: null };
  } catch {
    return null;
  }
}

function remember(
  env: PushEnv,
  entry: { endpoint: string; userId: string } | null
): void {
  try {
    if (entry) env.storage?.setItem(ENDPOINT_KEY, JSON.stringify(entry));
    else env.storage?.removeItem(ENDPOINT_KEY);
  } catch {
    // Storage disabled: the server row then ends with the session.
  }
}

/**
 * Whether this browser's subscription is `userId`'s to touch: the account
 * that enabled it. Without usable storage nothing says otherwise, so it is.
 */
function ownedBy(env: PushEnv, userId: string): boolean {
  if (!env.storage) return true;
  try {
    env.storage.getItem(ENDPOINT_KEY);
  } catch {
    return true;
  }
  return remembered(env)?.userId === userId;
}

/**
 * `enable` (a click on Enable) may take the endpoint over from another
 * account signed in on this browser profile; `refresh` (app load) only
 * updates the caller's own row.
 */
type SaveMode = "enable" | "refresh";

async function save(
  env: PushEnv,
  userId: string,
  subscription: BrowserSubscription,
  mode: SaveMode
): Promise<void> {
  await saveDeviceSubscription(subscription.toJSON() as never, mode);
  remember(env, { endpoint: subscription.endpoint, userId });
}

/** The server kept the endpoint with the account that owns it. */
function isTaken(error: unknown): boolean {
  return error instanceof ApiError && error.code === "pushEndpointTaken";
}

export type DevicePushSupport = "supported" | "unsupported" | "ios-install";
/** What "This device" shows. `off`: can subscribe, is not subscribed. */
export type DevicePushState =
  "unsupported" | "ios-install" | "denied" | "off" | "on";

/**
 * iPhone, iPod and iPad, including iPadOS, which reports itself as a Mac but
 * has a touch screen.
 */
function isIos(nav: PushEnv["navigator"]): boolean {
  return (
    /iPad|iPhone|iPod/.test(nav.userAgent) ||
    (/Macintosh/.test(nav.userAgent) && (nav.maxTouchPoints ?? 0) > 1)
  );
}

function isStandalone(env: PushEnv): boolean {
  return (
    env.navigator.standalone === true ||
    env.matchMedia?.("(display-mode: standalone)").matches === true
  );
}

/**
 * Whether this browser can receive pushes. iOS and iPadOS deliver Web Push
 * only to a web app added to the Home Screen (16.4+), so there the answer
 * before installing is "install first", not "unsupported".
 */
export function devicePushSupport(
  env: PushEnv = browserEnv()
): DevicePushSupport {
  if (isIos(env.navigator) && !isStandalone(env)) return "ios-install";
  if (!env.navigator.serviceWorker || !env.PushManager || !env.Notification) {
    return "unsupported";
  }
  return "supported";
}

async function existingRegistration(
  env: PushEnv
): Promise<Registration | undefined> {
  return env.navigator.serviceWorker?.getRegistration("/");
}

/** The subscription this browser holds now, if any. */
export async function currentDeviceSubscription(
  env: PushEnv = browserEnv()
): Promise<BrowserSubscription | null> {
  if (devicePushSupport(env) !== "supported") return null;
  const registration = await existingRegistration(env);
  return (await registration?.pushManager.getSubscription()) ?? null;
}

/** `on` only for the account that enabled this browser's subscription. */
export async function readDevicePushState(
  userId: string,
  env: PushEnv = browserEnv()
): Promise<DevicePushState> {
  const support = devicePushSupport(env);
  if (support !== "supported") return support;
  if (env.Notification?.permission === "denied") return "denied";
  if (!ownedBy(env, userId)) return "off";
  return (await currentDeviceSubscription(env)) ? "on" : "off";
}

/** A base64url VAPID public key as the bytes PushManager.subscribe takes. */
function keyBytes(key: string): Uint8Array<ArrayBuffer> {
  const base64 = key.replace(/-/g, "+").replace(/_/g, "/");
  const binary = atob(base64 + "=".repeat((4 - (base64.length % 4)) % 4));
  const bytes = new Uint8Array(new ArrayBuffer(binary.length));
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

function sameKey(a: ArrayBuffer, b: Uint8Array): boolean {
  const left = new Uint8Array(a);
  return left.length === b.length && left.every((byte, i) => byte === b[i]);
}

async function subscribeAndSave(
  env: PushEnv,
  userId: string,
  registration: Registration,
  applicationServerKey: Uint8Array<ArrayBuffer>,
  mode: SaveMode
): Promise<void> {
  const subscription = await registration.pushManager.subscribe({
    userVisibleOnly: true,
    applicationServerKey,
  });
  try {
    await save(env, userId, subscription, mode);
  } catch (error) {
    // A subscription the server refused would never get a push: drop it so
    // the page shows push as off.
    await subscription.unsubscribe().catch(() => false);
    throw error;
  }
}

// Set once the bell's offer to turn push on was answered with "Not now", or
// push was turned off on purpose: this browser is not asked again.
const OFFER_DISMISSED_KEY = "menara:push-offer-dismissed";

/** Without usable storage "Not now" could not last, so nothing is offered. */
export function pushOfferDismissed(): boolean {
  const storage = browserStorage();
  return !storage || storage.getItem(OFFER_DISMISSED_KEY) !== null;
}

export function setPushOfferDismissed(dismissed: boolean): void {
  try {
    if (dismissed) browserStorage()?.setItem(OFFER_DISMISSED_KEY, "1");
    else browserStorage()?.removeItem(OFFER_DISMISSED_KEY);
  } catch {
    // Storage full: the offer may show again.
  }
}

/**
 * Turns push on in this browser: asks for permission (a click must lead
 * here), subscribes with the server's VAPID key and stores the subscription.
 * The key is fetched after the prompt: a browser shows the prompt only
 * shortly after the click, which a slow request would use up.
 * Resolves with the new state; a dismissed prompt leaves it `off`.
 */
export async function enableDevicePush(
  getPublicKey: () => Promise<string>,
  userId: string,
  env: PushEnv = browserEnv()
): Promise<DevicePushState> {
  const support = devicePushSupport(env);
  if (support !== "supported") return support;
  const permission = await env.Notification?.requestPermission();
  if (permission === "denied") return "denied";
  if (permission !== "granted") return "off";
  const container = env.navigator.serviceWorker;
  if (!container) return "unsupported";
  // web/pwa.ts registers the worker after load; register it here if that
  // has not happened (yet, or because it failed).
  const registration =
    (await existingRegistration(env)) ??
    (await container.register("/sw.js", { scope: "/" }));
  await subscribeAndSave(
    env,
    userId,
    registration,
    keyBytes(await getPublicKey()),
    "enable"
  );
  return "on";
}

/**
 * Unsubscribes `subscription` in the browser, but only when `userId` enabled
 * it: another account's subscription on this browser stays.
 */
export async function unsubscribeIfOwner(
  userId: string,
  subscription: BrowserSubscription,
  env: PushEnv = browserEnv()
): Promise<void> {
  if (ownedBy(env, userId)) await subscription.unsubscribe();
}

/**
 * Drops this browser's subscription, in the browser and on the server (the
 * endpoint the browser holds, else the one remembered here). Used by
 * Disable, by sign-out, and on load once permission was revoked. A
 * subscription another account enabled is left alone.
 */
export async function forgetDevicePush(
  userId: string,
  env: PushEnv = browserEnv()
): Promise<void> {
  if (!ownedBy(env, userId)) return;
  const subscription = await currentDeviceSubscription(env).catch(() => null);
  const endpoint = subscription?.endpoint ?? remembered(env)?.endpoint;
  if (subscription) await subscription.unsubscribe();
  if (endpoint) await removeDeviceSubscription(endpoint);
  remember(env, null);
}

/** Turns push off in this browser and forgets the subscription on the server. */
export async function disableDevicePush(
  userId: string,
  env: PushEnv = browserEnv()
): Promise<DevicePushState> {
  await forgetDevicePush(userId, env);
  return readDevicePushState(userId, env);
}

/**
 * On app load: when push is allowed and this browser holds a subscription
 * that `userId` enabled, send it to the server again (it may have been renewed by the browser, and
 * the upsert ties it to the current sign-in session). Only a refresh: an
 * endpoint another account owns stays with it (the server answers 409
 * pushEndpointTaken, ignored here, and the browser keeps its subscription);
 * moving it takes a click on Enable. One made with a different VAPID key
 * than the server's current one is replaced. Asks for the key only when
 * there is a subscription to check. Once permission was revoked, the
 * subscription is forgotten on both sides.
 */
export async function syncDevicePush(
  userId: string,
  getPublicKey: () => Promise<string>,
  env: PushEnv = browserEnv()
): Promise<"none" | "resent" | "renewed" | "forgotten"> {
  // A subscription another account enabled is not this account's to
  // register, renew or drop.
  if (!ownedBy(env, userId)) return "none";
  const permission = env.Notification?.permission;
  if (permission === "denied") {
    const known =
      remembered(env)?.endpoint ??
      (await currentDeviceSubscription(env).catch(() => null))?.endpoint;
    if (!known) return "none";
    await forgetDevicePush(userId, env);
    return "forgotten";
  }
  if (permission !== "granted") return "none";
  const registration =
    devicePushSupport(env) === "supported"
      ? await existingRegistration(env)
      : undefined;
  const subscription = await registration?.pushManager.getSubscription();
  if (!registration || !subscription) return "none";

  const key = keyBytes(await getPublicKey());
  // First, and also before a renewal: the refresh tells whether the
  // subscription is the caller's to touch at all.
  try {
    await save(env, userId, subscription, "refresh");
  } catch (error) {
    if (isTaken(error)) return "none";
    throw error;
  }
  const used = subscription.options.applicationServerKey;
  if (used && !sameKey(used, key)) {
    const { endpoint } = subscription;
    await subscription.unsubscribe();
    await removeDeviceSubscription(endpoint).catch(() => undefined);
    await subscribeAndSave(env, userId, registration, key, "refresh");
    return "renewed";
  }
  return "resent";
}

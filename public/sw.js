// Menara's service worker: shows Web Push notifications and opens the item a
// notification points at. Nothing else: no fetch handler, so no offline
// caching; every request goes to the network as if this file did not exist.
//
// Plain JS served as-is from the site root (no build step), registered by
// web/pwa.ts. tests/service-worker.test.ts runs it against a fake `self`.
//
// The push payload (lib/notifications/push-job.ts) is JSON:
//   { title, body, href, tag }
// already localized for the recipient. `tag` groups pushes about the same
// item, so a newer one replaces the older in the tray (and still alerts).
//
// pushsubscriptionchange is not handled: the app re-registers this device's
// subscription when it next loads.

const ICON = "/brand/pwa/192.png";
const BADGE = "/brand/pwa/badge.png";

// A new version takes over at once: with nothing cached there is no old
// state to keep consistent, and a controlled page can be navigated on click.
self.addEventListener("install", () => {
  self.skipWaiting();
});

self.addEventListener("activate", (event) => {
  event.waitUntil(self.clients.claim());
});

/** The payload as { title, body, href, tag }, whatever arrived. */
function readPush(data) {
  const fallback = {
    title: self.location.host,
    body: "",
    href: "/",
    tag: "",
  };
  if (!data) return fallback;
  let message;
  try {
    message = data.json();
  } catch {
    const text = data.text();
    return text ? { ...fallback, title: text } : fallback;
  }
  if (!message || typeof message !== "object") return fallback;
  const text = (value, otherwise) =>
    typeof value === "string" && value ? value : otherwise;
  return {
    title: text(message.title, fallback.title),
    body: text(message.body, ""),
    href: text(message.href, "/"),
    tag: text(message.tag, ""),
  };
}

self.addEventListener("push", (event) => {
  const { title, body, href, tag } = readPush(event.data);
  const options = {
    body,
    ...(tag ? { tag, renotify: true } : {}),
    data: { href },
    icon: ICON,
    badge: BADGE,
  };
  event.waitUntil(self.registration.showNotification(title, options));
});

/** The notification's target on this origin; anything else opens the root. */
function targetUrl(href) {
  const origin = self.location.origin;
  try {
    const url = new URL(href || "/", origin);
    if (url.origin === origin) return url;
  } catch {
    // Not a URL: fall through to the root.
  }
  return new URL("/", origin);
}

async function openTarget(url) {
  const windows = await self.clients.matchAll({
    type: "window",
    includeUncontrolled: true,
  });
  const ours = windows.filter(
    (client) => new URL(client.url).origin === url.origin
  );
  const client = ours.find((c) => c.focused) ?? ours[0];
  if (client) {
    // Focus while the click still counts as a user gesture; a refusal (no
    // activation left, the window closing) must not cost the navigation.
    try {
      await client.focus();
    } catch {
      // Route it anyway.
    }
    // In-app routing first (web/pwa.ts): no reload, so unsaved state on the
    // page survives.
    try {
      client.postMessage({
        type: "menara:navigate",
        href: url.pathname + url.search + url.hash,
      });
      return;
    } catch {
      // Can't be posted to: load the page instead.
    }
    try {
      // Only a window this worker controls can be navigated.
      if (typeof client.navigate === "function") {
        await client.navigate(url.href);
        return;
      }
    } catch {
      // Not controlled (opened before this worker activated).
    }
  }
  await self.clients.openWindow(url.href);
}

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const url = targetUrl(event.notification.data?.href);
  event.waitUntil(openTarget(url));
});

/**
 * Registers the push service worker (public/sw.js) once the page has loaded,
 * so it never competes with the first render. Where service workers are
 * unsupported (an insecure origin, an old browser) the app simply has no
 * push. Also follows the worker's request to open a notification's item in
 * a window it could not navigate itself.
 */

type Target = Pick<Window, "navigator" | "document" | "addEventListener">;

const NAVIGATE = "menara:navigate";

/**
 * A same-origin path: one leading slash, never `//host` or `/\host` (which
 * browsers read as protocol-relative too).
 */
const isAppPath = (href: unknown): href is string =>
  typeof href === "string" && /^\/(?![/\\])/.test(href);

export function registerServiceWorker(
  navigate: (href: string) => void,
  target: Target = window
): void {
  const container = target.navigator.serviceWorker;
  if (!container) return;

  container.addEventListener("message", (event: MessageEvent) => {
    const data: unknown = event.data;
    if (
      data &&
      typeof data === "object" &&
      "type" in data &&
      data.type === NAVIGATE &&
      "href" in data &&
      isAppPath(data.href)
    ) {
      navigate(data.href);
    }
  });

  const register = () => {
    container.register("/sw.js", { scope: "/" }).catch((error: unknown) => {
      console.warn("Service worker registration failed:", error);
    });
  };
  if (target.document.readyState === "complete") register();
  else target.addEventListener("load", register, { once: true });
}

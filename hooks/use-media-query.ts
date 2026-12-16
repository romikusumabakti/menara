import * as React from "react";

/**
 * Whether a CSS media query currently matches. Subscribes to `matchMedia`
 * through `useSyncExternalStore`; the server snapshot is `false`, so the first
 * client render of a hydrating page agrees with the server's.
 */
export function useMediaQuery(query: string): boolean {
  const subscribe = React.useCallback(
    (onChange: () => void) => {
      const mql = window.matchMedia(query);
      mql.addEventListener("change", onChange);
      return () => mql.removeEventListener("change", onChange);
    },
    [query]
  );
  return React.useSyncExternalStore(
    subscribe,
    () => window.matchMedia(query).matches,
    () => false
  );
}

/** Tailwind's `md` breakpoint, where the card layouts give way to bounded tables. */
export const MD_QUERY = "(min-width: 48rem)";

/** Whether the viewport is at least Tailwind's `md` wide. */
export function useFromMd(): boolean {
  return useMediaQuery(MD_QUERY);
}

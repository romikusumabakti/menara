import * as React from "react";
import { MD_QUERY, useMediaQuery } from "@/hooks/use-media-query";

// The page's own width, for the few layouts JavaScript has to pick. CSS reads
// the same box with the `@…/page:` container variants (PageContainer,
// components/page-container.tsx).

/** The open sidebar's width: a page is this much narrower than its window. */
const SIDEBAR_REM = 16;

/**
 * The page's width in rem, measured by one observer and read by every hook
 * below; `null` until PageContainer has measured it.
 */
export function createPageWidth() {
  let rem: number | null = null;
  const listeners = new Set<() => void>();
  const set = (px: number) => {
    // The root's computed font size, as container queries count a rem.
    const root = getComputedStyle(document.documentElement).fontSize;
    rem = px / (Number.parseFloat(root) || 16);
    for (const listener of listeners) listener();
  };
  return {
    get: () => rem,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    /** Measures `el` now and on every resize; returns the cleanup. */
    observe(el: HTMLElement) {
      set(el.getBoundingClientRect().width);
      const observer = new ResizeObserver(([entry]) => {
        if (entry) set(entry.contentRect.width);
      });
      observer.observe(el);
      return () => observer.disconnect();
    },
  };
}

export const PageWidthContext = React.createContext<ReturnType<
  typeof createPageWidth
> | null>(null);

/**
 * Whether the page is at least `rem` wide, as `@min-[<rem>rem]/page:` in CSS.
 * Outside the app shell there is no page to measure, so it asks the viewport,
 * at the width a window has when its page is `rem` wide beside the open
 * sidebar.
 */
export function useContainerMin(rem: number): boolean {
  const viewport = useMediaQuery(`(min-width: ${rem + SIDEBAR_REM}rem)`);
  const page = React.useContext(PageWidthContext);
  const read = () => {
    const width = page?.get() ?? null;
    return width === null ? null : width >= rem;
  };
  // A boolean, so a resize re-renders only when it crosses `rem`.
  const [fits, setFits] = React.useState(read);
  // Subscribed in a layout effect, which runs before PageContainer's own: its
  // first measure reaches a page mounted with it before the paint
  // (useSyncExternalStore subscribes only after it).
  // biome-ignore lint/correctness/useExhaustiveDependencies: `read` reads exactly these
  React.useLayoutEffect(() => {
    const update = () => setFits(read());
    update();
    return page?.subscribe(update);
  }, [page, rem]);
  return fits ?? viewport;
}

/**
 * The JavaScript side of `md:@lg/page:`, where the card layouts give way to
 * bounded tables: a page of 32rem, and never on a phone, whose page is as wide
 * as its window.
 */
export function useFromMd(): boolean {
  const viewport = useMediaQuery(MD_QUERY);
  const page = useContainerMin(32);
  return viewport && page;
}

import * as React from "react";
import { MD_QUERY, useMediaQuery } from "@/hooks/use-media-query";

// The page's own width, for the few layouts JavaScript has to pick. CSS reads
// the same box with the `@…/page:` container variants: the unpadded wrapper
// around the app shell's <main> (web/routes/$locale/_app/route.tsx).

/** The open sidebar's width: a page is this much narrower than its window. */
const SIDEBAR_REM = 16;

const findPage = () =>
  document.querySelector<HTMLElement>("[data-page-container]");

/** `rem` in px as container queries count it: the root's computed font size. */
function remToPx(rem: number): number {
  const root = getComputedStyle(document.documentElement).fontSize;
  return rem * (Number.parseFloat(root) || 16);
}

/**
 * Whether the page is at least `rem` wide, as `@min-[<rem>rem]/page:` in CSS.
 * Outside the app shell there is no page to measure, so it asks the viewport,
 * at the width a window has when its page is `rem` wide beside the open
 * sidebar.
 */
export function useContainerMin(rem: number): boolean {
  const viewport = useMediaQuery(`(min-width: ${rem + SIDEBAR_REM}rem)`);
  const container = React.useSyncExternalStore(
    subscribePage,
    // Rounded to a boolean, so a resize re-renders only when it crosses `rem`.
    () => {
      const page = findPage();
      if (!page) return null;
      return page.getBoundingClientRect().width >= remToPx(rem);
    },
    () => null
  );
  return container ?? viewport;
}

function subscribePage(onChange: () => void) {
  const page = findPage();
  if (!page || typeof ResizeObserver === "undefined") return () => {};
  const observer = new ResizeObserver(onChange);
  observer.observe(page);
  return () => observer.disconnect();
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

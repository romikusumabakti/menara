import { useLayoutEffect, useRef } from "react";

/**
 * Keeps the active tab visible in a tab strip that scrolls sideways, for pages
 * that can open on any tab from the URL. Put the returned ref on the scrolling
 * box around the tab list. Only the strip moves: scrollIntoView would also
 * scroll the page.
 *
 * An observer rather than one measurement: its first call comes before paint
 * but after the document has its text direction, and it calls again when the
 * web font or a late tab changes the list's width.
 */
export function useActiveTabInView<T extends HTMLElement>(active: string) {
  const ref = useRef<T>(null);
  // biome-ignore lint/correctness/useExhaustiveDependencies: a new active tab needs a new look.
  useLayoutEffect(() => {
    const strip = ref.current;
    const list = strip?.querySelector('[role="tablist"]');
    if (!strip || !list) return;
    const observer = new ResizeObserver(() => {
      const tab = list.querySelector('[role="tab"][aria-selected="true"]');
      if (!tab) return;
      const box = strip.getBoundingClientRect();
      const { left, right } = tab.getBoundingClientRect();
      if (left < box.left) strip.scrollLeft += left - box.left;
      else if (right > box.right) strip.scrollLeft += right - box.right;
    });
    observer.observe(strip);
    observer.observe(list);
    return () => observer.disconnect();
  }, [active]);
  return ref;
}

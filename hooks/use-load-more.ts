import * as React from "react";

type UseLoadMoreOptions = {
  hasNextPage: boolean;
  /** True while a page is in flight; no new request starts until it lands. */
  isFetching: boolean;
  /**
   * The last fetch failed. Nothing is observed until it clears (the caller
   * retries), or a fresh observer would repeat the failing request at once.
   */
  isError?: boolean;
  onLoadMore: () => void;
  /**
   * The scroll container the sentinel scrolls inside. `null`/unset watches the
   * viewport, which only works when the page itself scrolls.
   */
  root?: Element | null;
  /** How far ahead of the end the next page starts loading. */
  rootMargin?: string;
};

/**
 * Loads the next page of an infinite list when a sentinel element nears the
 * end of its scroll container. Attach the returned ref to an element placed
 * after the last loaded item.
 *
 * Each observer asks for at most one page and is rebuilt when a fetch settles, and a fresh observer
 * reports the sentinel's current position straight away — so a first page too
 * short to fill the container keeps loading until it fills or the list ends,
 * without the user having to scroll.
 */
export function useLoadMore({
  hasNextPage,
  isFetching,
  isError = false,
  onLoadMore,
  root = null,
  rootMargin = "600px",
}: UseLoadMoreOptions): React.RefCallback<HTMLElement> {
  const [sentinel, setSentinel] = React.useState<HTMLElement | null>(null);
  const loadMore = React.useEffectEvent(onLoadMore);

  React.useEffect(() => {
    if (!sentinel || !hasNextPage || isFetching || isError) return;
    let asked = false;
    const observer = new IntersectionObserver(
      (entries) => {
        if (asked || !entries.some((entry) => entry.isIntersecting)) return;
        asked = true;
        // One request per observer: the next observer starts once the fetch
        // settles (`isFetching` true -> false), so a sentinel that reports
        // again before the parent re-renders never asks twice.
        observer.disconnect();
        loadMore();
      },
      { root, rootMargin }
    );
    observer.observe(sentinel);
    return () => observer.disconnect();
  }, [sentinel, hasNextPage, isFetching, isError, root, rootMargin]);

  return setSentinel;
}

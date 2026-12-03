// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useLoadMore } from "@/hooks/use-load-more";

// The shared "load the next page" trigger: a sentinel element watched by an
// IntersectionObserver. happy-dom has no layout, so the observer is a stub the
// test drives by hand.

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

type Observer = {
  callback: IntersectionObserverCallback;
  options: IntersectionObserverInit | undefined;
  targets: Element[];
  disconnected: boolean;
};

let observers: Observer[] = [];
const OriginalObserver = globalThis.IntersectionObserver;

beforeEach(() => {
  observers = [];
  globalThis.IntersectionObserver = class {
    private entry: Observer;
    constructor(
      callback: IntersectionObserverCallback,
      options?: IntersectionObserverInit
    ) {
      this.entry = { callback, options, targets: [], disconnected: false };
      observers.push(this.entry);
    }
    observe(target: Element) {
      this.entry.targets.push(target);
    }
    unobserve() {}
    disconnect() {
      this.entry.disconnected = true;
    }
    takeRecords() {
      return [];
    }
  } as unknown as typeof IntersectionObserver;
});

afterEach(() => {
  globalThis.IntersectionObserver = OriginalObserver;
  act(() => root.unmount());
  container.remove();
});

/** Fires the live observer as if the sentinel scrolled into (or out of) range. */
function intersect(isIntersecting: boolean) {
  const live = observers.filter((o) => !o.disconnected);
  for (const o of live) {
    o.callback(
      o.targets.map(
        (target) => ({ isIntersecting, target }) as IntersectionObserverEntry
      ),
      {} as IntersectionObserver
    );
  }
}

let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;

function Probe(props: {
  hasNextPage: boolean;
  isFetching: boolean;
  onLoadMore: () => void;
  isError?: boolean;
  root?: Element | null;
}) {
  const ref = useLoadMore(props);
  return <div ref={ref} data-testid="sentinel" />;
}

async function render(props: React.ComponentProps<typeof Probe>) {
  await act(async () => root.render(<Probe {...props} />));
}

beforeEach(() => {
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

it("loads the next page when the sentinel comes into range", async () => {
  const onLoadMore = vi.fn();
  await render({ hasNextPage: true, isFetching: false, onLoadMore });
  const sentinel = container.querySelector('[data-testid="sentinel"]');
  const live = observers.filter((o) => !o.disconnected);
  expect(live).toHaveLength(1);
  expect(live[0]?.targets).toEqual([sentinel]);
  // Loads ahead of the end: the default margin starts the fetch early.
  expect(live[0]?.options?.rootMargin).toBe("600px");

  act(() => intersect(false));
  expect(onLoadMore).not.toHaveBeenCalled();
  act(() => intersect(true));
  expect(onLoadMore).toHaveBeenCalledTimes(1);
});

it("watches inside the given scroll container", async () => {
  const scroller = document.createElement("div");
  await render({
    hasNextPage: true,
    isFetching: false,
    onLoadMore: vi.fn(),
    root: scroller,
  });
  expect(observers.at(-1)?.options?.root).toBe(scroller);
});

it("does nothing while a page is in flight or when there is no next page", async () => {
  const onLoadMore = vi.fn();
  await render({ hasNextPage: true, isFetching: true, onLoadMore });
  act(() => intersect(true));
  await render({ hasNextPage: false, isFetching: false, onLoadMore });
  act(() => intersect(true));
  expect(onLoadMore).not.toHaveBeenCalled();
});

it("re-checks after each page, so a short first page keeps loading", async () => {
  const onLoadMore = vi.fn();
  await render({ hasNextPage: true, isFetching: false, onLoadMore });
  act(() => intersect(true));
  expect(onLoadMore).toHaveBeenCalledTimes(1);

  // The page is in flight, then lands while the sentinel is still in range: a
  // fresh observer reports the sentinel's current state, which loads again.
  await render({ hasNextPage: true, isFetching: true, onLoadMore });
  const before = observers.length;
  await render({ hasNextPage: true, isFetching: false, onLoadMore });
  expect(observers.length).toBeGreaterThan(before);
  act(() => intersect(true));
  expect(onLoadMore).toHaveBeenCalledTimes(2);
});

it("asks once per page even if the sentinel reports again before the fetch starts", async () => {
  const onLoadMore = vi.fn();
  await render({ hasNextPage: true, isFetching: false, onLoadMore });
  const live = observers.filter((o) => !o.disconnected);
  act(() => intersect(true));
  // Same observer, same page: the parent has not flipped `isFetching` yet.
  act(() => {
    for (const o of live) {
      o.callback(
        o.targets.map(
          (target) =>
            ({ isIntersecting: true, target }) as IntersectionObserverEntry
        ),
        {} as IntersectionObserver
      );
    }
  });
  expect(onLoadMore).toHaveBeenCalledTimes(1);
});

it("stops after a failed page until the caller retries", async () => {
  const onLoadMore = vi.fn();
  await render({ hasNextPage: true, isFetching: false, onLoadMore });
  act(() => intersect(true));
  await render({ hasNextPage: true, isFetching: true, onLoadMore });
  // The fetch fails: `hasNextPage` stays true, but nothing is observed, so a
  // fresh observer cannot fire the same failing request again.
  await render({
    hasNextPage: true,
    isFetching: false,
    isError: true,
    onLoadMore,
  });
  expect(observers.filter((o) => !o.disconnected)).toHaveLength(0);
  act(() => intersect(true));
  expect(onLoadMore).toHaveBeenCalledTimes(1);
});

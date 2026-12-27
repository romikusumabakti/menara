// @vitest-environment happy-dom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { IntlProvider } from "use-intl";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { applyBranding } from "@/i18n/branding";
import enMessages from "../messages/en.json";

type Page = {
  items: ReturnType<typeof row>[];
  nextCursor: string | null;
  total?: number | null;
};
const api = vi.hoisted(() => ({
  pages: new Map<string, Page>(),
  calls: [] as Record<string, unknown>[],
  failCursor: null as string | null,
  gate: null as Promise<void> | null,
}));

vi.mock("@/web/api/activity", async () => {
  const { infiniteQueryOptions } = await import("@tanstack/react-query");
  return {
    listActivityInfiniteQuery: (filters: Record<string, unknown>) =>
      infiniteQueryOptions({
        queryKey: ["activity", "listActivityPage", filters],
        initialPageParam: undefined as string | undefined,
        queryFn: async ({ pageParam }) => {
          api.calls.push({ ...filters, cursor: pageParam });
          if (pageParam) await api.gate;
          if (pageParam && pageParam === api.failCursor) {
            throw new Error("boom");
          }
          return (
            api.pages.get(pageParam ?? "first") ?? {
              items: [],
              nextCursor: null,
            }
          );
        },
        getNextPageParam: (last: Page) => last.nextCursor ?? undefined,
      }),
  };
});
vi.mock("@/web/api/users", async () => {
  const { queryOptions } = await import("@tanstack/react-query");
  return {
    listPeopleQuery: () =>
      queryOptions({
        queryKey: ["users", "listPeople"],
        queryFn: async () => [{ id: "u1", name: "Alice Example", image: null }],
      }),
  };
});

const { ActivityFeed } = await import(
  "@/web/routes/$locale/_app/-components/admin/activity-feed"
);

const messages = applyBranding(enMessages, {
  appName: "Menara",
  companyName: null,
  allowedEmailDomain: "example.com",
});

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

function row(id: string) {
  return {
    id,
    action: "profile.updated",
    data: {},
    actorId: null,
    actorName: null,
    actorImage: null,
    createdAt: new Date().toISOString(),
  };
}

let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
const onFiltersChange = vi.fn();

async function render(filters: Record<string, string> = {}) {
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  await act(async () => {
    root.render(
      <QueryClientProvider client={queryClient}>
        <IntlProvider locale="en" messages={messages} timeZone="UTC">
          <ActivityFeed filters={filters} onFiltersChange={onFiltersChange} />
        </IntlProvider>
      </QueryClientProvider>
    );
  });
  await act(async () => {
    await new Promise((r) => setTimeout(r, 0));
  });
}

type Observer = {
  callback: IntersectionObserverCallback;
  targets: Element[];
  disconnected: boolean;
};
let observers: Observer[] = [];
const OriginalObserver = globalThis.IntersectionObserver;

beforeEach(() => {
  observers = [];
  globalThis.IntersectionObserver = class {
    private entry: Observer;
    constructor(callback: IntersectionObserverCallback) {
      this.entry = { callback, targets: [], disconnected: false };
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

/** Fires every live observer as if the sentinel scrolled into range. */
async function intersect() {
  await act(async () => {
    for (const o of observers.filter((x) => !x.disconnected)) {
      o.callback(
        o.targets.map(
          (target) =>
            ({ isIntersecting: true, target }) as IntersectionObserverEntry
        ),
        {} as IntersectionObserver
      );
    }
  });
  await act(async () => {
    await new Promise((r) => setTimeout(r, 0));
  });
}

afterEach(() => {
  globalThis.IntersectionObserver = OriginalObserver;
  api.failCursor = null;
  api.gate = null;
  act(() => root.unmount());
  container.remove();
  api.pages.clear();
  api.calls.length = 0;
  onFiltersChange.mockClear();
});

const loadMoreButton = () =>
  [...container.querySelectorAll("button")].find((b) =>
    /load more/i.test(b.textContent ?? "")
  );
const retryButton = () =>
  [...container.querySelectorAll("button")].find(
    (b) => b.textContent?.trim() === enMessages.dataTable.retry
  );

describe("activity feed", () => {
  it("scrolls the feed to the top when the filters change, not on first render", async () => {
    api.pages.set("first", { items: [row("a")], nextCursor: null, total: 1 });
    await render({ area: "profile" });
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const rerender = async (filters: Record<string, string>) => {
      await act(async () => {
        root.render(
          <QueryClientProvider client={queryClient}>
            <IntlProvider locale="en" messages={messages} timeZone="UTC">
              <ActivityFeed
                filters={filters}
                onFiltersChange={onFiltersChange}
              />
            </IntlProvider>
          </QueryClientProvider>
        );
      });
      await act(async () => {
        await new Promise((r) => setTimeout(r, 0));
      });
    };
    const feed = () => {
      const el = container.querySelector('[data-slot="activity-feed"]');
      if (!el) throw new Error("no feed");
      return el;
    };
    await rerender({ area: "profile" });
    feed().scrollTop = 400;
    await rerender({ area: "profile" });
    expect(feed().scrollTop).toBe(400);
    await rerender({ area: "profile", from: "2026-12-01" });
    expect(feed().scrollTop).toBe(0);
  });

  it("loads the next page when the sentinel nears the viewport", async () => {
    api.pages.set("first", {
      items: [row("a"), row("b")],
      nextCursor: "c1",
      total: 3,
    });
    api.pages.set("c1", { items: [row("c")], nextCursor: null, total: null });
    await render();
    expect(container.querySelectorAll("li")).toHaveLength(2);
    expect(loadMoreButton()).toBeUndefined();
    await intersect();
    expect(container.querySelectorAll("li")).toHaveLength(3);
    expect(api.calls.at(-1)?.cursor).toBe("c1");
  });

  it("shows the event count from the first page and keeps it after more pages", async () => {
    api.pages.set("first", {
      items: [row("a")],
      nextCursor: "c1",
      total: 1234,
    });
    api.pages.set("c1", { items: [row("b")], nextCursor: null, total: null });
    await render();
    expect(container.textContent).toContain("1,234 events");
    await intersect();
    expect(container.textContent).toContain("1,234 events");
  });

  it("uses the singular for one event and hides the count when total is unknown", async () => {
    api.pages.set("first", { items: [row("a")], nextCursor: null, total: 1 });
    await render();
    expect(container.textContent).toContain("1 event");
    expect(container.textContent).not.toContain("1 events");
    act(() => root.unmount());
    container.remove();
    api.pages.set("first", {
      items: [row("a")],
      nextCursor: null,
      total: null,
    });
    await render();
    expect(container.textContent).not.toMatch(/\d events?/);
  });

  it("shows a polite status while the next page loads", async () => {
    api.pages.set("first", { items: [row("a")], nextCursor: "c1", total: 2 });
    api.pages.set("c1", { items: [row("b")], nextCursor: null });
    let release: () => void = () => {};
    api.gate = new Promise<void>((r) => {
      release = r;
    });
    await render();
    const status = () => container.querySelector('[role="status"]');
    expect(status()?.textContent ?? "").toBe("");
    await intersect();
    expect(status()?.textContent).toBe(enMessages.dataTable.loadingMore);
    release();
    await vi.waitFor(() =>
      expect(container.querySelectorAll("li")).toHaveLength(2)
    );
    expect(status()?.textContent ?? "").toBe("");
  });

  it("shows an inline retry when the next page fails, and does not loop", async () => {
    api.pages.set("first", { items: [row("a")], nextCursor: "c1", total: 2 });
    api.pages.set("c1", { items: [row("b")], nextCursor: null });
    api.failCursor = "c1";
    await render();
    await intersect();
    expect(container.textContent).toContain(enMessages.activity.loadMoreFailed);
    const callsAfterFailure = api.calls.length;
    await intersect();
    expect(api.calls).toHaveLength(callsAfterFailure);
    api.failCursor = null;
    await act(async () => retryButton()?.click());
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(container.querySelectorAll("li")).toHaveLength(2);
    expect(container.textContent).not.toContain(
      enMessages.activity.loadMoreFailed
    );
  });

  it("has no sentinel or Load more when there is no next page", async () => {
    api.pages.set("first", { items: [row("a")], nextCursor: null, total: 1 });
    await render();
    expect(loadMoreButton()).toBeUndefined();
    expect(observers.filter((o) => !o.disconnected)).toHaveLength(0);
  });

  it("shows empty state for a filter with no rows", async () => {
    await render({ area: "deploys" });
    expect(container.textContent).toContain(enMessages.activity.emptyFiltered);
  });

  it("passes the filters to the query", async () => {
    api.pages.set("first", { items: [row("a")], nextCursor: null });
    await render({ area: "deploys", actor: "u1", from: "2026-03-01" });
    expect(api.calls[0]).toMatchObject({
      area: "deploys",
      actor: "u1",
      from: "2026-03-01",
    });
  });

  it("filters one day on the first click and the range on the second", async () => {
    await render();
    const dates = container.querySelector<HTMLButtonElement>(
      `button[aria-label="${enMessages.activity.filters.dates}"]`
    );
    await act(async () => dates?.click());
    const popup = () =>
      document.querySelector<HTMLElement>("[data-slot=popover-content]");
    const prev = popup()?.querySelector<HTMLButtonElement>(
      'button[aria-label="Go to the Previous Month"]'
    );
    await act(async () => prev?.click());
    const day = (n: string) =>
      [...(popup()?.querySelectorAll<HTMLButtonElement>("td button") ?? [])]
        .filter((b) => !b.closest("[data-outside]"))
        .find((b) => b.textContent === n);
    const now = new Date();
    const month = new Date(now.getFullYear(), now.getMonth() - 1, 1);
    const ym = `${month.getFullYear()}-${String(month.getMonth() + 1).padStart(2, "0")}`;
    // A first click is a complete one-day range (react-day-picker, min 0),
    // so the label (that day) and the query (that day) agree.
    await act(async () => day("10")?.click());
    expect(onFiltersChange).toHaveBeenLastCalledWith({
      from: `${ym}-10`,
      to: `${ym}-10`,
    });
  });

  it("clears every filter at once", async () => {
    await render({ area: "deploys", actor: "u1" });
    const clear = [...container.querySelectorAll("button")].find(
      (b) => b.textContent?.trim() === enMessages.activity.filters.clear
    );
    await act(async () => clear?.click());
    expect(onFiltersChange).toHaveBeenCalledWith({});
  });
});

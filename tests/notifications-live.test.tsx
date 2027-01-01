// @vitest-environment happy-dom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NotificationsLive } from "@/components/notifications-live";

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

class FakeEventSource {
  static CLOSED = 2;
  static instances: FakeEventSource[] = [];
  url: string;
  closed = false;
  readyState = 1;
  handlers = new Map<string, Array<() => void>>();
  onopen: (() => void) | null = null;
  constructor(url: string) {
    this.url = url;
    FakeEventSource.instances.push(this);
  }
  addEventListener(type: string, cb: () => void) {
    this.handlers.set(type, [...(this.handlers.get(type) ?? []), cb]);
  }
  close() {
    this.closed = true;
  }
  emit(type: string) {
    for (const cb of this.handlers.get(type) ?? []) cb();
  }
}

let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
let client: QueryClient;
let invalidate: ReturnType<typeof vi.spyOn>;

beforeEach(async () => {
  vi.useFakeTimers();
  FakeEventSource.instances = [];
  vi.stubGlobal("EventSource", FakeEventSource);
  client = new QueryClient();
  invalidate = vi.spyOn(client, "invalidateQueries");
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => {
    root.render(
      <QueryClientProvider client={client}>
        <NotificationsLive />
      </QueryClientProvider>
    );
  });
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const flush = () => act(async () => void vi.advanceTimersByTime(500));

/** Chat catches up by itself (chat-client.test.tsx). */
const bellRefetches = () =>
  invalidate.mock.calls.filter(
    ([filters]: [{ queryKey?: string[] }]) =>
      filters.queryKey?.[0] === "notifications"
  );

describe("NotificationsLive", () => {
  it("opens one stream and does not refetch on the first connection", async () => {
    expect(FakeEventSource.instances).toHaveLength(1);
    expect(FakeEventSource.instances[0]?.url).toBe("/api/notifications/stream");
    FakeEventSource.instances[0]?.emit("open");
    await flush();
    expect(bellRefetches()).toEqual([]);
  });

  it("invalidates the notification queries on a message", async () => {
    FakeEventSource.instances[0]?.emit("open");
    FakeEventSource.instances[0]?.emit("notification");
    await flush();
    expect(bellRefetches()).toEqual([[{ queryKey: ["notifications"] }]]);
  });

  it("collapses a burst of messages into one refetch", async () => {
    FakeEventSource.instances[0]?.emit("open");
    for (let i = 0; i < 200; i++)
      FakeEventSource.instances[0]?.emit("notification");
    await flush();
    expect(bellRefetches()).toHaveLength(1);
  });

  it("catches up when the stream reconnects", async () => {
    const es = FakeEventSource.instances[0];
    es?.emit("open");
    await flush();
    es?.emit("open"); // browser reconnected after sleep or the 10-minute cap
    await flush();
    expect(bellRefetches()).toHaveLength(1);
    expect(FakeEventSource.instances).toHaveLength(1);
  });

  it("closes the stream on unmount and drops a pending refetch", async () => {
    const es = FakeEventSource.instances[0];
    es?.emit("open");
    es?.emit("notification");
    act(() => root.unmount());
    await flush();
    expect(es?.closed).toBe(true);
    expect(bellRefetches()).toEqual([]);
    root = createRoot(container);
  });

  it("opens a stream that ended again when the window gets the focus", async () => {
    const es = FakeEventSource.instances[0] as FakeEventSource;
    es.emit("open");
    act(() => void window.dispatchEvent(new Event("focus")));
    expect(FakeEventSource.instances).toHaveLength(1);
    // Beside another window the tab was visible all the time.
    es.readyState = FakeEventSource.CLOSED;
    es.emit("error");
    act(() => void window.dispatchEvent(new Event("focus")));
    expect(FakeEventSource.instances).toHaveLength(2);
    act(() => root.unmount());
    (FakeEventSource.instances[1] as FakeEventSource).readyState =
      FakeEventSource.CLOSED;
    window.dispatchEvent(new Event("focus"));
    expect(FakeEventSource.instances).toHaveLength(2);
    root = createRoot(container);
  });
});

// @vitest-environment happy-dom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { IntlProvider } from "use-intl";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import messages from "../messages/en.json";

// A started run's toast: loading with View log, then success or error once
// the shared running-list stream stops listing the run. The stream (the one
// ActiveRunsProvider EventSource) and sonner are mocked; snapshots are emitted
// by hand.

type Snapshot = { id: string }[];

const state = vi.hoisted(() => ({
  listeners: new Set<(runs: Snapshot) => void>(),
  getRun: vi.fn(),
  push: vi.fn(),
  toast: Object.assign(vi.fn(), {
    loading: vi.fn(),
    success: vi.fn(),
    error: vi.fn(),
  }),
}));

vi.mock("sonner", () => ({ toast: state.toast }));
vi.mock("@/components/active-runs-provider", () => ({
  useRunSnapshots: () => (listener: (runs: Snapshot) => void) => {
    state.listeners.add(listener);
    return () => state.listeners.delete(listener);
  },
}));
vi.mock("@/web/api/runs", () => ({
  getRunQuery: (runId: string) => ({
    queryKey: ["runs", "getRun", [runId]],
    queryFn: () => state.getRun(runId),
  }),
}));
vi.mock("@/i18n/navigation", () => ({
  useRouter: () => ({ push: state.push }),
}));

import { RunToastsProvider, useRunToast } from "@/components/run-toasts";

const ENV = "0197f3a0-1b2c-7def-8000-0123456789e1";
const ENV_PATH = "/ACME/dev";

let root: Root | null = null;
let container: HTMLDivElement | null = null;
let client: QueryClient;
let runToast: ReturnType<typeof useRunToast> = () => {};

function Starter() {
  runToast = useRunToast();
  return null;
}

function render(withStarter = true) {
  act(() => {
    root?.render(
      <QueryClientProvider client={client}>
        <IntlProvider locale="en" messages={messages} timeZone="UTC">
          <RunToastsProvider>{withStarter && <Starter />}</RunToastsProvider>
        </IntlProvider>
      </QueryClientProvider>
    );
  });
}

function start(id: string, title = `Backup ${id}`) {
  act(() =>
    runToast({
      id,
      title,
      envPath: ENV_PATH,
      invalidate: [["backups", ENV]],
    })
  );
}

async function emit(runs: Snapshot) {
  await act(async () => {
    for (const listener of state.listeners) listener(runs);
  });
}

const finished = (id: string, status: "success" | "failed", extra = {}) => ({
  id,
  status,
  errorMessage: null,
  errorCode: null,
  errorParams: null,
  ...extra,
});

beforeEach(() => {
  state.listeners.clear();
  state.getRun.mockReset();
  state.push.mockReset();
  state.toast.mockReset();
  state.toast.loading.mockReset();
  state.toast.success.mockReset();
  state.toast.error.mockReset();
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  render();
});

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  root = null;
  container = null;
});

describe("run toasts", () => {
  it("shows a loading toast with View log", () => {
    start("r1");
    expect(state.toast.loading).toHaveBeenCalledTimes(1);
    const [title, options] = state.toast.loading.mock.calls[0] ?? [];
    expect(title).toBe("Backup r1");
    expect(options.id).toBe("r1");
    expect(options.action.label).toBe("View log");
    options.action.onClick();
    expect(state.push).toHaveBeenCalledWith("/ACME/dev/history/r1");
  });

  it("resolves a run that never appeared in the running list", async () => {
    state.getRun.mockResolvedValue(finished("r1", "success"));
    start("r1");
    await emit([]);
    await vi.waitFor(() => expect(state.toast.success).toHaveBeenCalled());
    expect(state.getRun).toHaveBeenCalledTimes(1);
    const [title, options] = state.toast.success.mock.calls[0] ?? [];
    expect(title).toBe("Backup r1");
    expect(options.id).toBe("r1");
    expect(options.action.label).toBe("View log");
  });

  it("tracks two runs independently", async () => {
    state.getRun.mockImplementation(async (id: string) =>
      finished(id, "success")
    );
    start("r1");
    start("r2");
    await emit([{ id: "r2" }]);
    await vi.waitFor(() => expect(state.toast.success).toHaveBeenCalled());
    expect(state.getRun).toHaveBeenCalledTimes(1);
    expect(state.getRun).toHaveBeenCalledWith("r1");
    expect(state.toast.success.mock.calls.map((c) => c[1].id)).toEqual(["r1"]);

    await emit([]);
    await vi.waitFor(() =>
      expect(state.toast.success).toHaveBeenCalledTimes(2)
    );
    expect(state.toast.success.mock.calls[1]?.[1].id).toBe("r2");
    // r1 was unregistered: the second snapshot fetched only r2.
    expect(state.getRun).toHaveBeenCalledTimes(2);
  });

  it("failed run shows the run error text", async () => {
    state.getRun.mockResolvedValue(
      finished("r1", "failed", { errorMessage: "pg_dump exited with 1" })
    );
    start("r1");
    await emit([]);
    await vi.waitFor(() => expect(state.toast.error).toHaveBeenCalled());
    const [title, options] = state.toast.error.mock.calls[0] ?? [];
    expect(title).toBe("Backup r1");
    expect(options.id).toBe("r1");
    expect(options.description).toBe("pg_dump exited with 1");
    expect(options.action.label).toBe("View log");
    expect(state.toast.success).not.toHaveBeenCalled();
  });

  it("invalidates queries after navigation", async () => {
    const invalidate = vi.spyOn(client, "invalidateQueries");
    state.getRun.mockResolvedValue(finished("r1", "success"));
    start("r1");
    // The page that started the run is gone; the provider in the shell stays.
    render(false);
    await emit([]);
    await vi.waitFor(() =>
      expect(invalidate).toHaveBeenCalledWith({ queryKey: ["backups", ENV] })
    );
  });

  it("a snapshot taken before registration does not resolve the run", async () => {
    state.getRun.mockResolvedValue(finished("r1", "success"));
    await emit([]);
    start("r1");
    await act(async () => {});
    expect(state.getRun).not.toHaveBeenCalled();
    expect(state.toast.success).not.toHaveBeenCalled();
  });

  it("keeps watching a run the read still shows as running", async () => {
    // A snapshot computed just before the run row existed can arrive after
    // registration; the run read says it is still going, so the toast stays.
    state.getRun.mockResolvedValueOnce({
      ...finished("r1", "success"),
      status: "started",
    });
    start("r1");
    await emit([]);
    await vi.waitFor(() => expect(state.getRun).toHaveBeenCalledTimes(1));
    await act(async () => {});
    expect(state.toast.success).not.toHaveBeenCalled();

    state.getRun.mockResolvedValueOnce(finished("r1", "success"));
    await emit([]);
    await vi.waitFor(() => expect(state.toast.success).toHaveBeenCalled());
  });
});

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

type Snapshot = { running: { id: string }[]; recentlyFinished: string[] };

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

async function emit(
  running: { id: string }[],
  recentlyFinished: string[] = []
) {
  await act(async () => {
    for (const listener of state.listeners)
      listener({ running, recentlyFinished });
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

  it("a backup's success toast names its file with a copy button", async () => {
    const file = "acme_2026-12-14T00-00-00-000Z.sql.gz";
    state.getRun.mockResolvedValue(
      finished("r1", "success", { backupFile: file })
    );
    start("r1");
    await emit([]);
    await vi.waitFor(() => expect(state.toast.success).toHaveBeenCalled());
    const [, options] = state.toast.success.mock.calls[0] ?? [];
    const host = document.createElement("div");
    document.body.append(host);
    const descriptionRoot = createRoot(host);
    act(() =>
      descriptionRoot.render(
        <IntlProvider locale="en" messages={messages} timeZone="UTC">
          {options.description}
        </IntlProvider>
      )
    );
    expect(host.textContent).toContain(file);
    expect(
      host.querySelector('button[aria-label="Copy file name"]')
    ).not.toBeNull();
    expect(options.action.label).toBe("View log");
    // Longer than the default, to leave time to copy.
    expect(options.duration).toBe(15_000);
    act(() => descriptionRoot.unmount());
    host.remove();
  });

  it("a run without a backup file keeps a plain success toast", async () => {
    state.getRun.mockResolvedValue(
      finished("r1", "success", { backupFile: null })
    );
    start("r1");
    await emit([]);
    await vi.waitFor(() => expect(state.toast.success).toHaveBeenCalled());
    expect(state.toast.success.mock.calls[0]?.[1].description).toBeUndefined();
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

  it("resolves a run from recentlyFinished without it ever being in the running list", async () => {
    // What the server sends for a run shorter than one poll: the running list
    // (here another run) is unchanged, the frame exists because of the id in
    // recentlyFinished.
    state.getRun.mockResolvedValue(finished("r1", "success"));
    start("r1");
    await emit([{ id: "r1" }, { id: "other" }], ["r1"]);
    await vi.waitFor(() => expect(state.toast.success).toHaveBeenCalled());
    expect(state.toast.success.mock.calls[0]?.[1].id).toBe("r1");
  });

  it("resolves at once a run that finished before its start request returned", async () => {
    state.getRun.mockResolvedValue(finished("r1", "success"));
    await emit([], ["r1"]);
    start("r1");
    await vi.waitFor(() => expect(state.toast.success).toHaveBeenCalled());
    expect(state.getRun).toHaveBeenCalledTimes(1);
  });

  it("keeps watching after a failed read and retries on the next frame", async () => {
    const invalidate = vi.spyOn(client, "invalidateQueries");
    state.getRun.mockRejectedValueOnce(
      Object.assign(new Error("Bad gateway"), { status: 502 })
    );
    start("r1");
    await emit([]);
    await vi.waitFor(() => expect(state.getRun).toHaveBeenCalledTimes(1));
    await act(async () => {});
    expect(state.toast).not.toHaveBeenCalled();
    expect(state.toast.success).not.toHaveBeenCalled();
    expect(invalidate).not.toHaveBeenCalled();

    state.getRun.mockResolvedValueOnce(finished("r1", "success"));
    await emit([], ["r1"]);
    await vi.waitFor(() => expect(state.toast.success).toHaveBeenCalled());
    expect(state.getRun).toHaveBeenCalledTimes(2);
  });

  it("a run that is gone ends its toast as outcome unknown and stops watching", async () => {
    const invalidate = vi.spyOn(client, "invalidateQueries");
    state.getRun.mockRejectedValue(
      Object.assign(new Error("Not found"), { status: 404 })
    );
    start("r1");
    await emit([]);
    await vi.waitFor(() => expect(state.toast).toHaveBeenCalled());
    const [title, options] = state.toast.mock.calls[0] ?? [];
    expect(title).toBe("Backup r1");
    expect(options.id).toBe("r1");
    expect(options.description).toBe(
      "The run's result could not be read. Open its log to see how it ended."
    );
    await vi.waitFor(() =>
      expect(invalidate).toHaveBeenCalledWith({ queryKey: ["backups", ENV] })
    );
    await emit([]);
    expect(state.getRun).toHaveBeenCalledTimes(1);
  });
});

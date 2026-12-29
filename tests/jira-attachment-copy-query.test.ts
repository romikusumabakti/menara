// @vitest-environment happy-dom
import {
  onlineManager,
  QueryClient,
  QueryObserver,
} from "@tanstack/react-query";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { getJiraAttachmentCopyQuery, syncJiraProjectNow } from "@/web/api/jira";
import { queryClient as appClient } from "@/web/query-client";

// The attachment counts' query on a real query client; only fetch is a stub.

const fetchStub = vi.fn<(input?: unknown) => Promise<Response>>();
const counts =
  (stored: number, running: boolean | null = false) =>
  async () =>
    Response.json({ total: 2, stored, missing: [], running });
const query = getJiraAttachmentCopyQuery(
  "00000000-0000-7000-8000-000000000001"
);
let client: QueryClient;

beforeEach(() => {
  vi.stubGlobal("fetch", fetchStub);
  client = new QueryClient();
});
afterEach(() => {
  client.clear();
  onlineManager.setOnline(true);
  fetchStub.mockReset();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it("reads the counts every 15 seconds while files are missing, then stops", async () => {
  vi.useFakeTimers();
  fetchStub.mockImplementation(counts(1));
  const stop = new QueryObserver(client, query).subscribe(() => {});
  await vi.advanceTimersByTimeAsync(0);
  expect(fetchStub).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(15_000);
  expect(fetchStub).toHaveBeenCalledTimes(2);
  fetchStub.mockImplementation(counts(2));
  await vi.advanceTimersByTimeAsync(15_000);
  expect(fetchStub).toHaveBeenCalledTimes(3);
  await vi.advanceTimersByTimeAsync(60_000);
  expect(fetchStub).toHaveBeenCalledTimes(3);
  stop();
});

it.each([true, null])(
  "keeps reading with every file stored while running is %s, then stops",
  async (running) => {
    vi.useFakeTimers();
    fetchStub.mockImplementation(counts(2, running));
    const stop = new QueryObserver(client, query).subscribe(() => {});
    await vi.advanceTimersByTimeAsync(30_000);
    expect(fetchStub).toHaveBeenCalledTimes(3);
    fetchStub.mockImplementation(counts(2));
    await vi.advanceTimersByTimeAsync(60_000);
    expect(fetchStub).toHaveBeenCalledTimes(4);
    stop();
  }
);

it("starts following after Sync now, with every file stored at the click", async () => {
  // The app's own client: a successful mutation refetches what is on screen.
  const observer = new QueryObserver(appClient, query);
  vi.useFakeTimers();
  let sent = false;
  fetchStub.mockImplementation(async (input) => {
    if (String(input).includes("sync-jira-project-now")) {
      sent = true;
      return Response.json({ success: true, message: "queued" });
    }
    return counts(2, sent)();
  });
  const stop = observer.subscribe(() => {});
  await vi.advanceTimersByTimeAsync(60_000);
  expect(fetchStub).toHaveBeenCalledTimes(1);

  await syncJiraProjectNow("00000000-0000-7000-8000-000000000001");
  expect(observer.getCurrentResult().data?.running).toBe(true);
  expect(fetchStub).toHaveBeenCalledTimes(3);
  await vi.advanceTimersByTimeAsync(15_000);
  expect(fetchStub).toHaveBeenCalledTimes(4);
  stop();
  appClient.clear();
});

it("fails instead of waiting for the network when the browser is offline", async () => {
  onlineManager.setOnline(false);
  fetchStub.mockRejectedValue(new TypeError("Failed to fetch"));
  await expect(client.fetchQuery({ ...query, staleTime: 0 })).rejects.toThrow(
    "Failed to fetch"
  );
}, 2_000);

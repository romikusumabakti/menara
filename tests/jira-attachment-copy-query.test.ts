// @vitest-environment happy-dom
import {
  onlineManager,
  QueryClient,
  QueryObserver,
} from "@tanstack/react-query";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { getJiraAttachmentCopyQuery } from "@/web/api/jira";

// The attachment counts' query on a real query client; only fetch is a stub.

const fetchStub = vi.fn<() => Promise<Response>>();
const counts = (stored: number) => async () =>
  Response.json({ total: 2, stored, missing: [] });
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

it("fails instead of waiting for the network when the browser is offline", async () => {
  onlineManager.setOnline(false);
  fetchStub.mockRejectedValue(new TypeError("Failed to fetch"));
  await expect(client.fetchQuery({ ...query, staleTime: 0 })).rejects.toThrow(
    "Failed to fetch"
  );
}, 2_000);

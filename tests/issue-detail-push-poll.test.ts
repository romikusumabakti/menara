import { describe, expect, it } from "vitest";
import {
  getIssueDetailQuery,
  PENDING_PUSH_POLL_MS,
  pendingPushRefetchInterval,
} from "@/web/api/issues";

// The issue page polls its detail query while a comment's Jira push is
// pending: the push job runs after the post's own refetch, so without it
// "Sending to Jira…" would stay until something else refetched the page.

const withComments = (
  comments: { pushState: string | null; deletedAt?: string | null }[]
) => ({ comments });

describe("the issue detail query's refetch interval", () => {
  it("polls every 3 s while a comment's push is pending", () => {
    expect(PENDING_PUSH_POLL_MS).toBe(3_000);
    expect(
      pendingPushRefetchInterval(
        withComments([{ pushState: null }, { pushState: "pending" }])
      )
    ).toBe(3_000);
  });

  it("stops once no comment is pending (pushed, failed, deleted)", () => {
    expect(
      pendingPushRefetchInterval(
        withComments([
          { pushState: null },
          { pushState: "failed" },
          { pushState: "pending", deletedAt: "2026-12-17T00:00:00.000Z" },
        ])
      )
    ).toBe(false);
    expect(pendingPushRefetchInterval(null)).toBe(false);
    expect(pendingPushRefetchInterval(undefined)).toBe(false);
  });

  it("is wired into getIssueDetailQuery", () => {
    const options = getIssueDetailQuery("ACME", 12);
    const interval = options.refetchInterval as (query: {
      state: { data: unknown };
    }) => number | false;
    expect(
      interval({ state: { data: withComments([{ pushState: "pending" }]) } })
    ).toBe(3_000);
    expect(
      interval({ state: { data: withComments([{ pushState: null }]) } })
    ).toBe(false);
  });
});

import { QueryClient } from "@tanstack/react-query";
import { describe, expect, it, vi } from "vitest";
import {
  acceptsCard,
  dropStatus,
  type Status,
} from "@/components/issues-board";
import {
  boardColumnQuery,
  countIssuesByStatusQuery,
  type GlobalIssue,
  moveBoardCard,
} from "@/web/api/issues";

describe("dropStatus", () => {
  it("returns the target status", () => {
    expect(dropStatus("open", "in_progress")).toBe("in_progress");
    expect(dropStatus("closed", "open")).toBe("open");
  });

  it("ignores a drop on the same status", () => {
    expect(dropStatus("open", "open")).toBeNull();
  });

  it("ignores a drop outside every column", () => {
    expect(dropStatus("open", undefined)).toBeNull();
  });
});

describe("acceptsCard", () => {
  it("takes a card from its own lane", () => {
    expect(
      acceptsCard({ type: "issue-card", lane: "Alice" }, { lane: "Alice" })
    ).toBe(true);
  });

  it("rejects a card from another lane", () => {
    expect(
      acceptsCard({ type: "issue-card", lane: "Alice" }, { lane: "Bob" })
    ).toBe(false);
  });

  it("rejects anything that is not a card", () => {
    expect(acceptsCard({ type: "file" }, { lane: "" })).toBe(false);
  });
});

// A move patches the cached columns at once (Linear-style): the card leaves
// its column's pages, joins the top of the target's first page exactly once
// even when the target still has pages to load, and both counts change by
// one. It then settles by refetching the two columns and the counts.
describe("moveBoardCard", () => {
  const query = { q: "x", projectId: "p1" };
  const row = (id: string, status: string) =>
    ({ id, status, title: id }) as unknown as GlobalIssue;
  const page = (rows: GlobalIssue[], nextCursor: string | null) => ({
    rows,
    total: null,
    nextCursor,
  });

  function seed() {
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    client.setQueryData(boardColumnQuery(query, "open").queryKey, {
      pages: [page([row("a", "open"), row("b", "open")], null)],
      pageParams: [null],
    });
    // In progress has more pages on the server than the one loaded; the
    // moved card is among the unloaded ones (a stale duplicate is dropped).
    client.setQueryData(boardColumnQuery(query, "in_progress").queryKey, {
      pages: [page([row("c", "in_progress")], "cursor-1")],
      pageParams: [null],
    });
    client.setQueryData(countIssuesByStatusQuery(query).queryKey, {
      open: 2,
      in_progress: 7,
      resolved: 0,
      closed: 0,
    });
    return client;
  }

  const ids = (client: QueryClient, status: Status) =>
    client
      .getQueryData(boardColumnQuery(query, status).queryKey)
      ?.pages.flatMap((p) => p.rows.map((r) => r.id));

  it("moves the card and both counts before the server answers", async () => {
    const client = seed();
    let answer: (v: { success: boolean }) => void = () => {};
    const run = vi.fn(
      () =>
        new Promise<{ success: boolean }>((resolve) => {
          answer = resolve;
        })
    );
    const done = moveBoardCard(
      client,
      query,
      { id: "a", from: "open", to: "in_progress" },
      run
    );
    await vi.waitFor(() => expect(run).toHaveBeenCalled());
    expect(ids(client, "open")).toEqual(["b"]);
    expect(ids(client, "in_progress")).toEqual(["a", "c"]);
    expect(
      client.getQueryData(countIssuesByStatusQuery(query).queryKey)
    ).toEqual({ open: 1, in_progress: 8, resolved: 0, closed: 0 });
    const moved = client.getQueryData(
      boardColumnQuery(query, "in_progress").queryKey
    )?.pages[0]?.rows[0];
    expect(moved?.status).toBe("in_progress");

    const invalidate = vi.spyOn(client, "invalidateQueries");
    answer({ success: true });
    expect(await done).toBe(true);
    const invalidated = invalidate.mock.calls.map((c) =>
      JSON.stringify(c[0]?.queryKey ?? null)
    );
    expect(invalidated).toContain(
      JSON.stringify(boardColumnQuery(query, "open").queryKey)
    );
    expect(invalidated).toContain(
      JSON.stringify(boardColumnQuery(query, "in_progress").queryKey)
    );
  });

  it("never shows the card twice in the target column", async () => {
    const client = seed();
    // The target already holds a stale copy (a page loaded mid-move).
    client.setQueryData(boardColumnQuery(query, "in_progress").queryKey, {
      pages: [
        page([row("c", "in_progress")], "cursor-1"),
        page([row("a", "open")], null),
      ],
      pageParams: [null, "cursor-1"],
    });
    await moveBoardCard(
      client,
      query,
      { id: "a", from: "open", to: "in_progress" },
      async () => ({ success: true })
    );
    expect(ids(client, "in_progress")?.filter((id) => id === "a")).toHaveLength(
      1
    );
  });

  it("reports a refusal and still refetches the columns", async () => {
    const client = seed();
    const invalidate = vi.spyOn(client, "invalidateQueries");
    expect(
      await moveBoardCard(
        client,
        query,
        { id: "a", from: "open", to: "in_progress" },
        async () => ({ success: false })
      )
    ).toBe(false);
    const invalidated = invalidate.mock.calls.map((c) =>
      JSON.stringify(c[0]?.queryKey ?? null)
    );
    expect(invalidated).toContain(
      JSON.stringify(countIssuesByStatusQuery(query).queryKey)
    );
    expect(invalidated).toContain(
      JSON.stringify(boardColumnQuery(query, "open").queryKey)
    );
  });
});

import { afterEach, describe, expect, it, vi } from "vitest";
import { JiraClient } from "@/lib/jira/client";

const cloud = new JiraClient({
  baseUrl: "https://acme.atlassian.net/",
  flavor: "cloud",
  email: "bot@example.com",
  token: "secret-token",
});

afterEach(() => {
  vi.unstubAllGlobals();
});

const PAGE_SIZE = 100;

const comment = (n: number) => ({
  id: String(1000 + n),
  body: { type: "doc", version: 1, content: [] },
  renderedBody: `<p>${n}</p>`,
  created: "2026-03-01T10:00:00.000+0000",
});

/** A fake comment endpoint over `total` comments, oldest first. */
function stubComments(total: number) {
  const urls: URL[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string | URL) => {
      const url = new URL(String(input));
      urls.push(url);
      const startAt = Number(url.searchParams.get("startAt") ?? 0);
      const max = Number(url.searchParams.get("maxResults") ?? PAGE_SIZE);
      const all = Array.from({ length: total }, (_, i) => comment(i));
      return Response.json({
        startAt,
        maxResults: max,
        total,
        comments: all.slice(startAt, startAt + max),
      });
    })
  );
  return urls;
}

describe("JiraClient.getComments", () => {
  it("reads every page oldest first, with the rendered body", async () => {
    const urls = stubComments(PAGE_SIZE + 3);
    const { comments, complete } = await cloud.getComments("9001");
    expect(complete).toBe(true);
    expect(comments).toHaveLength(PAGE_SIZE + 3);
    expect(comments[0]?.id).toBe("1000");
    expect(comments.at(-1)?.id).toBe(String(1000 + PAGE_SIZE + 2));
    expect(comments[0]?.renderedBody).toBe("<p>0</p>");
    expect(urls).toHaveLength(2);
    expect(urls[0]?.searchParams.get("orderBy")).toBe("created");
    expect(urls[0]?.searchParams.get("expand")).toBe("renderedBody");
    expect(urls[1]?.searchParams.get("startAt")).toBe(String(PAGE_SIZE));
  });

  it("stops after one short page", async () => {
    const urls = stubComments(3);
    const { comments, complete } = await cloud.getComments("9001");
    expect(complete).toBe(true);
    expect(comments).toHaveLength(3);
    expect(urls).toHaveLength(1);
  });

  it("reads on when Jira caps the page size and sends no total", async () => {
    // Jira answers 50 per page whatever we ask, and omits total: a 50-comment
    // page is full, not short.
    const all = Array.from({ length: 60 }, (_, i) => comment(i));
    const urls: URL[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL) => {
        const url = new URL(String(input));
        urls.push(url);
        const startAt = Number(url.searchParams.get("startAt"));
        return Response.json({
          startAt,
          maxResults: 50,
          comments: all.slice(startAt, startAt + 50),
        });
      })
    );
    const { comments, complete } = await cloud.getComments("9001");
    expect(complete).toBe(true);
    expect(comments).toHaveLength(60);
    expect(urls).toHaveLength(2);
    expect(urls[1]?.searchParams.get("startAt")).toBe("50");
  });

  it("caps the walk at 50 pages and says the listing is incomplete", async () => {
    const urls = stubComments(PAGE_SIZE * 60);
    const { comments, complete } = await cloud.getComments("9001");
    expect(complete).toBe(false);
    expect(urls).toHaveLength(50);
    expect(comments).toHaveLength(PAGE_SIZE * 50);
  });

  it("coerces a numeric parentId to a string", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        Response.json({
          startAt: 0,
          maxResults: PAGE_SIZE,
          total: 1,
          comments: [{ ...comment(1), parentId: 1000 }],
        })
      )
    );
    const { comments } = await cloud.getComments("9001");
    expect(comments[0]?.parentId).toBe("1000");
  });

  it("reports the largest total, so a deletion mid-walk shows as a hole", async () => {
    // 150 comments; one is deleted after the first page, so page two starts
    // one comment late and Jira now reports 149.
    const all = Array.from({ length: PAGE_SIZE + 50 }, (_, i) => comment(i));
    let calls = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL) => {
        const startAt = Number(
          new URL(String(input)).searchParams.get("startAt")
        );
        const list = calls++ === 0 ? all : all.filter((_, i) => i !== 5);
        return Response.json({
          startAt,
          maxResults: PAGE_SIZE,
          total: list.length,
          comments: list.slice(startAt, startAt + PAGE_SIZE),
        });
      })
    );
    const { comments, complete, total } = await cloud.getComments("9001");
    expect(complete).toBe(true);
    expect(comments).toHaveLength(PAGE_SIZE + 49);
    expect(total).toBe(PAGE_SIZE + 50);
  });
});

describe("JiraClient.addComment", () => {
  function stubPost() {
    const bodies: unknown[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_input: string | URL, init?: RequestInit) => {
        bodies.push(JSON.parse(String(init?.body)));
        return Response.json(comment(1));
      })
    );
    return bodies;
  }
  const doc = { type: "doc", version: 1, content: [] };

  it("sends only the body for a root comment", async () => {
    const bodies = stubPost();
    await cloud.addComment("9001", doc);
    expect(bodies).toEqual([{ body: doc }]);
  });

  it("sends parentId for a threaded reply", async () => {
    const bodies = stubPost();
    await cloud.addComment("9001", doc, { parentId: "18001" });
    expect(bodies).toEqual([{ body: doc, parentId: "18001" }]);
  });
});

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

describe("JiraClient.getProjectStatuses", () => {
  it("dedupes statuses across issue types", async () => {
    const urls: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL) => {
        urls.push(String(input));
        return Response.json([
          {
            id: "10",
            name: "Task",
            statuses: [
              { id: "1", name: "To Do", statusCategory: { key: "new" } },
              { id: "2", name: "Done", statusCategory: { key: "done" } },
            ],
          },
          {
            id: "11",
            name: "Bug",
            statuses: [
              { id: "1", name: "To Do", statusCategory: { key: "new" } },
            ],
          },
        ]);
      })
    );
    const list = await cloud.getProjectStatuses("ACME");
    expect(list).toEqual([
      { id: "1", name: "To Do", category: "new" },
      { id: "2", name: "Done", category: "done" },
    ]);
    expect(
      new URL(urls[0] ?? "").pathname.endsWith("/project/ACME/statuses")
    ).toBe(true);
  });

  it("falls back to the new category when none is given", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        Response.json([
          { id: "10", name: "Task", statuses: [{ id: "5", name: "Odd" }] },
        ])
      )
    );
    expect(await cloud.getProjectStatuses("ACME")).toEqual([
      { id: "5", name: "Odd", category: "new" },
    ]);
  });
});

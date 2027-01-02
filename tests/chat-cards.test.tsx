// @vitest-environment happy-dom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { IntlProvider } from "use-intl";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  ChatCard,
  ChatIssueDiscussion,
  ChatIssueDiscussions,
} from "@/lib/chat/types";
import { chatDiscussionsQuery } from "@/web/api/chat";
import { IssueDiscussions } from "@/web/components/chat/issue-discussions";
import { MessageCards } from "@/web/components/chat/message-cards";
import arabic from "../messages/ar.json";
import english from "../messages/en.json";

// The cards under a message, and "Discussed in chat" on the issue page.

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

vi.mock("@/i18n/navigation", () => ({
  Link: ({ href, ...rest }: React.ComponentProps<"a">) => (
    <a href={href} {...rest} />
  ),
}));

let container: HTMLDivElement;
let root: Root;
beforeEach(() => {
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

const newClient = () =>
  new QueryClient({ defaultOptions: { queries: { retry: false } } });
const show = async (
  node: React.ReactNode,
  messages = english,
  client = newClient()
) => {
  await act(async () =>
    root.render(
      <IntlProvider locale="en" messages={messages} timeZone="UTC">
        <QueryClientProvider client={client}>{node}</QueryClientProvider>
      </IntlProvider>
    )
  );
  await act(() => new Promise((resolve) => setTimeout(resolve, 20)));
};
const links = () => [...container.querySelectorAll("a")];

const issue: ChatCard = {
  kind: "issue",
  key: "ACME-12",
  title: "Import fails",
  status: "in_progress",
  type: "bug",
  href: "/ACME/issues/12",
};
const deploy = (result: string, n = 1) =>
  ({
    kind: "deploy",
    environment: "Production",
    version: "v1.2.3",
    component: ["acme-backend", "acme-frontend"],
    result,
    href: `/ACME/live/history/${n}`,
  }) as ChatCard;

describe("cards under a message", () => {
  it("name the issue and its status, and open it", async () => {
    await show(<MessageCards cards={[issue]} />);
    expect(links().map((a) => a.getAttribute("href"))).toEqual([
      "/ACME/issues/12",
    ]);
    expect(container.textContent).toBe("ACME-12Import failsIn progress");
  });

  it.each([
    ["queued", "Queued"],
    ["running", "Running"],
    ["success", "Success"],
    ["failed", "Failed"],
    ["canceled", "Canceled"],
    ["superseded", "Superseded"],
  ])("word a deploy that is %s", async (result, words) => {
    await show(<MessageCards cards={[deploy(result)]} />);
    expect(container.textContent).toBe(
      `Production · acme-backend, acme-frontend · v1.2.3${words}`
    );
  });

  it("are worded in the reader's language", async () => {
    await show(<MessageCards cards={[deploy("failed")]} />, arabic as never);
    expect(container.textContent).toContain("فشل");
  });

  it("are nothing for an older server and without any", async () => {
    await show(<MessageCards cards={undefined} />);
    expect(container.innerHTML).toBe("");
    await show(<MessageCards cards={[]} />);
    expect(container.innerHTML).toBe("");
  });
});

describe("discussed in chat", () => {
  const discussion = (
    n: number,
    over: Partial<ChatIssueDiscussion> = {}
  ): ChatIssueDiscussion => ({
    messageId: `m${n}`,
    rootId: null,
    conversation: {
      id: "c1",
      kind: "project",
      project: { id: "p1", key: "ACME", name: "ACME Portal" },
    },
    author: { id: "alice", name: "Alice Example", image: null, status: null },
    via: null,
    createdAt: new Date().toISOString(),
    text: `text ${n}`,
    ...over,
  });
  const serve = (answer: (before: string | null) => unknown) => {
    const fetched = vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input), "http://localhost:3000");
      const body = await answer(url.searchParams.get("before"));
      return body instanceof Response ? body : Response.json(body);
    });
    vi.stubGlobal("fetch", fetched);
    return fetched;
  };

  it("lists who wrote what where, and opens the message or its thread", async () => {
    serve(
      (): ChatIssueDiscussions => ({
        discussions: [
          discussion(2, {
            rootId: "r1",
            conversation: { id: "g", kind: "general", project: null },
            author: null,
          }),
          discussion(1),
        ],
        next: null,
      })
    );
    await show(<IssueDiscussions issueId="i1" />);
    expect(container.querySelector("h2")?.textContent).toBe(
      "Discussed in chat"
    );
    const [inThread, inChannel] = links();
    expect(inThread?.getAttribute("href")).toBe("/chat?c=g&t=r1&m=m2");
    expect(inThread?.textContent).toMatch(/^Deleted userGeneral.*text 2$/);
    expect(inChannel?.getAttribute("href")).toBe("/chat?c=c1&m=m1");
    expect(inChannel?.textContent).toMatch(/Alice ExampleACME Portal.*text 1$/);
    expect(container.querySelector("button")).toBeNull();
  });

  it("tells of the agent a message was sent through", async () => {
    serve(() => ({
      discussions: [
        discussion(3, { via: { channel: "assistant" } }),
        discussion(2, { via: { channel: "mcp", client: "Editor" } }),
        discussion(1),
      ],
      next: null,
    }));
    await show(<IssueDiscussions issueId="i1" />);
    const [assistant, client, person] = links().map((a) => a.textContent);
    expect(assistant).toContain("via Assistant");
    expect(client).toContain("via Editor");
    expect(person).not.toContain("via");
  });

  it("loads the older ones on request", async () => {
    serve((before) =>
      before
        ? { discussions: [discussion(1)], next: null }
        : { discussions: [discussion(2)], next: "m2" }
    );
    await show(<IssueDiscussions issueId="i1" />);
    expect(links()).toHaveLength(1);
    const more = container.querySelector("button");
    expect(more?.textContent).toBe("Load more");
    await act(async () => more?.click());
    await act(() => new Promise((resolve) => setTimeout(resolve, 20)));
    expect(links().map((a) => a.getAttribute("href"))).toEqual([
      "/chat?c=c1&m=m2",
      "/chat?c=c1&m=m1",
    ]);
  });

  it.each([
    ["there is none", () => ({ discussions: [], next: null })],
    ["chat fails", () => new Response("{}", { status: 500 })],
    ["the issue is closed to them", () => new Response("{}", { status: 404 })],
    ["chat does not answer", () => new Promise(() => {})],
  ])("is absent when %s", async (_, answer) => {
    const fetched = serve(answer);
    await show(<IssueDiscussions issueId="i1" />);
    expect(fetched).toHaveBeenCalled();
    expect(container.innerHTML).toBe("");
  });

  it("changes nothing while a comment is scrolled to", async () => {
    let n = 1;
    serve(() => ({ discussions: [discussion(n)], next: null }));
    const client = newClient();
    await show(<IssueDiscussions issueId="i1" />, english, client);
    n = 2;
    await show(<IssueDiscussions issueId="i1" hold />, english, client);
    await act(async () => {
      await client.invalidateQueries();
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    expect(container.textContent).toContain("text 1");
    await show(<IssueDiscussions issueId="i1" />, english, client);
    expect(container.textContent).toContain("text 2");
  });

  it("does not ask again for what the page has read, or failed to", async () => {
    for (const status of [200, 500]) {
      const fetched = serve(() =>
        Response.json({ discussions: [], next: null }, { status })
      );
      const client = newClient();
      await client.infiniteQuery(chatDiscussionsQuery("i1")).catch(() => {});
      await client.invalidateQueries({ refetchType: "none" });
      await show(<IssueDiscussions issueId="i1" />, english, client);
      expect(fetched).toHaveBeenCalledTimes(1);
      await act(async () => root.render(null));
    }
  });
});

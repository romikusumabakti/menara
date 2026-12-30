// @vitest-environment happy-dom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type * as React from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { IntlProvider } from "use-intl";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Markdown } from "@/components/markdown";
import { applyBranding } from "@/i18n/branding";
import enMessages from "../messages/en.json";

const messages = applyBranding(enMessages, {
  appName: "Menara",
  companyName: null,
  allowedEmailDomain: "example.com",
});

vi.mock("@/i18n/navigation", () => ({
  usePathname: () => "/en/assistant",
  Link: ({
    href,
    children,
    ...rest
  }: {
    href: string;
    children?: React.ReactNode;
  }) => (
    <a href={href} {...rest}>
      {children}
    </a>
  ),
}));
vi.mock("@/web/api/project-catalog", () => ({
  listProjectsQuery: () => ({
    queryKey: ["project-catalog", "listProjects", []],
    queryFn: () => new Promise(() => {}),
  }),
}));

import {
  MessageView,
  type ShownMessage,
} from "@/web/components/assistant/message-view";

const message = (
  role: "user" | "assistant",
  content: string
): ShownMessage => ({
  id: "m1",
  role,
  content,
  status: "done",
  errorCode: null,
  sources: null,
  attachmentIds: [],
  files: [],
  createdAt: "2026-11-16T01:00:00Z",
  toolCalls: [],
  rating: null,
  context: null,
  subject: null,
  parts: null,
});

let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

async function render(m: ShownMessage) {
  const client = new QueryClient();
  client.setQueryData(
    ["project-catalog", "listProjects", []],
    [{ id: "p1", key: "ACME", name: "Acme Membership" }]
  );
  await mount(<MessageView message={m} />, client);
}

async function mount(node: React.ReactNode, client = new QueryClient()) {
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => {
    root.render(
      <QueryClientProvider client={client}>
        <IntlProvider locale="en" messages={messages} timeZone="UTC">
          {node}
        </IntlProvider>
      </QueryClientProvider>
    );
  });
}

describe("MessageView markdown", () => {
  it("renders a question as markdown and keeps its line breaks", async () => {
    await render(message("user", "**bold**\nline two"));
    const bubble = container.querySelector("[data-markdown]")?.parentElement;
    expect(container.querySelector("strong")?.textContent).toBe("bold");
    expect(container.querySelectorAll("br")).toHaveLength(1);
    expect(bubble?.className).not.toContain("whitespace-pre-wrap");
  });

  it("renders an answer list with outside markers", async () => {
    await render(message("assistant", "- one\n- two"));
    expect(container.querySelector("ul.list-outside")).not.toBeNull();
  });

  const invented = "[Acme Membership (ACME)](https://acme)";
  const hrefs = () =>
    [...container.querySelectorAll("a")].map((a) => a.getAttribute("href"));

  it("repairs an invented project link in an answer", async () => {
    await render(message("assistant", invented));
    expect(hrefs()).toEqual(["/ACME"]);
    expect(container.querySelector("a")?.getAttribute("target")).toBeNull();
  });

  it("repairs it in a step's text too", async () => {
    await render({
      ...message("assistant", ""),
      status: "streaming",
      parts: [
        { type: "text", text: invented },
        {
          type: "dynamic-tool",
          toolName: "list_projects",
          toolCallId: "t1",
          state: "output-available",
          input: {},
          output: {},
        },
      ],
    });
    expect(hrefs()).toEqual(["/ACME"]);
  });

  it("repairs a shown answer once the projects load", async () => {
    const client = new QueryClient();
    await mount(
      <MessageView message={message("assistant", invented)} />,
      client
    );
    expect(hrefs()).toEqual([]);
    await act(async () => {
      client.setQueryData(
        ["project-catalog", "listProjects", []],
        [{ id: "p1", key: "ACME", name: "Acme Membership" }]
      );
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(hrefs()).toEqual(["/ACME"]);
  });

  it("leaves the user's own question as written", async () => {
    await render(message("user", invented));
    expect(hrefs()[0]).toMatch(/^https:\/\/acme/);
  });

  it("leaves Markdown without linkProjects as written", async () => {
    await mount(<Markdown mode="static" content={invented} />);
    expect(hrefs()[0]).toMatch(/^https:\/\/acme/);
  });
});

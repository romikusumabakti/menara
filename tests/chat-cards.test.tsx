// @vitest-environment happy-dom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { IntlProvider } from "use-intl";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ChatCard } from "@/lib/chat/types";
import { MessageCards } from "@/web/components/chat/message-cards";
import arabic from "../messages/ar.json";
import english from "../messages/en.json";

// The cards under a message.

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

const show = async (node: React.ReactNode, messages = english) => {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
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

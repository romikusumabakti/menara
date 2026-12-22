// @vitest-environment happy-dom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { toast } from "sonner";
import { IntlProvider } from "use-intl";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ME_QUERY_KEY } from "@/web/query-client";
import enMessages from "../messages/en.json";

const api = vi.hoisted(() => ({ rateAnswer: vi.fn() }));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock("@/web/api/assistant", () => ({
  getAllowanceQuery: () => ({
    queryKey: ["assistant", "getAllowance"],
    queryFn: () => new Promise(() => {}),
  }),
  // Never settles: the thread shows only what the cache was given.
  getConversationQuery: (id: string) => ({
    queryKey: ["assistant", "getConversation", [id]],
    queryFn: () => new Promise(() => {}),
  }),
  ...api,
}));
vi.mock("@/web/api/assistant-transport", () => ({
  AssistantChatTransport: class {},
}));
vi.mock("@/web/api/project-catalog", () => ({
  listProjectsQuery: () => ({
    queryKey: ["project-catalog", "listProjects", []],
    queryFn: () => new Promise(() => {}),
  }),
}));

import { ChatThread } from "@/web/components/assistant/chat-thread";

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const t = enMessages.assistant;
const KEY = ["assistant", "getConversation", ["c1"]];

type Rating = { rating: "up" | "down"; comment: string | null } | null;

let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
let queryClient: QueryClient;

beforeEach(() => {
  api.rateAnswer.mockReset().mockResolvedValue({ id: "a1" });
  vi.mocked(toast.error).mockReset();
  queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity } },
  });
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  document.body.innerHTML = "";
});

function seed({
  rating = null,
  temporary = false,
  status = "done",
  errorCode = null,
}: {
  rating?: Rating;
  temporary?: boolean;
  status?: string;
  errorCode?: string | null;
} = {}) {
  queryClient.setQueryData(KEY, {
    id: "c1",
    title: "Chat",
    temporary,
    drafts: [],
    messages: [
      {
        id: "a1",
        role: "assistant",
        content: "An answer.",
        parts: null,
        status,
        errorCode,
        sources: [],
        toolCalls: [],
        files: [],
        attachmentIds: [],
        context: null,
        rating,
      },
    ],
  });
}

const cachedRating = () =>
  queryClient.getQueryData<{ messages: { rating: Rating }[] }>(KEY)?.messages[0]
    ?.rating;

async function render() {
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () =>
    root.render(
      <QueryClientProvider client={queryClient}>
        <IntlProvider locale="en" messages={enMessages} timeZone="Asia/Jakarta">
          <ChatThread conversationId="c1" />
        </IntlProvider>
      </QueryClientProvider>
    )
  );
}

const button = (label: string) =>
  [...document.querySelectorAll("button")].find(
    (b) =>
      b.textContent?.trim() === label || b.getAttribute("aria-label") === label
  );
const up = () => button(t.rateUp);
const down = () => button(t.rateDown);
const pressed = (b: HTMLButtonElement | undefined) =>
  b?.getAttribute("aria-pressed");
const field = () => document.querySelector("textarea");
const press = async (b: HTMLButtonElement | undefined) => {
  expect(b).toBeDefined();
  await act(async () => b?.click());
  // The popover moves focus on the next frame.
  await act(() => new Promise((r) => setTimeout(r, 50)));
};
const type = async (value: string) => {
  const set = Object.getOwnPropertyDescriptor(
    HTMLTextAreaElement.prototype,
    "value"
  )?.set;
  await act(async () => {
    set?.call(field(), value);
    field()?.dispatchEvent(new Event("input", { bubbles: true }));
  });
};
const sent = () => api.rateAnswer.mock.calls.map(([input]) => input);

describe("rating an answer", () => {
  it.each([
    ["a done answer", { status: "done" }],
    ["a failed answer", { status: "failed", errorCode: "assistant.failed" }],
  ])("offers two unpressed buttons on %s", async (_name, data) => {
    seed(data);
    await render();
    expect(pressed(up())).toBe("false");
    expect(pressed(down())).toBe("false");
  });

  it.each([
    ["a stopped answer", { status: "failed", errorCode: "assistant.stopped" }],
    ["an answer awaiting approval", { status: "awaiting_approval" }],
    ["a temporary chat", { temporary: true }],
  ])("offers none for %s", async (_name, data) => {
    seed(data);
    await render();
    expect(up()).toBeUndefined();
    expect(down()).toBeUndefined();
  });

  it("offers none to an admin impersonating the owner, whom the API refuses", async () => {
    queryClient.setQueryData(ME_QUERY_KEY, {
      session: { impersonated: true },
    });
    seed();
    await render();
    expect(up()).toBeUndefined();
  });

  it("stores up, and pressing it again clears it", async () => {
    seed();
    await render();
    await press(up());
    expect(sent()).toEqual([{ messageId: "a1", rating: "up" }]);
    expect(pressed(up())).toBe("true");
    expect(cachedRating()).toEqual({ rating: "up", comment: null });
    expect(field()).toBeNull();

    await press(up());
    expect(sent()[1]).toEqual({ messageId: "a1", rating: null });
    expect(pressed(up())).toBe("false");
    expect(cachedRating()).toBeNull();
  });

  it("stores down at once, then sends the comment with it", async () => {
    seed();
    await render();
    await press(down());
    expect(sent()).toEqual([{ messageId: "a1", rating: "down" }]);
    expect(pressed(down())).toBe("true");
    expect(document.activeElement).toBe(field());
    expect(field()?.maxLength).toBe(1000);
    expect(document.body.textContent).toContain(t.rateCommentHint);

    await type("  Wrong module  ");
    await press(button(t.rateSave));
    expect(sent()[1]).toEqual({
      messageId: "a1",
      rating: "down",
      comment: "Wrong module",
    });
    expect(cachedRating()).toEqual({
      rating: "down",
      comment: "Wrong module",
    });
    expect(field()).toBeNull();
    // Back to the button that opened it.
    expect(document.activeElement).toBe(down());
  });

  it("reopens a comment prefilled, keeping the rating when closed unsent", async () => {
    seed({ rating: { rating: "down", comment: "Old note" } });
    await render();
    await press(button(t.rateCommentOpen));
    expect(field()?.value).toBe("Old note");
    await act(async () => {
      field()?.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Escape", bubbles: true })
      );
    });
    await act(() => new Promise((r) => setTimeout(r, 50)));
    expect(field()).toBeNull();
    expect(pressed(down())).toBe("true");
    expect(document.activeElement).toBe(button(t.rateCommentOpen));
    expect(sent()).toEqual([]);

    await press(down());
    expect(sent()).toEqual([{ messageId: "a1", rating: null }]);
    expect(cachedRating()).toBeNull();
    expect(button(t.rateCommentOpen)).toBeUndefined();
  });

  it("ignores presses while a request runs", async () => {
    let settle = () => {};
    api.rateAnswer.mockImplementation(
      () => new Promise<void>((resolve) => (settle = resolve))
    );
    seed();
    await render();
    await press(up());
    await press(up());
    await press(down());
    expect(sent()).toHaveLength(1);
    expect(pressed(up())).toBe("true");
    expect(up()?.getAttribute("aria-disabled")).toBe("true");
    expect(field()).toBeNull();

    await act(async () => settle());
    await act(() => new Promise((r) => setTimeout(r, 50)));
    await press(down());
    expect(sent()).toHaveLength(2);
  });

  it("leaves the other chats' requests and data alone", async () => {
    const other = ["assistant", "getConversation", ["c2"]];
    let signal: AbortSignal | undefined;
    void queryClient
      .fetchQuery({
        queryKey: other,
        queryFn: (context) => {
          signal = context.signal;
          return new Promise(() => {});
        },
      })
      .catch(() => {});
    seed();
    await render();
    await press(up());
    expect(cachedRating()).toEqual({ rating: "up", comment: null });
    expect(signal?.aborted).toBe(false);
    expect(queryClient.getQueryState(other)?.fetchStatus).toBe("fetching");
  });

  it("restores the previous rating and says so when the request fails", async () => {
    api.rateAnswer.mockRejectedValue(new Error("offline"));
    seed({ rating: { rating: "down", comment: "Old note" } });
    await render();
    await press(up());
    expect(pressed(up())).toBe("false");
    expect(pressed(down())).toBe("true");
    expect(cachedRating()).toEqual({ rating: "down", comment: "Old note" });
    expect(toast.error).toHaveBeenCalledWith(t.rateFailed);
  });

  it("keeps the typed comment open when sending it fails", async () => {
    seed({ rating: { rating: "down", comment: null } });
    await render();
    await press(button(t.rateCommentOpen));
    api.rateAnswer.mockRejectedValue(new Error("offline"));
    await type("Wrong module");
    await press(button(t.rateSave));
    expect(field()?.value).toBe("Wrong module");
    expect(cachedRating()).toEqual({ rating: "down", comment: null });
    expect(toast.error).toHaveBeenCalledWith(t.rateFailed);
  });
});

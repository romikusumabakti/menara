import { QueryObserver } from "@tanstack/react-query";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  createConversation,
  editLastQuestion,
  retryAnswer,
  sendMessage,
  stopAnswer,
} from "@/web/api/assistant";
import { queryClient } from "@/web/query-client";

// The chat's own requests settle with the server's answer. Any other change
// waits until every query on screen has been read again, and beside a page
// one of those can be slow (a log, a list from a server).

const ID = "8b9d7a10-1c2d-4e5f-8a9b-0c1d2e3f4a5b";
const pageRead = vi.fn(() => new Promise<never>(() => {}));
let leavePage: () => void;

beforeEach(() => {
  vi.stubGlobal("window", {
    location: { pathname: "/en/projects", search: "" },
  });
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => Response.json({ id: ID }))
  );
  const page = new QueryObserver(queryClient, {
    queryKey: ["issues", "listIssues"],
    queryFn: pageRead,
    initialData: [],
    staleTime: Number.POSITIVE_INFINITY,
  });
  leavePage = page.subscribe(() => {});
});

afterEach(() => {
  leavePage();
  queryClient.clear();
  pageRead.mockClear();
  vi.unstubAllGlobals();
});

it.each([
  ["creating a chat", () => createConversation()],
  [
    "a question",
    () =>
      sendMessage({
        conversationId: ID,
        text: "Why?",
        context: { kind: "auto" },
      }),
  ],
  ["a retry", () => retryAnswer(ID)],
  ["an edit", () => editLastQuestion({ conversationId: ID, text: "Why?" })],
  ["a stop", () => stopAnswer(ID)],
])("%s does not wait for the page's queries", async (_name, call) => {
  const settled = await Promise.race([
    call().then(() => "settled"),
    new Promise((resolve) => setTimeout(() => resolve("held"), 100)),
  ]);
  expect(settled).toBe("settled");
  expect(pageRead).not.toHaveBeenCalled();
});

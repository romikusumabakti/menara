// @vitest-environment happy-dom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { toast } from "sonner";
import { IntlProvider } from "use-intl";
import { expect, it, vi } from "vitest";
import { addCommentReaction } from "@/web/api/issues";
import { ME_QUERY_KEY } from "@/web/query-client";
import { CommentReactions } from "@/web/routes/$locale/_app/-components/project/comment-reactions";
import messages from "../messages/en.json";

vi.mock("sonner", () => ({ toast: { error: vi.fn() } }));
vi.mock("@/web/api/issues", () => ({
  addCommentReaction: vi.fn(),
  removeCommentReaction: vi.fn(),
}));

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const ISSUE = ["issues", "getIssueDetail", "issue"];
const reaction = (emoji: string) => ({
  emoji,
  count: 1,
  mine: false,
  names: ["Bob"],
});
const reactions = [reaction("👍"), reaction("🎉")];
const detail = { id: "issue", comments: [{ id: "comment", reactions }] };

it.each([
  ["is saved", false],
  ["fails", true],
])(
  "a reaction on its way %s after a sign-out: nothing of it for the next person",
  async (_, fails) => {
    vi.clearAllMocks();
    const client = new QueryClient();
    client.setQueryData(ME_QUERY_KEY, { user: { id: "mia", name: "Mia" } });
    client.setQueryData(ISSUE, detail);
    let settle = () => {};
    vi.mocked(addCommentReaction).mockImplementation(
      () =>
        new Promise((resolve, reject) => {
          settle = () =>
            fails
              ? reject(new Error("Failed to fetch"))
              : resolve({
                  success: true,
                  reactions: [{ ...reaction("👍"), count: 2, mine: true }],
                });
        })
    );
    const container = document.createElement("div");
    const root = createRoot(container);
    await act(async () =>
      root.render(
        <IntlProvider locale="en" messages={messages} timeZone="UTC">
          <QueryClientProvider client={client}>
            <CommentReactions
              issueId="issue"
              commentId="comment"
              reactions={reactions}
            />
          </QueryClientProvider>
        </IntlProvider>
      )
    );
    const pills = container.querySelectorAll<HTMLElement>(
      '[data-slot="reaction-pill"]'
    );
    for (const pill of pills) await act(async () => pill.click());
    expect(addCommentReaction).toHaveBeenCalledTimes(1);

    // Signing in again in the same tab forgets every query, not mutations.
    await act(async () => root.unmount());
    client.removeQueries();
    client.setQueryData(ME_QUERY_KEY, { user: { id: "bob", name: "Bob" } });
    const other = [...ISSUE, "again"];
    client.setQueryData(other, detail);
    await act(async () => {
      settle();
      await new Promise((resolve) => setTimeout(resolve, 20));
    });

    expect(addCommentReaction).toHaveBeenCalledTimes(1);
    expect(toast.error).not.toHaveBeenCalled();
    expect(client.getQueryData(ISSUE)).toBeUndefined();
    expect(client.getQueryData(other)).toBe(detail);
    client.clear();
  }
);

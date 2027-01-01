// @vitest-environment happy-dom
// A comment's Jira push state on the issue page: "Sending to Jira…" while
// its push is queued, "Not sent to Jira · Retry" after it failed (the reason
// as the tooltip), Retry calling the retry endpoint, and nothing for a
// comment that is in Jira or never needed it. Same harness as
// issue-comment-menu.test.tsx.
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { IntlProvider } from "use-intl";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "@/web/api/client";
import type { IssueDetail } from "@/web/api/issues";
import messages from "../messages/en.json";

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const toast = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn() }));
// They read their own data (tests/chat-cards, tests/chat-discuss).
vi.mock("@/web/components/chat/issue-discussions", () => ({
  IssueDiscussions: () => null,
}));
vi.mock("@/web/components/chat/discuss-in-chat", () => ({
  DiscussInChatButton: () => null,
  useDiscussInChat: () => null,
}));
vi.mock("sonner", () => ({ toast }));
vi.mock("@/i18n/navigation", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  Link: ({ href, children }: { href: string; children?: React.ReactNode }) => (
    <a href={href}>{children}</a>
  ),
  useRouter: () => ({ refresh: vi.fn() }),
}));

const updateComment = vi.fn();
const deleteComment = vi.fn();
const retryCommentPush = vi.fn();
vi.mock("@/web/api/issues", () => ({
  updateIssue: vi.fn(),
  addComment: vi.fn(),
  addCommentReaction: vi.fn(),
  removeCommentReaction: vi.fn(),
  updateComment: (...args: unknown[]) => updateComment(...args),
  deleteComment: (...args: unknown[]) => deleteComment(...args),
  retryCommentPush: (...args: unknown[]) => retryCommentPush(...args),
}));
vi.mock("@/web/api/labels", () => ({ setIssueLabels: vi.fn() }));
vi.mock("@/web/api/test-runs", () => ({ recordTestRun: vi.fn() }));
vi.mock("@/web/api/issue-attachments", () => ({
  deleteIssueAttachment: vi.fn(),
  uploadCommentAttachment: vi.fn(),
}));
vi.mock("@/web/api/knowledge", () => ({
  listTreeNodesQuery: () => ({
    queryKey: ["knowledge", "listTreeNodes", []],
    queryFn: async () => [],
  }),
}));

const { IssueDetailClient } = await import(
  "../web/routes/$locale/_app/-components/project/issue-detail-client"
);

const ISSUE_ID = "00000000-0000-4000-8000-0000000000a1";
const PROJECT = "00000000-0000-4000-8000-0000000000b1";
const ME = "00000000-0000-4000-8000-0000000000f1";
const T0 = "2026-11-19T08:00:00.000Z";
const JIRA_URL = "https://acme.example.com/browse/BETA-7";

const cid = (n: number) =>
  `00000000-0000-4000-8000-0000000001${String(n).padStart(2, "0")}`;

type Comment = IssueDetail["comments"][number];

function comment(n: number, over: Partial<Comment> = {}): Comment {
  return {
    id: cid(n),
    issueId: ISSUE_ID,
    parentId: null,
    authorId: ME,
    author: { id: ME, name: "Rina Hartono", image: null },
    body: `Comment ${n}`,
    createdAt: T0,
    editedAt: null,
    deletedAt: null,
    jiraCommentId: null,
    origin: "menara",
    pushState: null,
    pushError: null,
    canEdit: true,
    reactions: [],
    ...over,
  } as unknown as Comment;
}

function issueFixture(comments: Comment[]) {
  return {
    id: ISSUE_ID,
    number: 12,
    title: "Checkout total off by one",
    description: "",
    status: "open",
    priority: "medium",
    type: "bug",
    projectId: PROJECT,
    environmentId: null,
    assigneeId: null,
    parentId: null,
    jiraKey: "BETA-7",
    createdAt: T0,
    updatedAt: T0,
    project: { id: PROJECT, name: "Storefront", key: "SHOP" },
    environment: null,
    assignee: null,
    createdBy: { id: ME, name: "Rina Hartono", image: null },
    comments,
    labels: [],
    parent: null,
    children: [],
    jiraStatusMap: null,
    events: [],
  } as unknown as IssueDetail;
}

let container: HTMLDivElement;
let root: Root;
let queryClient: QueryClient;
const writeText = vi.fn();

beforeEach(() => {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  updateComment.mockReset();
  deleteComment.mockReset();
  retryCommentPush.mockReset();
  toast.success.mockReset();
  toast.error.mockReset();
  writeText.mockReset();
  writeText.mockResolvedValue(undefined);
  Object.defineProperty(navigator, "clipboard", {
    value: { writeText },
    configurable: true,
  });
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  document.body.innerHTML = "";
});

type Props = React.ComponentProps<typeof IssueDetailClient>;

function ui(props: Partial<Props>) {
  return (
    <QueryClientProvider client={queryClient}>
      <IntlProvider locale="en" messages={messages} timeZone="UTC">
        <IssueDetailClient
          issue={issueFixture([])}
          users={[{ id: ME, name: "Rina Hartono", image: null }]}
          environments={[]}
          siblings={[]}
          attachments={[]}
          testRuns={[]}
          allLabels={[]}
          canEdit
          jiraUrl={JIRA_URL}
          viewerId={ME}
          onReload={async () => issueFixture([])}
          {...props}
        />
      </IntlProvider>
    </QueryClientProvider>
  );
}

async function settle() {
  for (let i = 0; i < 3; i++) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
  }
}

async function mount(props: Partial<Props> = {}) {
  await act(async () => {
    root.render(ui(props));
  });
  await settle();
}

async function click(el: Element | null | undefined) {
  if (!el) throw new Error("element not found");
  await act(async () => (el as HTMLElement).click());
  await settle();
}

const t = messages.issues;
const commentEl = (id: string) =>
  document.getElementById(`comment-${id}`) as HTMLElement;
const buttonByText = (label: string, scope: ParentNode = document) =>
  [...scope.querySelectorAll("button")].find(
    (b) => b.textContent?.trim() === label
  );

const pushState = (id: string) =>
  commentEl(id).querySelector('[data-slot="comment-push-state"]');

describe("the push state of a comment", () => {
  it("shows Not sent to Jira with Retry when the push failed, the reason as the tooltip", async () => {
    const failed = comment(1, {
      pushState: "failed",
      pushError: "jiraAttachmentUploadFailed",
    } as Partial<Comment>);
    await mount({ issue: issueFixture([failed]) });
    const badge = pushState(failed.id);
    expect(badge?.getAttribute("data-state")).toBe("failed");
    expect(badge?.textContent).toContain(t.commentPushFailed);
    expect(badge?.getAttribute("title")).toBe(
      messages.actionErrors.jiraAttachmentUploadFailed
    );
    retryCommentPush.mockResolvedValue({ id: failed.id, pushState: "pending" });
    await click(buttonByText(t.commentPushRetry, badge as Element));
    expect(retryCommentPush).toHaveBeenCalledWith({ commentId: failed.id });
    expect(toast.error).not.toHaveBeenCalled();
  });

  it("toasts the server's refusal when Retry is refused", async () => {
    const failed = comment(1, {
      pushState: "failed",
      pushError: "jiraUnavailable",
    } as Partial<Comment>);
    await mount({ issue: issueFixture([failed]) });
    retryCommentPush.mockRejectedValue(
      new ApiError(
        409,
        "This comment is not waiting for a retry.",
        "commentPushNotFailed"
      )
    );
    await click(
      buttonByText(t.commentPushRetry, pushState(failed.id) as Element)
    );
    expect(toast.error).toHaveBeenCalledWith(
      "This comment is not waiting for a retry."
    );
  });

  it("shows Sending to Jira while the push is pending, without Retry", async () => {
    const pending = comment(1, { pushState: "pending" } as Partial<Comment>);
    await mount({ issue: issueFixture([pending]) });
    const badge = pushState(pending.id);
    expect(badge?.textContent).toBe(t.commentPushPending);
    expect(buttonByText(t.commentPushRetry, badge as Element)).toBeUndefined();
  });

  it("offers no Retry to a viewer who may not write the issue", async () => {
    const failed = comment(1, {
      pushState: "failed",
      pushError: "jiraUnavailable",
    } as Partial<Comment>);
    await mount({ issue: issueFixture([failed]), canEdit: false });
    const badge = pushState(failed.id);
    expect(badge?.textContent).toContain(t.commentPushFailed);
    expect(buttonByText(t.commentPushRetry, badge as Element)).toBeUndefined();
  });

  it("offers Retry on a push pending for over 5 minutes, to writers only", async () => {
    const stuck = comment(1, {
      pushState: "pending",
      pushStateAt: new Date(Date.now() - 6 * 60_000).toISOString(),
    } as Partial<Comment>);
    const recent = comment(2, {
      pushState: "pending",
      pushStateAt: new Date(Date.now() - 60_000).toISOString(),
    } as Partial<Comment>);
    await mount({ issue: issueFixture([stuck, recent]) });
    const badge = pushState(stuck.id);
    expect(badge?.textContent).toContain(t.commentPushPending);
    retryCommentPush.mockResolvedValue({ id: stuck.id, pushState: "pending" });
    await click(buttonByText(t.commentPushRetry, badge as Element));
    expect(retryCommentPush).toHaveBeenCalledWith({ commentId: stuck.id });
    expect(
      buttonByText(t.commentPushRetry, pushState(recent.id) as Element)
    ).toBeUndefined();

    act(() => root.unmount());
    root = createRoot(container);
    await mount({ issue: issueFixture([stuck]), canEdit: false });
    expect(
      buttonByText(t.commentPushRetry, pushState(stuck.id) as Element)
    ).toBeUndefined();
  });

  it("shows nothing for a comment that is in Jira", async () => {
    const done = comment(1, { jiraCommentId: "10042" });
    await mount({ issue: issueFixture([done]) });
    expect(pushState(done.id)).toBeNull();
  });
});

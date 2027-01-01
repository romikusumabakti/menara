// @vitest-environment happy-dom
// A comment's ⋯ menu on the issue page (Copy link always; Edit and Delete for
// the author; Open in Jira when the comment is in Jira), inline edit with
// "(edited)", delete behind a confirm dialog leaving "Comment deleted", and
// the permalink `?comment=<id>`: it opens a collapsed thread, focuses and
// highlights the comment, or toasts when the comment is gone.
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { Editor } from "@tiptap/react";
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
// It reads its own data (tests/chat-cards.test.tsx).
vi.mock("@/web/components/chat/issue-discussions", () => ({
  IssueDiscussions: () => null,
}));
// It reads its own data (tests/chat-discuss.test.tsx).
vi.mock("@/web/components/chat/discuss-in-chat", () => ({
  DiscussInChatButton: () => null,
  useDiscussInChat: () => null,
}));
vi.mock("@/web/api/issues", () => ({
  updateIssue: vi.fn(),
  addComment: vi.fn(),
  addCommentReaction: vi.fn(),
  removeCommentReaction: vi.fn(),
  updateComment: (...args: unknown[]) => updateComment(...args),
  deleteComment: (...args: unknown[]) => deleteComment(...args),
}));
vi.mock("@/web/api/labels", () => ({ setIssueLabels: vi.fn() }));
vi.mock("@/web/api/test-runs", () => ({ recordTestRun: vi.fn() }));
vi.mock("@/web/api/issue-attachments", () => ({
  deleteIssueAttachment: vi.fn(),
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
const OTHER = "00000000-0000-4000-8000-0000000000d1";
const T0 = "2026-11-19T08:00:00.000Z";
const T1 = "2026-11-19T09:30:00.000Z";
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
const menuButton = (id: string) =>
  commentEl(id).querySelector(
    `button[aria-label="${t.commentActions}"]`
  ) as HTMLElement | null;
const menuItems = () =>
  [...document.querySelectorAll('[role="menuitem"]')].map((el) =>
    el.textContent?.trim()
  );
const menuItem = (label: string) =>
  [...document.querySelectorAll('[role="menuitem"]')].find(
    (el) => el.textContent?.trim() === label
  );
const buttonByText = (label: string, scope: ParentNode = document) =>
  [...scope.querySelectorAll("button")].find(
    (b) => b.textContent?.trim() === label
  );

describe("the ⋯ menu", () => {
  it("offers the author Copy link, Edit, Delete and Open in Jira", async () => {
    const mine = comment(1, { jiraCommentId: "10042" });
    await mount({ issue: issueFixture([mine]) });
    await click(menuButton(mine.id));
    expect(menuItems()).toEqual([
      t.commentCopyLink,
      t.commentEdit,
      t.commentOpenInJira,
      t.commentDelete,
    ]);
    expect(menuItem(t.commentOpenInJira)?.getAttribute("href")).toBe(
      `${JIRA_URL}?focusedCommentId=10042`
    );
  });

  it("offers someone else's comment Copy link and Open in Jira only", async () => {
    const theirs = comment(1, {
      authorId: OTHER,
      author: { id: OTHER, name: "Bea Example", image: null },
      jiraCommentId: "10043",
      canEdit: false,
    } as Partial<Comment>);
    await mount({ issue: issueFixture([theirs]) });
    await click(menuButton(theirs.id));
    expect(menuItems()).toEqual([t.commentCopyLink, t.commentOpenInJira]);
  });

  it("offers a tombstone Copy link only, without Reply or reactions", async () => {
    const gone = comment(1, {
      body: "",
      deletedAt: T1,
      jiraCommentId: "10044",
      canEdit: false,
    } as Partial<Comment>);
    const reply = comment(2, { parentId: gone.id, body: "Still here" });
    await mount({ issue: issueFixture([gone, reply]) });
    expect(commentEl(gone.id).textContent).toContain(t.commentDeletedText);
    expect(
      commentEl(gone.id).querySelector(`button[aria-label="${t.addReaction}"]`)
    ).toBeNull();
    expect(document.querySelector('button[aria-label^="Reply to"]')).toBeNull();
    // The live reply keeps its reactions button.
    expect(
      commentEl(reply.id).querySelector(`button[aria-label="${t.addReaction}"]`)
    ).not.toBeNull();
    await click(menuButton(gone.id));
    expect(menuItems()).toEqual([t.commentCopyLink]);
  });

  it("copies the comment's permalink", async () => {
    const mine = comment(1);
    await mount({ issue: issueFixture([mine]) });
    await click(menuButton(mine.id));
    await click(menuItem(t.commentCopyLink));
    expect(writeText).toHaveBeenCalledWith(
      `${window.location.origin}/en/SHOP/issues/12?comment=${mine.id}`
    );
    expect(toast.success).toHaveBeenCalledWith(t.commentLinkCopied);
  });
});

describe("inline edit", () => {
  const editorOf = (id: string) =>
    commentEl(id).querySelector(".ProseMirror") as
      | (HTMLElement & { editor: Editor })
      | null;

  async function openEditor(id: string) {
    await click(menuButton(id));
    await click(menuItem(t.commentEdit));
    await vi.waitFor(() => {
      if (!editorOf(id)?.editor) throw new Error("no editor");
    });
    return (editorOf(id) as HTMLElement & { editor: Editor }).editor;
  }

  it("saves the new text and then shows (edited)", async () => {
    const mine = comment(1, { body: "Total is wrong" });
    updateComment.mockResolvedValue({ id: mine.id, editedAt: T1 });
    await mount({ issue: issueFixture([mine]) });
    const editor = await openEditor(mine.id);
    expect(editor.getText()).toBe("Total is wrong");
    await act(async () => {
      editor.commands.setContent("Total is right");
    });
    await click(buttonByText(t.save, commentEl(mine.id)));
    expect(updateComment).toHaveBeenCalledWith({
      commentId: mine.id,
      body: "Total is right",
    });
    expect(editorOf(mine.id)).toBeNull();
    // The refetch after the write brings the edited comment.
    await mount({
      issue: issueFixture([{ ...mine, body: "Total is right", editedAt: T1 }]),
    });
    expect(commentEl(mine.id).textContent).toContain("Total is right");
    expect(commentEl(mine.id).textContent).toContain(t.commentEdited);
  });

  it("cancels with Escape, keeping the comment as it was", async () => {
    const mine = comment(1, { body: "Total is wrong" });
    await mount({ issue: issueFixture([mine]) });
    const editor = await openEditor(mine.id);
    await act(async () => {
      editor.commands.setContent("Half typed");
    });
    await act(async () => {
      editor.view.dom.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "Escape",
          bubbles: true,
          cancelable: true,
        })
      );
    });
    await settle();
    expect(editorOf(mine.id)).toBeNull();
    expect(updateComment).not.toHaveBeenCalled();
    expect(commentEl(mine.id).textContent).toContain("Total is wrong");
  });

  it("offers Edit in Jira when Jira refuses the edit", async () => {
    const mine = comment(1, { jiraCommentId: "10042" });
    updateComment.mockRejectedValue(
      new ApiError(409, "Jira refused the change.", "jiraCommentRefused")
    );
    await mount({ issue: issueFixture([mine]) });
    const editor = await openEditor(mine.id);
    await act(async () => {
      editor.commands.setContent("Changed");
    });
    await click(buttonByText(t.save, commentEl(mine.id)));
    expect(toast.error).toHaveBeenCalledWith(
      "Jira refused the change.",
      expect.objectContaining({
        action: expect.objectContaining({ label: t.commentEditInJira }),
      })
    );
    // Nothing changed: the editor stays open with the user's text.
    expect(editorOf(mine.id)?.editor.getText()).toBe("Changed");
  });
});

describe("delete", () => {
  it("asks first, then shows the tombstone", async () => {
    const mine = comment(1);
    const reply = comment(2, { parentId: mine.id, canEdit: false });
    deleteComment.mockResolvedValue({ id: mine.id, mode: "tombstone" });
    await mount({ issue: issueFixture([mine, reply]) });
    await click(menuButton(mine.id));
    await click(menuItem(t.commentDelete));
    const dialog = document.querySelector('[role="alertdialog"]');
    expect(dialog?.textContent).toContain(t.commentDeleteTitle);
    expect(deleteComment).not.toHaveBeenCalled();
    await click(buttonByText(t.commentDeleteConfirm, dialog as Element));
    expect(deleteComment).toHaveBeenCalledWith({ commentId: mine.id });
    await mount({
      issue: issueFixture([
        { ...mine, body: "", deletedAt: T1, canEdit: false },
        reply,
      ]),
    });
    expect(commentEl(mine.id).textContent).toContain(t.commentDeletedText);
    expect(commentEl(reply.id).textContent).toContain("Comment 2");
  });
});

describe("permalink", () => {
  it("opens the collapsed thread, then focuses and highlights the reply", async () => {
    const rootComment = comment(1);
    const replies = [2, 3, 4, 5, 6].map((n) =>
      comment(n, { parentId: rootComment.id })
    );
    const target = replies[0] as Comment;
    await mount({
      issue: issueFixture([rootComment, ...replies]),
      focusCommentId: target.id,
    });
    await vi.waitFor(() => {
      if (document.activeElement !== commentEl(target.id)) {
        throw new Error("not focused");
      }
    });
    expect(commentEl(target.id).hasAttribute("data-highlighted")).toBe(true);
    expect(buttonByText("Show 4 more replies")).toBeUndefined();
  });

  it("tells when the linked comment is gone", async () => {
    await mount({
      issue: issueFixture([comment(1)]),
      focusCommentId: cid(99),
    });
    expect(toast.error).toHaveBeenCalledWith(t.commentNotFound);
  });
});

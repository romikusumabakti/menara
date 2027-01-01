// @vitest-environment happy-dom
// The issue page's reading aids: a compact header that appears once the title
// scrolls out of #main-content (key, title, jump links, Comment), a long
// description shown collapsed with Show more / Show less, and `c` to focus the
// comment composer from anywhere that is not a field, an editor or a dialog.
// Layout itself (sticky, real heights) is in e2e/issue-detail-layout.spec.ts;
// here the observers are stubbed and driven by hand.
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { Editor } from "@tiptap/react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { IntlProvider } from "use-intl";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { IssueDetail } from "@/web/api/issues";
import messages from "../messages/en.json";

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock("@/i18n/navigation", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  Link: ({ href, children }: { href: string; children?: React.ReactNode }) => (
    <a href={href}>{children}</a>
  ),
  useRouter: () => ({ refresh: vi.fn() }),
}));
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

// --- Observers driven by the test -------------------------------------------
type IoRecord = {
  callback: IntersectionObserverCallback;
  options?: IntersectionObserverInit;
  targets: Element[];
};
type RoRecord = { callback: ResizeObserverCallback; targets: Element[] };
let intersectionObservers: IoRecord[] = [];
let resizeObservers: RoRecord[] = [];

class StubIntersectionObserver {
  record: IoRecord;
  constructor(
    callback: IntersectionObserverCallback,
    options?: IntersectionObserverInit
  ) {
    this.record = { callback, options, targets: [] };
    intersectionObservers.push(this.record);
  }
  observe(target: Element) {
    this.record.targets.push(target);
  }
  unobserve() {}
  disconnect() {
    this.record.targets = [];
  }
  takeRecords() {
    return [];
  }
}

class StubResizeObserver {
  record: RoRecord;
  constructor(callback: ResizeObserverCallback) {
    this.record = { callback, targets: [] };
    resizeObservers.push(this.record);
  }
  observe(target: Element) {
    this.record.targets.push(target);
  }
  unobserve() {}
  disconnect() {
    this.record.targets = [];
  }
}

const { IssueDetailClient } = await import(
  "../web/routes/$locale/_app/-components/project/issue-detail-client"
);

const ISSUE_ID = "00000000-0000-4000-8000-0000000000a1";
const PROJECT = "00000000-0000-4000-8000-0000000000b1";
const USER = "00000000-0000-4000-8000-0000000000f1";
const T0 = "2026-11-19T08:00:00.000Z";

const comment = (n: number) => ({
  id: `c${n}`,
  issueId: ISSUE_ID,
  authorId: USER,
  author: { id: USER, name: "Rina Hartono", image: null },
  body: `Comment number ${n}`,
  createdAt: T0,
  jiraCommentId: null,
  reactions: [],
});

function issueFixture(over: Partial<Record<string, unknown>> = {}) {
  return {
    id: ISSUE_ID,
    number: 12,
    title: "Checkout total off by one",
    description: "Seen on staging",
    status: "open",
    priority: "medium",
    type: "bug",
    projectId: PROJECT,
    environmentId: null,
    assigneeId: null,
    parentId: null,
    jiraKey: null,
    createdAt: T0,
    updatedAt: T0,
    project: { id: PROJECT, name: "Storefront", key: "SHOP" },
    environment: null,
    assignee: null,
    createdBy: { id: USER, name: "Rina Hartono", image: null },
    comments: [comment(1), comment(2), comment(3)],
    labels: [],
    parent: null,
    children: [],
    events: [],
    ...over,
  } as unknown as IssueDetail;
}

let main: HTMLElement;
let root: Root;
let queryClient: QueryClient;
let scrolled: Element[];

beforeEach(() => {
  intersectionObservers = [];
  resizeObservers = [];
  vi.stubGlobal("IntersectionObserver", StubIntersectionObserver);
  vi.stubGlobal("ResizeObserver", StubResizeObserver);
  scrolled = [];
  Element.prototype.scrollIntoView = function (this: Element) {
    scrolled.push(this);
  };
  main = document.createElement("main");
  main.id = "main-content";
  document.body.appendChild(main);
  root = createRoot(main);
  queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
});

afterEach(() => {
  act(() => root.unmount());
  document.body.innerHTML = "";
  vi.unstubAllGlobals();
});

type Props = React.ComponentProps<typeof IssueDetailClient>;

async function mount(props: Partial<Props> = {}) {
  await act(async () => {
    root.render(
      <QueryClientProvider client={queryClient}>
        <IntlProvider locale="en" messages={messages} timeZone="UTC">
          <IssueDetailClient
            issue={issueFixture()}
            users={[{ id: USER, name: "Rina Hartono", image: null }]}
            environments={[]}
            siblings={[]}
            attachments={[]}
            testRuns={[]}
            allLabels={[]}
            canEdit
            onReload={async () => issueFixture()}
            {...props}
          />
        </IntlProvider>
      </QueryClientProvider>
    );
  });
  if (props.canEdit !== false) {
    await vi.waitFor(() => {
      if (document.querySelectorAll(".ProseMirror").length < 2) {
        throw new Error("no editors");
      }
    });
  }
  await act(async () => {});
}

const bar = () =>
  document.querySelector('[data-slot="issue-compact-bar"]') as HTMLElement;
const titleInput = () =>
  document.querySelector('textarea[aria-label="Title"]') as HTMLTextAreaElement;
const composer = () =>
  document.querySelector('[data-slot="comment-composer"]') as HTMLElement;
const editors = () =>
  [...document.querySelectorAll(".ProseMirror")] as (HTMLElement & {
    editor: Editor;
  })[];
const buttonIn = (scope: Element, name: string) =>
  [...scope.querySelectorAll("button")].find(
    (b) => b.textContent?.trim() === name
  ) as HTMLButtonElement | undefined;

/** The title observer reports the title in or out of #main-content. */
async function titleVisible(visible: boolean) {
  const io = intersectionObservers.find((o) => o.targets.length > 0);
  if (!io) throw new Error("the title is not observed");
  const target = io.targets[0] as Element;
  await act(async () => {
    io.callback(
      [
        {
          target,
          isIntersecting: visible,
          intersectionRatio: visible ? 1 : 0,
          boundingClientRect: visible
            ? ({ top: 40, bottom: 80 } as DOMRectReadOnly)
            : ({ top: -120, bottom: -80 } as DOMRectReadOnly),
          rootBounds: { top: 0, bottom: 800 } as DOMRectReadOnly,
        } as unknown as IntersectionObserverEntry,
      ],
      {} as IntersectionObserver
    );
  });
}

/** The description's content box reports a rendered height. */
async function descriptionHeight(height: number) {
  const content = document.querySelector(
    '[data-slot="description-content"]'
  ) as Element;
  const ro = resizeObservers.find((o) => o.targets.includes(content));
  if (!ro) throw new Error("the description is not measured");
  await act(async () => {
    ro.callback(
      [
        {
          target: content,
          contentRect: { height } as DOMRectReadOnly,
          borderBoxSize: [{ blockSize: height, inlineSize: 600 }],
        } as unknown as ResizeObserverEntry,
      ],
      {} as ResizeObserver
    );
  });
}

async function press(target: EventTarget, init: KeyboardEventInit) {
  await act(async () => {
    target.dispatchEvent(
      new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init })
    );
  });
  await act(async () => {});
}

const composerFocused = () =>
  composer().contains(document.activeElement) ||
  (editors().at(-1)?.editor.isFocused ?? false);

describe("compact header", () => {
  it("watches the title against #main-content", async () => {
    await mount();
    const io = intersectionObservers.find((o) => o.targets.length > 0);
    expect(io?.options?.root).toBe(main);
    expect(io?.targets[0]?.contains(titleInput())).toBe(true);
  });

  it("is hidden while the title is visible and shown once it scrolls out", async () => {
    await mount();
    expect(bar().hidden).toBe(true);
    await titleVisible(true);
    expect(bar().hidden).toBe(true);
    await titleVisible(false);
    expect(bar().hidden).toBe(false);
    expect(bar().textContent).toContain("SHOP-12");
    expect(bar().textContent).toContain("Checkout total off by one");
    await titleVisible(true);
    expect(bar().hidden).toBe(true);
  });

  it("jumps to the description and to the comments", async () => {
    await mount();
    await titleVisible(false);
    const toComments = buttonIn(bar(), "Comments (3)");
    expect(toComments).toBeDefined();
    await act(async () => toComments?.click());
    expect(scrolled.at(-1)?.getAttribute("data-slot")).toBe("issue-comments");
    // Focus follows, so the keyboard continues from the section.
    expect(document.activeElement?.getAttribute("data-slot")).toBe(
      "issue-comments"
    );
    await act(async () => buttonIn(bar(), "Description")?.click());
    expect(scrolled.at(-1)?.getAttribute("data-slot")).toBe(
      "issue-description"
    );
    expect(document.activeElement?.getAttribute("data-slot")).toBe(
      "issue-description"
    );
  });

  it("names its Comment button apart from the composer's post button", async () => {
    await mount();
    await titleVisible(false);
    expect(buttonIn(bar(), "Comment")?.getAttribute("aria-label")).toBe(
      "Write a comment"
    );
  });

  it("Comment scrolls to and focuses the composer", async () => {
    await mount();
    await titleVisible(false);
    await act(async () => buttonIn(bar(), "Comment")?.click());
    expect(scrolled.at(-1)).toBe(composer());
    expect(composerFocused()).toBe(true);
  });

  it("works with no comments and offers no Comment without issue: write", async () => {
    await mount({ issue: issueFixture({ comments: [] }), canEdit: false });
    await titleVisible(false);
    expect(buttonIn(bar(), "Comments (0)")).toBeDefined();
    expect(buttonIn(bar(), "Comment")).toBeUndefined();
  });
});

describe("c to comment", () => {
  it("focuses the composer", async () => {
    await mount();
    expect(composerFocused()).toBe(false);
    await press(document.body, { key: "c" });
    expect(composerFocused()).toBe(true);
  });

  it("does nothing while typing in the title", async () => {
    await mount();
    titleInput().focus();
    await press(titleInput(), { key: "c" });
    expect(document.activeElement).toBe(titleInput());
    expect(composerFocused()).toBe(false);
  });

  it("does nothing inside the description editor", async () => {
    await mount();
    const description = editors()[0] as HTMLElement;
    await press(description, { key: "c" });
    expect(composerFocused()).toBe(false);
  });

  it("does nothing inside a dialog", async () => {
    await mount();
    const dialog = document.createElement("div");
    dialog.setAttribute("role", "dialog");
    const inside = document.createElement("button");
    dialog.appendChild(inside);
    document.body.appendChild(dialog);
    await press(inside, { key: "c" });
    expect(composerFocused()).toBe(false);
  });

  it("does nothing with a modifier held", async () => {
    await mount();
    for (const mod of ["ctrlKey", "metaKey", "altKey", "shiftKey"] as const) {
      await press(document.body, { key: "c", [mod]: true });
    }
    expect(composerFocused()).toBe(false);
  });

  it("is off without issue: write (no composer)", async () => {
    await mount({ canEdit: false });
    await press(document.body, { key: "c" });
    expect(composer()).toBeNull();
  });
});

describe("collapsible description", () => {
  const toggle = () =>
    document.querySelector(
      '[data-slot="issue-description"] button[aria-expanded]'
    ) as HTMLButtonElement | null;
  const clip = () =>
    document.querySelector('[data-slot="description-clip"]') as HTMLElement;

  it("a short description has no Show more", async () => {
    await mount();
    await descriptionHeight(200);
    expect(toggle()).toBeNull();
    expect(clip().className).not.toContain("max-h-");
  });

  it("a tall description starts collapsed and toggles with aria-expanded", async () => {
    await mount();
    await descriptionHeight(900);
    expect(toggle()?.textContent).toBe("Show more");
    expect(toggle()?.getAttribute("aria-expanded")).toBe("false");
    expect(clip().className).toContain("max-h-[480px]");
    expect(clip().className).toContain("overflow-hidden");

    await act(async () => toggle()?.click());
    expect(toggle()?.textContent).toBe("Show less");
    expect(toggle()?.getAttribute("aria-expanded")).toBe("true");
    expect(clip().className).not.toContain("max-h-");

    scrolled = [];
    await act(async () => toggle()?.click());
    expect(toggle()?.getAttribute("aria-expanded")).toBe("false");
    // Show less leaves the reader at the toggle, not stranded far below.
    expect(scrolled).toContain(toggle());
  });

  it("does not collapse under the caret when it grows while being edited", async () => {
    await mount();
    await descriptionHeight(300);
    await act(async () => {
      editors()[0]?.editor.commands.focus("end");
    });
    expect(clip().contains(document.activeElement)).toBe(true);
    await descriptionHeight(900);
    expect(toggle()?.getAttribute("aria-expanded")).toBe("true");
    expect(clip().className).not.toContain("max-h-");
  });

  it("opens when focus moves into the collapsed editor", async () => {
    await mount();
    await descriptionHeight(900);
    await act(async () => {
      (editors()[0] as HTMLElement).dispatchEvent(
        new FocusEvent("focusin", { bubbles: true })
      );
    });
    expect(toggle()?.getAttribute("aria-expanded")).toBe("true");
    expect(clip().className).not.toContain("max-h-");
  });

  it("collapses a tall read-only description too", async () => {
    await mount({ canEdit: false });
    await descriptionHeight(900);
    expect(toggle()?.textContent).toBe("Show more");
  });

  it("a description that shrinks back under the limit loses Show more", async () => {
    await mount();
    await descriptionHeight(900);
    await descriptionHeight(300);
    expect(toggle()).toBeNull();
  });
});

describe("header and sidebar cleanup", () => {
  it("has exactly one h1 and it holds the (editable) title", async () => {
    await mount();
    const headings = document.querySelectorAll("h1");
    expect(headings).toHaveLength(1);
    expect(headings[0]?.contains(titleInput())).toBe(true);
    expect(headings[0]?.textContent).not.toContain("SHOP-12");
  });

  it("a 300-character unbroken title wraps inside the main column", async () => {
    const title = "A".repeat(300);
    await mount({
      issue: issueFixture({ title, jiraKey: "ACME-9" }),
      jiraUrl: "https://acme.atlassian.net/browse/ACME-9",
    });
    const h1 = document.querySelector("h1") as HTMLElement;
    expect(titleInput().value).toBe(title);
    expect(titleInput().className).toContain("break-words");
    expect(h1.className).toContain("min-w-0");
    const link = [...document.querySelectorAll("a")].find(
      (a) => a.textContent?.trim() === "Open in Jira"
    );
    expect(link).toBeDefined();
    expect(h1.compareDocumentPosition(link as Node)).toBe(
      Node.DOCUMENT_POSITION_FOLLOWING
    );
    // On the title's row.
    expect(h1.parentElement?.contains(link as Node)).toBe(true);
  });

  it("read-only, the title text is the h1", async () => {
    await mount({ canEdit: false });
    const headings = document.querySelectorAll("h1");
    expect(headings).toHaveLength(1);
    expect(headings[0]?.textContent).toBe("Checkout total off by one");
  });

  it("has no Issues back button", async () => {
    await mount();
    expect(
      [...document.querySelectorAll("a, button")].some(
        (el) => el.textContent?.trim() === "Issues"
      )
    ).toBe(false);
  });

  it("shows Open in Jira only for an issue that is linked", async () => {
    await mount();
    expect(document.body.textContent).not.toContain("Open in Jira");
    await act(async () => root.unmount());
    root = createRoot(main);
    await mount({
      issue: issueFixture({ jiraKey: "ACME-9" }),
      jiraUrl: "https://acme.atlassian.net/browse/ACME-9",
    });
    const link = [...document.querySelectorAll("a")].find(
      (a) => a.textContent?.trim() === "Open in Jira"
    );
    expect(link?.getAttribute("href")).toBe(
      "https://acme.atlassian.net/browse/ACME-9"
    );
    expect(link?.getAttribute("target")).toBe("_blank");
  });

  it("states who opened it and when, with the absolute time on hover", async () => {
    await mount();
    const meta = document.querySelector(
      '[data-slot="issue-meta"]'
    ) as HTMLElement;
    expect(meta.textContent).toContain("Rina Hartono opened");
    expect(meta.querySelector("time")?.getAttribute("title")).toBeTruthy();
  });

  it("drops the Created row from the sidebar and keeps Updated", async () => {
    await mount();
    const dates = document.querySelector('[data-slot="issue-dates"]');
    expect(dates?.textContent).toContain("Updated");
    expect(dates?.textContent).not.toContain("Created");
  });

  it("gives the sidebar 20rem", async () => {
    await mount();
    expect(
      document.querySelector('[data-slot="issue-layout"]')?.className
    ).toContain("@3xl/page:grid-cols-[minmax(0,1fr)_20rem]");
  });

  it("lets a long assignee name wrap to two lines instead of truncating", async () => {
    const name = "Maria Fernanda de los Angeles Hartono-Santoso Wijayakusuma";
    await mount({
      users: [{ id: USER, name, image: null }],
      issue: issueFixture({
        assigneeId: USER,
        assignee: { id: USER, name, image: null },
      }),
    });
    const aside = document.querySelector("aside") as HTMLElement;
    const value = [...aside.querySelectorAll("span")].find(
      (s) => s.textContent === name
    );
    expect(value?.className).toContain("line-clamp-2");
    expect(value?.className).not.toMatch(/(^|\s)truncate(\s|$)/);
  });

  it("lets a long parent title wrap to two lines, with the full text in the tooltip content", async () => {
    const title =
      "Rework the whole checkout pipeline so vouchers, taxes and shipping are computed on the server";
    await mount({
      siblings: [{ id: "p1", number: 3, jiraKey: null, title }],
      issue: issueFixture({
        parentId: "p1",
        parent: { id: "p1", number: 3, jiraKey: null, title },
      }),
    });
    const aside = document.querySelector("aside") as HTMLElement;
    const full = `SHOP-3 · ${title}`;
    const value = [...aside.querySelectorAll("span")].find(
      (s) => s.textContent === full
    );
    expect(value?.className).toContain("line-clamp-2");
    expect(value?.className).not.toMatch(/(^|\s)truncate(\s|$)/);
  });
});

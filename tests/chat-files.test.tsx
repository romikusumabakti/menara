// @vitest-environment happy-dom
import { QueryClientProvider } from "@tanstack/react-query";
import type { Editor } from "@tiptap/react";
import * as React from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { IntlProvider } from "use-intl";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  ChatConversationSummary,
  ChatFile,
  ChatMessage,
  ChatPerson,
} from "@/lib/chat/types";
import { chatHref } from "@/lib/nav-path";
import { applyChatEvent } from "@/web/components/chat/chat-live";
import { ChatPage } from "@/web/components/chat/chat-page";
import { forgetUnsent } from "@/web/components/chat/use-send-message";
import { queryClient as client, ME_QUERY_KEY } from "@/web/query-client";
import { signOut } from "@/web/sign-out";
import messages from "../messages/en.json";

// Files in chat: attaching, uploading, sending and showing them, over a small
// server behind fetch and uploads that the test answers itself. What a real
// browser draws is checked there.

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const router = vi.hoisted(() => ({
  href: "/chat",
  show: () => {},
  push(href: string) {
    this.href = href;
    this.show();
  },
}));
vi.mock("@/i18n/navigation", () => ({
  usePathname: () => "/chat",
  useRouter: () => ({ push: (href: string) => router.push(href) }),
  Link: ({ href, ...rest }: React.ComponentProps<"a">) => (
    <a href={href} {...rest} />
  ),
}));
vi.mock("@/lib/auth-client", () => ({
  authClient: { signOut: async () => ({}) },
}));
/** How often a list of messages was rendered. */
const lists = vi.hoisted(() => ({ rendered: 0 }));
vi.mock("@/web/components/chat/message-list", async (original) => {
  const actual =
    await original<typeof import("@/web/components/chat/message-list")>();
  const MessageList: typeof actual.MessageList = (props) => {
    lists.rendered++;
    return <actual.MessageList {...props} />;
  };
  return { ...actual, MessageList };
});
vi.mock("@/web/push-device", () => ({ forgetDevicePush: async () => {} }));

const t = messages.chat;
const tErrors = messages.actionErrors;
const tCancel = messages.common.cancel;
const MiB = 1024 * 1024;
const uuid = (n: number) =>
  `01900000-0000-7000-8000-${n.toString(16).padStart(12, "0")}`;
const GENERAL = uuid(0xa1);
const ACME = uuid(0xb1);
const NOON = Date.parse("2027-01-04T12:00:00.000Z");

const person = (id: string, name: string): ChatPerson => ({
  id,
  name,
  image: null,
  status: null,
});
const BOB = person("bob", "Bob Example");

/** An upload as the browser makes it; the test plays the server. */
class Upload extends EventTarget {
  static all: Upload[] = [];
  upload = new EventTarget();
  url = "";
  headers: Record<string, string> = {};
  body: File | null = null;
  status = 0;
  responseText = "";
  aborted = false;
  isDone = false;
  open(_method: string, url: string) {
    this.url = url;
  }
  setRequestHeader(name: string, value: string) {
    this.headers[name] = value;
  }
  send(body: File) {
    this.body = body;
    Upload.all.push(this);
  }
  abort() {
    if (this.isDone) return;
    this.isDone = true;
    this.aborted = true;
    this.dispatchEvent(new Event("abort"));
  }
  get name() {
    return decodeURIComponent(this.headers["X-File-Name"] ?? "");
  }
  async progress(loaded: number) {
    await act(async () => {
      this.upload.dispatchEvent(
        Object.assign(new Event("progress"), {
          lengthComputable: true,
          loaded,
          total: 1,
        })
      );
    });
  }
  async answer(status: number, body: unknown) {
    this.isDone = true;
    this.status = status;
    this.responseText = JSON.stringify(body);
    await act(async () => {
      this.dispatchEvent(new Event("load"));
      await vi.advanceTimersByTimeAsync(20);
    });
  }
  /** Stored, as the server answers it. */
  async done(over: Partial<ChatFile> = {}) {
    const file = fileOf({
      name: this.name,
      contentType: this.headers["Content-Type"],
      size: this.body?.size ?? 0,
      ...over,
    });
    await this.answer(200, file);
    return file;
  }
  async refuse(status: number, code: string, params?: object) {
    await this.answer(status, { error: "Words", code, params });
  }
  async drop() {
    this.isDone = true;
    await act(async () => {
      this.dispatchEvent(new Event("error"));
      await vi.advanceTimersByTimeAsync(20);
    });
  }
}
/** Those under way. */
const running = () => Upload.all.filter((u) => !u.isDone);
const uploadOf = (name: string) =>
  Upload.all.findLast((u) => u.name === name) as Upload;

let nextId = 0x20000;
let nextFile = 0xf0000;
let nextUser = 1;
let me: ChatPerson;
let stored: ChatMessage[];
let conversations: ChatConversationSummary[];
let requests: { method: string; path: string; json: Record<string, unknown> }[];
/** The answer to a send, when it is not to work. */
let refuseSend: (() => Response | Promise<Response>) | null;
/** Whether previews can be drawn. */
let canDraw: boolean;
let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
let previews: Map<string, string>;

function fileOf(over: Partial<ChatFile> = {}): ChatFile {
  const isImage = over.contentType?.startsWith("image/") ?? false;
  return {
    id: uuid(nextFile++),
    name: "notes.pdf",
    contentType: "application/pdf",
    size: 2048,
    width: isImage ? 1200 : null,
    height: isImage ? 800 : null,
    ...over,
  };
}
const files = new Map<string, ChatFile>();

function store(over: Partial<ChatMessage> = {}): ChatMessage {
  const id = uuid(nextId++);
  const message: ChatMessage = {
    id,
    conversationId: GENERAL,
    rootId: null,
    nonce: null,
    author: BOB,
    system: null,
    isSystem: false,
    via: null,
    cards: [],
    body: `text ${id.slice(-4)}`,
    files: [],
    createdAt: new Date(NOON + stored.length * 60_000).toISOString(),
    editedAt: null,
    deleted: false,
    reactions: [],
    replies: null,
    following: false,
    ...over,
  };
  stored.push(message);
  return message;
}

const page = (all: ChatMessage[], query: URLSearchParams) => ({
  messages: all.filter((m) => m.id > (query.get("after") ?? "")),
  hasOlder: false,
  hasNewer: false,
});

function answer(
  path: string,
  query: URLSearchParams,
  json: Record<string, unknown>
): unknown {
  const target = stored.find((m) => m.id === (json.id ?? query.get("id")));
  switch (path) {
    case "/api/me":
      return client.getQueryData(ME_QUERY_KEY);
    case "list-conversations":
      return conversations;
    case "list-people":
      return [BOB];
    case "get-messages":
      return page(
        stored.filter(
          (m) => m.conversationId === query.get("conversationId") && !m.rootId
        ),
        query
      );
    case "get-message":
      return target ?? null;
    case "get-thread":
      return {
        root: stored.find((m) => m.id === query.get("rootId")),
        ...page(
          stored.filter((m) => m.rootId === query.get("rootId")),
          query
        ),
        lastReadId: null,
      };
    case "list-threads":
      return {
        threads: stored
          .filter((m) => m.replies)
          .map((m) => ({
            root: m,
            conversationId: m.conversationId,
            unread: 0,
            lastReplyAt: m.createdAt,
          })),
        next: null,
      };
    case "send-message": {
      const again = stored.find((m) => m.nonce === json.nonce);
      return (
        again ??
        store({
          conversationId: json.conversationId as string,
          body: json.body as string,
          nonce: json.nonce as string,
          rootId: (json.rootId as string | undefined) ?? null,
          files: ((json.fileIds as string[] | undefined) ?? []).map(
            (id) => files.get(id) ?? fileOf({ id })
          ),
          author: me,
        })
      );
    }
    case "edit-message":
      Object.assign(target ?? {}, {
        body: json.body,
        editedAt: new Date(NOON).toISOString(),
      });
      return target ?? null;
    case "/api/home/issue-projects":
      return [];
    default:
      return { success: true };
  }
}

const sent = (path: string) =>
  requests.filter((r) => r.path === path).map((r) => r.json);
const deletedFiles = () =>
  requests.filter((r) => r.method === "DELETE").map((r) => r.path);

const tick = (ms = 10) => act(() => vi.advanceTimersByTimeAsync(ms));

function Page() {
  const [href, setHref] = React.useState(router.href);
  router.show = () => setHref(router.href);
  const query = new URL(href, "http://localhost").searchParams;
  return (
    <ChatPage
      conversationId={query.get("c")}
      threadId={query.get("t")}
      messageId={query.get("m")}
    />
  );
}

async function open(href = chatHref(GENERAL)) {
  router.href = href;
  await act(async () => {
    root.render(
      <IntlProvider locale="en" messages={messages} timeZone="UTC">
        <QueryClientProvider client={client}>
          <React.Suspense>
            <Page />
          </React.Suspense>
        </QueryClientProvider>
      </IntlProvider>
    );
    router.show();
  });
  await tick();
  await tick();
  await tick(100);
}

function signIn({ orgRole = "engineer", impersonated = false } = {}) {
  client.setQueryData(ME_QUERY_KEY, {
    user: { ...me, email: "me@example.com" },
    session: { impersonated },
    orgRole,
  });
}

const main = () => container.querySelector("main") as HTMLElement;
const pane = () =>
  container.querySelector('section[data-slot="chat-thread"]') as HTMLElement;
const composer = (within: ParentNode = main()) =>
  within.querySelector('[data-slot="chat-composer"]') as HTMLElement;
const box = (within: ParentNode = main()) =>
  composer(within).querySelector(".ProseMirror") as HTMLElement & {
    editor: Editor;
  };
const chips = (within: ParentNode = composer()) => [
  ...within.querySelectorAll<HTMLElement>("[data-file-chip]"),
];
const chip = (name: string, within?: ParentNode) =>
  chips(within).find((c) => c.querySelector("bdi")?.textContent === name);
const button = (name: string, within: ParentNode = document) =>
  [...within.querySelectorAll<HTMLElement>("button, a, [role^=menuitem]")].find(
    (b) => (b.getAttribute("aria-label") ?? b.textContent) === name
  );
const messageOf = (id: string) =>
  container.querySelector(`article[data-message="${id}"]`) as HTMLElement;
/** Those on their way or not sent. */
const unsent = () => [
  ...container.querySelectorAll<HTMLElement>("article:not([data-message])"),
];

async function click(element: Element | undefined | null) {
  expect(element).toBeTruthy();
  await act(async () => {
    (element as HTMLElement).focus();
    element?.dispatchEvent(
      new MouseEvent("click", { bubbles: true, cancelable: true })
    );
    await vi.advanceTimersByTimeAsync(20);
  });
  await tick(300);
}
async function enter(into: HTMLElement = box()) {
  await act(async () => {
    into.dispatchEvent(
      new KeyboardEvent("keydown", {
        key: "Enter",
        bubbles: true,
        cancelable: true,
      })
    );
    await vi.advanceTimersByTimeAsync(20);
  });
}
async function write(text: string, into = box()) {
  await act(async () => {
    into.editor.commands.setContent(text);
    await vi.advanceTimersByTimeAsync(400);
  });
}

const pdf = (name = "notes.pdf", size = 2048) => {
  const file = new File(["x"], name, { type: "application/pdf" });
  Object.defineProperty(file, "size", { value: size });
  return file;
};
const png = (name = "shot.png") => new File(["x"], name, { type: "image/png" });

/** Through the file picker. */
async function attach(list: File[], within: ParentNode = main()) {
  const input = composer(within).querySelector(
    '[data-testid="chat-file-input"]'
  ) as HTMLInputElement;
  Object.defineProperty(input, "files", { configurable: true, value: list });
  await act(async () => {
    input.dispatchEvent(new Event("change", { bubbles: true }));
    await vi.advanceTimersByTimeAsync(10);
  });
}
const transfer = (list: File[], text = "") => ({
  types: text ? ["Files", "text/plain"] : ["Files"],
  files: list,
  items: [],
  dropEffect: "none",
  getData: (type: string) => (type === "text/plain" ? text : ""),
});
async function dispatch(
  target: Element,
  type: string,
  key: string,
  data: object
) {
  const event = new Event(type, { bubbles: true, cancelable: true });
  Object.defineProperty(event, key, { value: data });
  await act(async () => {
    target.dispatchEvent(event);
    await vi.advanceTimersByTimeAsync(10);
  });
  return event;
}
const paste = (list: File[], text?: string) =>
  dispatch(box(), "paste", "clipboardData", transfer(list, text));
/** A drag that goes from one element to another; null is out of the window. */
const dragLeave = (from: Element, to: Element | null) =>
  act(async () => {
    const event = new Event("dragleave", { bubbles: true, cancelable: true });
    Object.defineProperty(event, "dataTransfer", { value: transfer([]) });
    Object.defineProperty(event, "relatedTarget", { value: to });
    from.dispatchEvent(event);
  });
const drop = (target: Element, list: File[]) =>
  dispatch(target, "drop", "dataTransfer", transfer(list));
const names = (within?: ParentNode) =>
  chips(within).map((c) => c.querySelector("bdi")?.textContent);

beforeEach(() => {
  vi.useFakeTimers({ now: NOON + 60 * 60_000 });
  localStorage.clear();
  Upload.all = [];
  files.clear();
  previews = new Map();
  stored = [];
  requests = [];
  refuseSend = null;
  canDraw = true;
  me = person(`uploader-${nextUser++}`, "Mia Example");
  const conversation: ChatConversationSummary = {
    id: GENERAL,
    kind: "general",
    project: null,
    people: [],
    deletedCount: 0,
    readOnly: null,
    muted: false,
    unread: false,
    count: 0,
    lastReadId: null,
    lastMessageAt: null,
  };
  conversations = [
    conversation,
    {
      ...conversation,
      id: ACME,
      kind: "project",
      project: { id: "p1", key: "ACME", name: "ACME Portal" },
    },
  ];
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    }
  );
  vi.stubGlobal("XMLHttpRequest", Upload);
  // Every picture is as large as the server says (fileOf).
  vi.stubGlobal(
    "Image",
    class extends EventTarget {
      naturalWidth = 1200;
      naturalHeight = 800;
      set src(_: string) {
        queueMicrotask(() => this.dispatchEvent(new Event("load")));
      }
    }
  );
  let made = 0;
  vi.spyOn(URL, "createObjectURL").mockImplementation((blob) => {
    const url = `blob:preview-${++made}`;
    previews.set(url, String((blob as Blob).type));
    return url;
  });
  vi.spyOn(URL, "revokeObjectURL").mockImplementation((url) => {
    previews.delete(url);
  });
  Object.defineProperty(HTMLElement.prototype, "clientHeight", {
    configurable: true,
    get: () => 500,
  });
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(
    function (this: HTMLElement) {
      return this.getAttribute("role") === "region"
        ? new DOMRect(0, 0, 800, 500)
        : new DOMRect(0, 10, 800, 20);
    }
  );
  vi.stubGlobal("fetch", async (input: string, init?: RequestInit) => {
    const url = new URL(input, "http://localhost");
    const path = url.pathname.replace("/api/chat/", "");
    const json = init?.body ? JSON.parse(String(init.body)) : {};
    requests.push({ method: init?.method ?? "GET", path, json });
    if (url.searchParams.get("preview")) {
      return canDraw
        ? new Response("drawn", { headers: { "Content-Type": "image/webp" } })
        : Response.json({ error: "No" }, { status: 502 });
    }
    if (path === "send-message" && refuseSend) return refuseSend();
    const body = answer(path, url.searchParams, json) ?? null;
    return new Response(JSON.stringify(body ?? { error: "Not found" }), {
      status: body === null ? 404 : 200,
      headers: { "Content-Type": "application/json" },
    });
  });
  client.clear();
  signIn();
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(() => signOut());
  await act(async () => root.unmount());
  await vi.runAllTimersAsync();
  container.remove();
  client.clear();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("attaching files", () => {
  it("uploads what the button's picker gives, each in its own request", async () => {
    await open();
    const picked = vi.spyOn(HTMLInputElement.prototype, "click");
    await click(button(t.attachFiles, composer()));
    expect(picked).toHaveBeenCalledOnce();

    await attach([pdf("laporan ü.pdf"), png()]);
    expect(names()).toEqual(["laporan ü.pdf", "shot.png"]);
    const [one] = Upload.all;
    expect(one?.url).toBe(`/api/chat-files?conversationId=${GENERAL}`);
    expect(one?.headers).toMatchObject({
      "Content-Type": "application/pdf",
      "X-File-Name": encodeURIComponent("laporan ü.pdf"),
    });
    expect(one?.body?.name).toBe("laporan ü.pdf");
  });

  it("takes a name with half a character and a file without a type", async () => {
    await open();
    await attach([new File(["x"], "a\ud800b")]);
    expect(Upload.all[0]?.headers).toMatchObject({
      "Content-Type": "application/octet-stream",
      "X-File-Name": encodeURIComponent("a\ufffdb"),
    });
  });

  it("takes pasted files, but the text of a paste that has both", async () => {
    await open();
    expect((await paste([png()])).defaultPrevented).toBe(true);
    expect(names()).toEqual(["shot.png"]);
    await paste([png("table.png")], "a table");
    expect(names()).toEqual(["shot.png"]);
  });

  it("takes files dropped anywhere on the messages or the box", async () => {
    const first = store();
    await open();
    const target = messageOf(first.id);
    await dispatch(target, "dragenter", "dataTransfer", transfer([]));
    expect(main().textContent).toContain(messages.files.dropFiles);
    expect(
      (await drop(target, [pdf("a.pdf"), pdf("b.pdf")])).defaultPrevented
    ).toBe(true);
    expect(main().textContent).not.toContain(messages.files.dropFiles);
    await drop(box(), [pdf("c.pdf")]);
    expect(names()).toEqual(["a.pdf", "b.pdf", "c.pdf"]);
  });

  it("takes none dropped in a dialog that was opened from a message", async () => {
    store({ files: [fileOf({ name: "plan.png", contentType: "image/png" })] });
    await open();
    await click(button("View plan.png"));
    const dialog = document.querySelector('[role="dialog"]') as Element;
    await dispatch(dialog, "dragenter", "dataTransfer", transfer([]));
    expect(main().textContent).not.toContain(messages.files.dropFiles);
    await drop(dialog, [pdf()]);
    expect(Upload.all).toEqual([]);
    expect(dialog.querySelector("img")?.getAttribute("draggable")).toBe(
      "false"
    );
  });

  it("takes none of a drag that started in the page", async () => {
    const first = store();
    await open();
    const target = messageOf(first.id);
    target.dispatchEvent(new Event("dragstart", { bubbles: true }));
    await dispatch(target, "dragenter", "dataTransfer", transfer([]));
    expect(main().textContent).not.toContain(messages.files.dropFiles);
    await drop(target, [png()]);
    expect(Upload.all).toEqual([]);
    target.dispatchEvent(new Event("dragend", { bubbles: true }));
    await drop(target, [pdf()]);
    expect(names()).toEqual(["notes.pdf"]);

    // One whose element went away meanwhile never says that it ended.
    target.dispatchEvent(new Event("dragstart", { bubbles: true }));
    target.dispatchEvent(new Event("pointermove", { bubbles: true }));
    await drop(target, [pdf("next.pdf")]);
    expect(names()).toEqual(["notes.pdf", "next.pdf"]);
  });

  it("shows where to drop until the drag leaves, whatever goes meanwhile", async () => {
    const [first, second] = [store(), store()];
    await open();
    const overlay = () =>
      main().textContent?.includes(messages.files.dropFiles) ?? false;
    const enterAt = (target: Element) =>
      dispatch(target, "dragenter", "dataTransfer", transfer([]));
    const under = document.createElement("i");
    messageOf(first.id).append(under);
    await enterAt(under);
    // It goes while the pointer is on it: nothing says that it was left.
    under.remove();
    await enterAt(messageOf(second.id));
    expect(overlay()).toBe(true);
    await enterAt(box());
    await dragLeave(messageOf(second.id), box());
    expect(overlay()).toBe(true);
    await dragLeave(box(), null);
    expect(overlay()).toBe(false);
  });

  it("does not render the messages again for the progress", async () => {
    store();
    await open();
    await attach([pdf()]);
    const before = lists.rendered;
    await uploadOf("notes.pdf").progress(0.3);
    await uploadOf("notes.pdf").progress(0.6);
    expect(lists.rendered).toBe(before);
  });

  it("does not open the keyboard of a touch screen for a file", async () => {
    await open();
    await attach([pdf("a.pdf"), pdf("b.pdf")]);
    await uploadOf("a.pdf").drop();
    vi.spyOn(window, "matchMedia").mockImplementation(
      (query) => ({ matches: query === "(pointer: coarse)" }) as MediaQueryList
    );
    await click(button("Upload a.pdf again"));
    expect(document.activeElement).not.toBe(box());
    await click(button("Remove b.pdf"));
    expect(document.activeElement).not.toBe(box());
  });

  it("uploads three at a time, and the rest wait in sight", async () => {
    await open();
    await attach([1, 2, 3, 4, 5].map((n) => pdf(`${n}.pdf`)));
    expect(running().map((u) => u.name)).toEqual(["1.pdf", "2.pdf", "3.pdf"]);
    expect(chip("4.pdf")?.textContent).toContain(messages.files.waiting);
    expect(chip("4.pdf")?.querySelector('[role="alert"]')).toBeNull();
    await uploadOf("2.pdf").done();
    expect(running().map((u) => u.name)).toEqual(["1.pdf", "3.pdf", "4.pdf"]);
    await click(button("Remove 1.pdf"));
    expect(running().map((u) => u.name)).toEqual(["3.pdf", "4.pdf", "5.pdf"]);
  });

  it("shows how far it is, and as done only once it is stored", async () => {
    await open();
    await attach([pdf()]);
    const bar = () => chip("notes.pdf")?.querySelector('[role="progressbar"]');
    await uploadOf("notes.pdf").progress(0.4);
    expect(bar()?.getAttribute("aria-valuenow")).toBe("40");
    expect(bar()?.getAttribute("aria-label")).toBe("Uploading notes.pdf");
    await uploadOf("notes.pdf").progress(1);
    expect(bar()).toBeTruthy();
    await uploadOf("notes.pdf").done();
    expect(bar()).toBeNull();
  });

  it("cancels one that is under way, and deletes one that is stored", async () => {
    await open();
    await attach([pdf("a.pdf"), pdf("b.pdf")]);
    const b = await uploadOf("b.pdf").done();
    await click(button("Remove a.pdf"));
    expect(uploadOf("a.pdf").aborted).toBe(true);
    expect(deletedFiles()).toEqual([]);
    await click(button("Remove b.pdf"));
    expect(deletedFiles()).toEqual([`/api/chat-files/${b.id}`]);
    expect(chips()).toEqual([]);
    expect(document.activeElement).toBe(box());
  });

  it("deletes one whose answer comes as it is removed", async () => {
    await open();
    await attach([pdf()]);
    // The browser has the answer already: aborting does nothing.
    vi.spyOn(Upload.prototype, "abort").mockImplementation(() => {});
    await click(button("Remove notes.pdf"));
    const file = await uploadOf("notes.pdf").done();
    expect(deletedFiles()).toEqual([`/api/chat-files/${file.id}`]);
  });

  it.each([
    [502, "attachmentUploadFailed", undefined, true],
    [429, "chatTooManyUploads", { max: 6 }, true],
    [429, "chatUploadRateLimited", { retryAfterSeconds: 9 }, true],
    [409, "chatTooManyFiles", { max: 60 }, true],
    [413, "attachmentTooLarge", undefined, false],
    [403, "chatNoOneLeft", undefined, false],
  ] as const)(
    "says why it failed: %i %s",
    async (status, code, params, canRetry) => {
      await open();
      await attach([pdf()]);
      await uploadOf("notes.pdf").refuse(status, code, params);
      const words = tErrors[code].replace(
        "{max}",
        String((params as { max?: number } | undefined)?.max)
      );
      expect(
        chip("notes.pdf")?.querySelector('[role="alert"]')?.textContent
      ).toBe(words);
      const retry = button("Upload notes.pdf again");
      expect(Boolean(retry)).toBe(canRetry);
      if (!retry) return;
      await click(retry);
      await uploadOf("notes.pdf").done();
      expect(Upload.all).toHaveLength(2);
      expect(chip("notes.pdf")?.querySelector('[role="alert"]')).toBeNull();
    }
  );

  it.each([
    ["the network", (u: Upload) => u.drop()],
    ["a proxy", (u: Upload) => u.answer(504, "<html>")],
  ])("says so when %s fails, and can be tried again", async (_, fail) => {
    await open();
    await attach([pdf()]);
    await fail(uploadOf("notes.pdf"));
    expect(chip("notes.pdf")?.textContent).toContain(t.uploadFailed);
    expect(button("Upload notes.pdf again")).toBeTruthy();
  });

  it("gives up one that stands still, not a slow one", async () => {
    await open();
    await attach([pdf()]);
    for (let n = 1; n <= 5; n++) {
      await tick(50_000);
      await uploadOf("notes.pdf").progress(n / 10);
    }
    expect(running()).toHaveLength(1);
    await tick(61_000);
    expect(running()).toHaveLength(0);
    expect(chip("notes.pdf")?.textContent).toContain(t.uploadFailed);
  });

  it("does not upload one that is too large", async () => {
    await open();
    await attach([pdf("big.pdf", 25 * MiB + 1), pdf("fits.pdf", 25 * MiB)]);
    expect(Upload.all.map((u) => u.name)).toEqual(["fits.pdf"]);
    expect(chip("big.pdf")?.textContent).toContain(tErrors.attachmentTooLarge);
    expect(button("Upload big.pdf again")).toBeUndefined();
  });

  it("takes twenty, and says so when there are more", async () => {
    await open();
    await attach(Array.from({ length: 23 }, (_, n) => pdf(`${n}.pdf`)));
    expect(chips()).toHaveLength(20);
    expect(composer().textContent).toContain(
      "A message can carry at most 20 files."
    );
    await click(button("Remove 19.pdf"));
    expect(composer().textContent).not.toContain("at most 20 files");
  });

  it("does not count one that is too large toward the twenty", async () => {
    await open();
    await attach([pdf("big.pdf", 25 * MiB + 1)]);
    await attach(Array.from({ length: 20 }, (_, n) => pdf(`${n}.pdf`)));
    expect(chips()).toHaveLength(21);
    expect(composer().textContent).not.toContain("at most 20 files");
  });

  it("offers nothing to somebody who cannot write", async () => {
    signIn({ impersonated: true });
    const first = store();
    await open();
    expect(button(t.attachFiles)).toBeUndefined();
    await drop(messageOf(first.id), [pdf()]);
    expect(Upload.all).toEqual([]);

    signIn();
    conversations = conversations.map((c) =>
      c.id === ACME
        ? {
            ...c,
            kind: "direct",
            project: null,
            people: [BOB],
            readOnly: "noOneLeft",
          }
        : c
    );
    await open(chatHref(null));
    client.clear();
    signIn();
    const other = store({ conversationId: ACME });
    await open(chatHref(ACME));
    expect(main().textContent).toContain(tErrors.chatNoOneLeft);
    expect(button(t.attachFiles)).toBeUndefined();
    await drop(messageOf(other.id), [pdf()]);
    expect(Upload.all).toEqual([]);
  });
});

describe("the box a file is in", () => {
  it("is the channel's or the thread's, never both", async () => {
    const first = store();
    await open(chatHref(GENERAL, { threadId: first.id }));
    await attach([pdf("thread.pdf")], pane());
    await attach([pdf("channel.pdf")]);
    expect(names(composer(pane()))).toEqual(["thread.pdf"]);
    expect(names()).toEqual(["channel.pdf"]);
    await drop(pane().querySelector("article") as Element, [pdf("more.pdf")]);
    expect(names(composer(pane()))).toEqual(["thread.pdf", "more.pdf"]);
    expect(names()).toEqual(["channel.pdf"]);
  });

  it("keeps it while another conversation is open, also when it finishes then", async () => {
    await open();
    await attach([pdf()]);
    await open(chatHref(ACME));
    expect(chips()).toEqual([]);
    const file = await uploadOf("notes.pdf").done();
    files.set(file.id, file);
    expect(chips()).toEqual([]);
    await open();
    expect(names()).toEqual(["notes.pdf"]);
    await enter();
    expect(sent("send-message")).toMatchObject([
      { conversationId: GENERAL, fileIds: [file.id] },
    ]);
  });

  it("is emptied when its person signs out", async () => {
    await open();
    await attach([pdf("a.pdf"), png()]);
    await uploadOf("shot.png").done();
    expect(previews.size).toBe(1);
    await act(() => signOut());
    expect(uploadOf("a.pdf").aborted).toBe(true);
    expect(previews.size).toBe(0);
    expect(chips()).toEqual([]);
  });

  it("leaves no upload of a message on its way behind at sign-out", async () => {
    await open();
    await attach([1, 2, 3, 4].map((n) => pdf(`${n}.pdf`)));
    await enter();
    expect(running()).toHaveLength(3);
    await act(() => signOut());
    await tick();
    expect(Upload.all.map((u) => u.aborted)).toEqual([true, true, true]);

    me = person(`uploader-${nextUser++}`, "Noa Example");
    signIn();
    await open();
    await attach([pdf("next.pdf")]);
    expect(running().map((u) => u.name)).toEqual(["next.pdf"]);
    expect(sent("send-message")).toEqual([]);
    expect(unsent()).toEqual([]);
  });

  it("does not upload for the next person in the same tab", async () => {
    await open();
    await attach([1, 2, 3, 4].map((n) => pdf(`${n}.pdf`)));
    client.setQueryData(ME_QUERY_KEY, {
      user: { ...BOB, email: "bob@example.com" },
      session: { impersonated: false },
      orgRole: "engineer",
    });
    await uploadOf("1.pdf").done();
    expect(Upload.all).toHaveLength(3);
    expect(chips()).toEqual([]);
  });
});

describe("sending files", () => {
  it("sends them without a text, in their order, and empties the box", async () => {
    await open();
    await attach([pdf("a.pdf"), pdf("b.pdf")]);
    const b = await uploadOf("b.pdf").done();
    const a = await uploadOf("a.pdf").done();
    await enter();
    expect(sent("send-message")).toMatchObject([
      { body: "", fileIds: [a.id, b.id] },
    ]);
    expect(chips()).toEqual([]);
    await tick(300);
    expect(deletedFiles()).toEqual([]);
  });

  it("never sends an empty message", async () => {
    await open();
    await enter();
    await click(button(t.send));
    expect(sent("send-message")).toEqual([]);
    expect(unsent()).toEqual([]);
  });

  it("sends a text without files as before", async () => {
    await open();
    await write("hello");
    await enter();
    expect(sent("send-message")[0]).not.toHaveProperty("fileIds");
  });

  it("shows the message at once, and sends it when its files are uploaded", async () => {
    await open();
    await write("look");
    await attach([pdf("a.pdf"), png()]);
    const a = await uploadOf("a.pdf").done();
    await enter();
    const [message] = unsent();
    expect(message?.textContent).toContain("look");
    expect(message?.textContent).toContain("a.pdf");
    expect(message?.textContent).toContain("shot.png");
    expect(chips()).toEqual([]);
    expect(sent("send-message")).toEqual([]);
    // The box is free for the next one, which keeps its place behind.
    await write("and more");
    await enter();
    expect(sent("send-message")).toEqual([]);
    const shot = await uploadOf("shot.png").done();
    expect(sent("send-message")).toMatchObject([
      { body: "look", fileIds: [a.id, shot.id] },
      { body: "and more" },
    ]);
  });

  it("waits for files that failed to be tried again or removed", async () => {
    await open();
    await write("look");
    await attach([pdf()]);
    await uploadOf("notes.pdf").drop();
    await enter();
    expect(unsent()).toEqual([]);
    expect(composer().textContent).toContain(t.failedFiles);
    await click(button("Remove notes.pdf"));
    expect(composer().textContent).not.toContain(t.failedFiles);
    await enter();
    expect(sent("send-message")).toMatchObject([{ body: "look" }]);
  });

  it("offers Retry on the message when a file fails after it, which uploads it again", async () => {
    await open();
    await write("look");
    await attach([pdf("a.pdf"), pdf("b.pdf")]);
    await enter();
    const a = await uploadOf("a.pdf").done();
    await uploadOf("b.pdf").drop();
    expect(sent("send-message")).toEqual([]);
    expect(unsent()[0]?.textContent).toContain(t.uploadFailed);
    await click(button(t.retry, unsent()[0]));
    expect(Upload.all).toHaveLength(3);
    const b = await uploadOf("b.pdf").done();
    expect(sent("send-message")).toMatchObject([
      { body: "look", fileIds: [a.id, b.id] },
    ]);
  });

  it("keeps the files of a failed send for Retry, without uploading them again", async () => {
    await open();
    await attach([pdf()]);
    const file = await uploadOf("notes.pdf").done();
    refuseSend = () => Promise.reject(new TypeError("Failed to fetch"));
    await enter();
    expect(unsent()[0]?.textContent).toContain("notes.pdf");
    await open(chatHref(ACME));
    await open();
    expect(unsent()[0]?.textContent).toContain("notes.pdf");
    refuseSend = null;
    await click(button(t.retry, unsent()[0]));
    const [one, two] = sent("send-message");
    expect(two).toEqual(one);
    expect(two).toMatchObject({ fileIds: [file.id] });
    expect(Upload.all).toHaveLength(1);
    expect(unsent()).toEqual([]);
  });

  it("gives the files back with the text when sending again cannot help", async () => {
    await open();
    await write("look");
    await attach([pdf()]);
    const file = await uploadOf("notes.pdf").done();
    refuseSend = () =>
      Response.json(
        { error: "Words", code: "chatRootDeleted" },
        { status: 409 }
      );
    await enter();
    await attach([pdf("next.pdf")]);
    await click(button(t.editUnsent));
    await tick(50);
    expect(names()).toEqual(["notes.pdf", "next.pdf"]);
    expect(box().textContent).toBe("look");
    expect(deletedFiles()).toEqual([]);
    refuseSend = null;
    const next = await uploadOf("next.pdf").done();
    await enter();
    expect(sent("send-message").at(-1)).toMatchObject({
      body: "look",
      fileIds: [file.id, next.id],
    });
  });

  it("puts no blank lines in the box for a message that was only files", async () => {
    await open();
    await attach([pdf()]);
    await uploadOf("notes.pdf").done();
    refuseSend = () =>
      Response.json(
        { error: "Words", code: "chatRootDeleted" },
        { status: 409 }
      );
    await enter();
    await write("typed since");
    await click(button(t.editUnsent));
    await tick(50);
    expect(box().editor.getText()).toBe("typed since");
  });

  it("does not send more than twenty after taking some back", async () => {
    await open();
    await attach(Array.from({ length: 15 }, (_, n) => pdf(`a${n}.pdf`)));
    while (running()[0]) await running()[0]?.done();
    refuseSend = () =>
      Response.json(
        { error: "Words", code: "chatRootDeleted" },
        { status: 409 }
      );
    await enter();
    await attach(Array.from({ length: 15 }, (_, n) => pdf(`b${n}.pdf`)));
    while (running()[0]) await running()[0]?.done();
    await click(button(t.editUnsent));
    refuseSend = null;
    const before = sent("send-message").length;
    await enter();
    expect(sent("send-message")).toHaveLength(before);
    expect(chips()).toHaveLength(30);
    expect(composer().textContent).toContain("at most 20 files");
  });

  it("cancels a message whose files upload, and sends the one behind it", async () => {
    await open();
    await write("first");
    await attach([pdf("a.pdf"), pdf("b.pdf")]);
    const a = await uploadOf("a.pdf").done();
    await enter();
    await write("second");
    await enter();
    await write("typed since");
    await click(button(tCancel, unsent()[0]));
    expect(uploadOf("b.pdf").aborted).toBe(true);
    expect(deletedFiles()).toEqual([`/api/chat-files/${a.id}`]);
    expect(sent("send-message")).toMatchObject([{ body: "second" }]);
    expect(unsent()).toEqual([]);
    expect(chips()).toEqual([]);
    expect(box().editor.getText()).toBe("typed since");
    expect(document.activeElement).toBe(box());
  });

  it("gives a canceled one back to an empty box, where its files go on", async () => {
    await open();
    await write("look");
    await attach([pdf()]);
    await enter();
    await click(button(tCancel, unsent()[0]));
    await tick(50);
    expect(unsent()).toEqual([]);
    expect(box().editor.getText()).toBe("look");
    expect(names()).toEqual(["notes.pdf"]);
    const file = await uploadOf("notes.pdf").done();
    expect(sent("send-message")).toEqual([]);
    await enter();
    expect(sent("send-message")).toMatchObject([
      { body: "look", fileIds: [file.id] },
    ]);
  });

  it("takes no more room for a file on its way than for a stored one", async () => {
    await open();
    await attach([pdf(), png()]);
    await enter();
    const row = () => unsent()[0]?.querySelector("li") as HTMLElement;
    const picture = () => unsent()[0]?.querySelectorAll("li")[1] as HTMLElement;
    // The same row and the same space, with how far it is on top.
    expect(row().querySelector('[data-slot="attachment"]')).toBeNull();
    expect(
      row().querySelector('[role="progressbar"]')?.getAttribute("aria-label")
    ).toBe("Uploading notes.pdf");
    const space = picture().getAttribute("style");
    expect(space).toContain("1200 / 800");
    await uploadOf("notes.pdf").done();
    expect(row().querySelector('[role="progressbar"]')).toBeNull();
    expect(picture().getAttribute("style")).toBe(space);
    expect(
      picture()
        .querySelector('[role="progressbar"]')
        ?.getAttribute("aria-label")
    ).toBe("Uploading shot.png");
  });

  it.each([
    ["before it is sent", false],
    ["after it was refused", true],
  ])(
    "sends the one behind a message whose send broke %s",
    async (_, wasSent) => {
      await open();
      await attach([pdf()]);
      await enter();
      await write("behind");
      await enter();
      const broken = () => {
        throw new Error("A fault of ours");
      };
      if (wasSent) {
        refuseSend = () => {
          refuseSend = null;
          vi.spyOn(client, "invalidateQueries").mockImplementationOnce(broken);
          return Response.json(
            { error: "Words", code: "chatNoOneLeft" },
            { status: 403 }
          );
        };
      } else {
        const read = client.getQueryData.bind(client);
        let isSpent = false;
        vi.spyOn(client, "getQueryData").mockImplementation((key) => {
          const isSend = new Error().stack?.includes("use-send-message");
          if (!isSend || isSpent || key !== ME_QUERY_KEY) return read(key);
          isSpent = true;
          return broken();
        });
      }
      await uploadOf("notes.pdf").done();
      await tick(300);
      expect(sent("send-message").at(-1)).toMatchObject({ body: "behind" });
      // The broken one is there to be sent again.
      expect(unsent()).toHaveLength(1);
      if (!wasSent) expect(button(t.retry, unsent()[0])).toBeTruthy();
    }
  );

  it("cancels one whose files wait for their turn", async () => {
    await open();
    await attach([1, 2, 3].map((n) => pdf(`${n}.pdf`)));
    await enter();
    await attach([pdf("late.pdf")]);
    await enter();
    await attach([pdf("box.pdf")]);
    await click(button(tCancel, unsent()[1]));
    expect(unsent()).toHaveLength(1);
    for (const n of [1, 2, 3]) await uploadOf(`${n}.pdf`).done();
    expect(Upload.all.map((u) => u.name)).not.toContain("late.pdf");
    expect(sent("send-message")).toHaveLength(1);
  });

  it("cancels one that only waits behind another", async () => {
    await open();
    await attach([pdf()]);
    await enter();
    await write("behind");
    await enter();
    await write("typed since");
    await click(button(tCancel, unsent()[1]));
    await uploadOf("notes.pdf").done();
    expect(sent("send-message")).toMatchObject([{ body: "" }]);
  });

  it("offers no Cancel once the message itself is sent, and keeps the focus", async () => {
    await open();
    let release = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    refuseSend = async () => {
      await held;
      return Response.json({ error: "Words" }, { status: 500 });
    };
    await attach([pdf()]);
    await enter();
    const cancel = button(tCancel, unsent()[0]);
    expect(cancel).toBeTruthy();
    await act(async () => cancel?.focus());
    await uploadOf("notes.pdf").done();
    expect(sent("send-message")).toHaveLength(1);
    expect(button(tCancel, unsent()[0])).toBeUndefined();
    expect(document.activeElement).toBe(box());
    release();
    await tick();

    // Nor for a text that has nothing to wait for.
    await write("hello");
    await enter();
    expect(unsent()).toHaveLength(2);
    expect(button(tCancel)).toBeUndefined();
  });

  it("keeps the pictures of the last messages only", async () => {
    await open();
    for (const _ of [1, 2]) {
      await attach(Array.from({ length: 20 }, (_, n) => png(`${n}.png`)));
      while (running()[0]) await running()[0]?.done();
      await tick();
      // None of what is still in the box has gone.
      for (const shown of composer().querySelectorAll("img")) {
        expect(previews.has(shown.src)).toBe(true);
      }
      await enter();
      await tick(300);
    }
    expect(sent("send-message")).toHaveLength(2);
    expect(previews.size).toBe(30);
  });

  it("deletes the files of a message that is discarded", async () => {
    await open();
    await attach([pdf()]);
    const file = await uploadOf("notes.pdf").done();
    refuseSend = () => Promise.reject(new TypeError("Failed to fetch"));
    await enter();
    await click(button(t.discard));
    expect(unsent()).toEqual([]);
    expect(deletedFiles()).toEqual([`/api/chat-files/${file.id}`]);
  });

  it("uploads files anew that were kept too long", async () => {
    await open();
    await attach([pdf()]);
    const old = await uploadOf("notes.pdf").done();
    refuseSend = () =>
      Response.json(
        { error: "Words", code: "chatFileInvalid" },
        { status: 400 }
      );
    await enter();
    expect(unsent()[0]?.textContent).toContain(t.filesExpired);
    refuseSend = null;
    await click(button(t.retry, unsent()[0]));
    expect(Upload.all).toHaveLength(2);
    const fresh = await uploadOf("notes.pdf").done();
    expect(fresh.id).not.toBe(old.id);
    expect(sent("send-message").at(-1)).toMatchObject({ fileIds: [fresh.id] });
  });

  it("shows the same picture from the box to the stored message", async () => {
    await open();
    await attach([png()]);
    const file = await uploadOf("shot.png").done();
    files.set(file.id, file);
    await tick();
    const src = chip("shot.png")?.querySelector("img")?.getAttribute("src");
    expect(src).toMatch(/^blob:/);
    let release = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    refuseSend = async () => {
      await held;
      return Response.json(
        answer(
          "send-message",
          new URLSearchParams(),
          sent("send-message")[0] ?? {}
        )
      );
    };
    const seen: (string | null)[] = [];
    const observer = new MutationObserver(() => {
      const shown = container.querySelectorAll("article img");
      seen.push(...[...shown].map((img) => img.getAttribute("src")));
      if (shown.length !== 1) seen.push(`${shown.length} pictures`);
    });
    await enter();
    expect(unsent()[0]?.querySelector("img")?.getAttribute("src")).toBe(src);
    observer.observe(container, { childList: true, subtree: true });
    release();
    await tick(300);
    observer.disconnect();
    expect(unsent()).toEqual([]);
    expect(
      container.querySelector("[data-message] img")?.getAttribute("src")
    ).toBe(src);
    expect(seen.length).toBeGreaterThan(0);
    expect(new Set(seen)).toEqual(new Set([src]));
    expect(previews.has(src ?? "")).toBe(true);
  });
});

describe("closing or reloading the tab", () => {
  /** Whether the browser is told to ask first. */
  const asks = () => {
    const event = new Event("beforeunload", { cancelable: true });
    window.dispatchEvent(event);
    return event.defaultPrevented;
  };

  it("asks while a file is in the box", async () => {
    await open();
    expect(asks()).toBe(false);
    await attach([pdf()]);
    expect(asks()).toBe(true);
    await uploadOf("notes.pdf").done();
    expect(asks()).toBe(true);
    await click(chip("notes.pdf")?.querySelector("button:last-of-type"));
    expect(chips()).toEqual([]);
    expect(asks()).toBe(false);
  });

  it("asks until a message is stored, wherever in the app one is by then", async () => {
    await open();
    await attach([pdf()]);
    await enter();
    await write("behind");
    await enter();
    await act(async () => root.render(null));
    expect(asks()).toBe(true);
    const answer = Promise.withResolvers<void>();
    refuseSend = () => {
      refuseSend = null;
      return answer.promise.then(() => Response.json(null, { status: 503 }));
    };
    await uploadOf("notes.pdf").done();
    // The first one is under way, and fails.
    expect(asks()).toBe(true);
    await act(async () => answer.resolve());
    await tick(300);
    expect(sent("send-message")).toHaveLength(2);
    expect(asks()).toBe(true);
    await open();
    await click(button(t.retry));
    expect(unsent()).toEqual([]);
    expect(asks()).toBe(false);
  });

  it("does not ask for what it keeps or what is refused for good", async () => {
    await open();
    await write("a draft");
    await attach([pdf("huge.pdf", 26 * MiB)]);
    expect(chips()).toHaveLength(1);
    expect(asks()).toBe(false);
  });

  it("does not ask after a sign-out", async () => {
    await open();
    await attach([pdf()]);
    await enter();
    await attach([pdf("b.pdf")]);
    expect(asks()).toBe(true);
    await act(async () => forgetUnsent(client));
    expect(asks()).toBe(false);
  });
});

describe("the files of a message", () => {
  it("are pictures with their space reserved, and rows with name and size", async () => {
    const image = fileOf({ name: "shot.png", contentType: "image/png" });
    const drawing = fileOf({ name: "logo.svg", contentType: "image/svg+xml" });
    const message = store({ body: "", files: [image, drawing, fileOf()] });
    await open();
    const shown = messageOf(message.id);
    const [img, ...others] = shown.querySelectorAll("img");
    expect(others).toEqual([]);
    expect(img?.getAttribute("src")).toBe(
      `/api/chat-files/${image.id}?preview=1`
    );
    expect(img?.getAttribute("loading")).toBe("lazy");
    const space = img?.closest<HTMLElement>("[data-file]")?.style;
    expect(space?.aspectRatio).toBe("1200 / 800");
    const links = [...shown.querySelectorAll("a[download]")];
    expect(links.map((a) => a.getAttribute("href"))).toEqual(
      [drawing, message.files[2]].map((f) => `/api/chat-files/${f?.id}`)
    );
    expect(links[1]?.textContent).toBe("notes.pdf2 KB");
    // No empty text beside them.
    expect(shown.querySelector("[data-streamdown], p")).toBeNull();
  });

  it("reserve a space also when the size is not known", async () => {
    const message = store({
      files: [fileOf({ contentType: "image/png", width: null, height: null })],
    });
    await open();
    const space = messageOf(message.id).querySelector<HTMLElement>(
      "[data-file]"
    );
    expect(space?.style.aspectRatio).toBeTruthy();
  });

  it("become a row when the picture cannot be loaded", async () => {
    const image = fileOf({ name: "shot.png", contentType: "image/png" });
    const message = store({ files: [image] });
    await open();
    await act(async () => {
      messageOf(message.id)
        .querySelector("img")
        ?.dispatchEvent(new Event("error"));
    });
    const shown = messageOf(message.id);
    expect(shown.querySelector("img")).toBeNull();
    expect(button("Download shot.png", shown)?.getAttribute("href")).toBe(
      `/api/chat-files/${image.id}`
    );
  });

  it("open large with the full picture, which is loaded only then", async () => {
    const image = fileOf({ name: "shot.png", contentType: "image/png" });
    const message = store({ files: [image] });
    await open();
    const full = `/api/chat-files/${image.id}`;
    expect(document.querySelector(`img[src="${full}"]`)).toBeNull();
    await click(button("View shot.png", messageOf(message.id)));
    const dialog = document.querySelector('[role="dialog"]') as HTMLElement;
    const img = dialog.querySelector("img");
    expect(img?.getAttribute("src")).toBe(full);
    expect(img?.getAttribute("alt")).toBe("shot.png");
    expect(dialog.querySelector("a[download]")?.getAttribute("href")).toBe(
      full
    );
    // Storage failed meanwhile: the one that is there already.
    await act(async () => {
      img?.dispatchEvent(new Event("error"));
    });
    expect(dialog.querySelector("img")?.getAttribute("src")).toBe(
      `${full}?preview=1`
    );
  });

  it("fall back to the address of their preview, not to one given up", async () => {
    await open();
    await attach([png()]);
    const file = await uploadOf("shot.png").done();
    files.set(file.id, file);
    await tick();
    await enter();
    await tick(50);
    const message = stored.at(-1) as ChatMessage;
    const shown = messageOf(message.id);
    expect(shown.querySelector("img")?.getAttribute("src")).toMatch(/^blob:/);
    await click(button("View shot.png", shown));
    const img = document.querySelector('[role="dialog"] img');
    await act(async () => {
      img?.dispatchEvent(new Event("error"));
    });
    expect(
      document.querySelector('[role="dialog"] img')?.getAttribute("src")
    ).toBe(`/api/chat-files/${file.id}?preview=1`);
  });

  it("are not shown on a deleted one", async () => {
    const message = store({
      body: null,
      deleted: true,
      files: [fileOf()],
      replies: { count: 1, lastAt: null, authors: [] },
    });
    await open();
    expect(messageOf(message.id).textContent).toContain(t.deleted);
    expect(messageOf(message.id).textContent).not.toContain("notes.pdf");
  });

  it("stay while the text is edited, which may then be empty", async () => {
    const message = store({ author: me, body: "look", files: [fileOf()] });
    await open();
    await click(button(t.messageActions, messageOf(message.id)));
    await click(button(t.edit));
    expect(messageOf(message.id).textContent).toContain("notes.pdf");
    const editor = messageOf(message.id).querySelector(
      ".ProseMirror"
    ) as HTMLElement & { editor: Editor };
    await write("", editor);
    await enter(editor);
    expect(sent("edit-message")).toEqual([{ id: message.id, body: "" }]);
    await tick(300);
    expect(messageOf(message.id).textContent).toContain("notes.pdf");
  });

  it("have the message's menu on right-click, without a text to copy", async () => {
    const message = store({ body: "", files: [fileOf()] });
    await open();
    await act(async () => {
      messageOf(message.id)
        .querySelector("a[download]")
        ?.dispatchEvent(
          new MouseEvent("contextmenu", { bubbles: true, cancelable: true })
        );
      await vi.advanceTimersByTimeAsync(300);
    });
    const items = [...document.querySelectorAll('[role^="menuitem"]')].map(
      (e) => e.textContent
    );
    expect(items).toContain(t.copyMessageLink);
    expect(items).toContain(t.writeReply);
    expect(items).not.toContain(t.copyText);
  });

  it("are named where a message is only mentioned", async () => {
    const replies = {
      count: 1,
      lastAt: new Date(NOON).toISOString(),
      authors: [],
    };
    store({ body: "", files: [fileOf({ name: "plan.pdf" })], replies });
    store({ body: "", files: [fileOf(), fileOf()], replies });
    store({ body: "both", files: [fileOf()], replies });
    await open(chatHref("threads"));
    const rows = [...main().querySelectorAll("li a")].map((a) => a.textContent);
    expect(rows[0]).toContain("plan.pdf");
    expect(rows[1]).toContain("2 files");
    expect(rows[2]).toContain("both");
  });

  it.each([
    ["", 1, "Bob Example: plan.pdf"],
    ["", 2, "Bob Example: 2 files"],
    ["look", 1, "Bob Example: look, plan.pdf"],
  ])("are told to screen readers: %j with %i", async (body, count, words) => {
    store();
    await open();
    const list = Array.from({ length: count }, () =>
      fileOf({ name: "plan.pdf" })
    );
    const message = store({ body, files: list });
    await act(async () => {
      void applyChatEvent(client, {
        conversationId: GENERAL,
        messageId: message.id,
        rootId: null,
        change: "created",
        affectsUnread: true,
      });
      await vi.advanceTimersByTimeAsync(20);
    });
    expect(main().querySelector('[aria-live="polite"]')?.textContent).toBe(
      words
    );
  });
});

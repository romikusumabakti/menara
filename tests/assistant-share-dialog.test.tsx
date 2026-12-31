// @vitest-environment happy-dom
import { onlineManager, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { toast } from "sonner";
import { IntlProvider } from "use-intl";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { listActions } from "@/lib/actions/registry";
import { assistantToolName } from "@/lib/assistant/action-tools";
import { shareClassOf } from "@/lib/assistant/share-class";
import arMessages from "@/messages/ar.json";
import enMessages from "@/messages/en.json";
import { listConversationsQuery } from "@/web/api/assistant";
import {
  getSharedChatQuery,
  getShareQuery,
  type SharePerson,
  type ShareState,
} from "@/web/api/assistant-shares";
import { PERMISSION_WORDING } from "@/web/components/assistant/share-blocker";
import { ShareButton } from "@/web/components/assistant/share-button";
import { ShareDialog } from "@/web/components/assistant/share-dialog";
import type { AssistantChat } from "@/web/components/assistant/use-assistant-chat";
import { createQueryClient, ME_QUERY_KEY } from "@/web/query-client";

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

const t = enMessages.assistantShare;
const CHAT = "8b9d7a10-1c2d-4e5f-8a9b-0c1d2e3f4a5d";
const OTHER_CHAT = "8b9d7a10-1c2d-4e5f-8a9b-0c1d2e3f4a5e";
const SHARE = "8b9d7a10-1c2d-4e5f-8a9b-0c1d2e3f4a5b";

const person = (
  id: string,
  name: string,
  over: Partial<SharePerson> = {}
): SharePerson => ({
  id,
  name,
  preferredName: null,
  email: `${id}@example.com`,
  image: null,
  added: false,
  blocker: null,
  ...over,
});
const COPY = {
  id: SHARE,
  copiedAt: "2026-11-16T03:00:00.000Z",
  outdated: false,
};
const REPORT = {
  filename: "report.pdf",
  mediaType: "application/pdf",
  size: 2048,
};

let container: HTMLDivElement;
let root: Root;
let queryClient: ReturnType<typeof createQueryClient>;
/** `path body` of every change sent, in order. */
let sent: string[];
let reads: number;
/** What the server holds. */
let state: ShareState;
/** A refusal, or a wait, in place of the next answers to a path. */
let instead: Map<string, () => Response | Promise<Response>>;
let onOpenChange: ReturnType<typeof vi.fn<(open: boolean) => void>>;
let copied: string[];

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
const refuse = (path: string, code: string) =>
  instead.set(path, () => json({ error: "Refused", code }, 409));

/** Holds the answers to a path; the returned function gives them all. */
const hold = (path: string) => {
  let give = () => {};
  const held = new Promise<void>((resolve) => {
    give = resolve;
  });
  instead.set(path, async () => {
    await held;
    return answer(path, JSON.parse(sent.at(-1)?.split(" ")[1] ?? "{}"));
  });
  return () => {
    instead.delete(path);
    give();
  };
};

/** The server's rules, as far as the dialog can see them. */
function answer(path: string, body: Record<string, string & string[]>) {
  const setAdded = (ids: string[], added: boolean) => {
    state = {
      ...state,
      people: state.people.map((p) =>
        ids.includes(p.id) ? { ...p, added } : p
      ),
    };
  };
  const end = () => {
    setAdded(
      state.people.map((p) => p.id),
      false
    );
    state = { ...state, share: null, next: null };
  };
  switch (path) {
    case "get-share":
      reads += 1;
      return json(state);
    case "share-conversation":
      setAdded(body.userIds as string[], true);
      state = { ...state, share: state.share ?? COPY };
      return json({ shareId: SHARE });
    case "remove-share-recipient": {
      setAdded([body.userId as string], false);
      const stopped = !state.people.some((p) => p.added);
      if (stopped) end();
      return json({ stopped });
    }
    case "update-share":
      state = {
        ...state,
        share: { ...COPY, copiedAt: "2026-11-16T04:59:00.000Z" },
        files: state.next?.files ?? state.files,
        mayMentionOthers: state.next?.mayMentionOthers ?? false,
        next: null,
      };
      return json({ copiedAt: "2026-11-16T04:59:00.000Z" });
    case "stop-sharing":
      end();
      return json({ id: CHAT });
    default:
      return new Promise<Response>(() => {});
  }
}

beforeEach(() => {
  queryClient = createQueryClient();
  queryClient.setQueryData(ME_QUERY_KEY, {
    user: { id: "me" },
    session: { impersonated: false },
  });
  sent = [];
  reads = 0;
  copied = [];
  instead = new Map();
  onOpenChange = vi.fn();
  state = {
    share: null,
    refusal: null,
    mayMentionOthers: false,
    files: [],
    next: null,
    people: [
      person("cara", "Cara Fox", {
        blocker: { reason: "project", name: "Acme" },
      }),
      person("alex", "Alex Doe"),
      person("sam", "Sam Roe"),
    ],
  };
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(
        input instanceof Request ? input.url : String(input),
        "http://localhost"
      );
      const path = url.pathname.replace("/api/assistant/", "");
      if (init?.method === "POST") sent.push(`${path} ${init.body}`);
      const other = instead.get(path);
      if (other) return other();
      return answer(path, init?.body ? JSON.parse(String(init.body)) : {});
    })
  );
  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value: { writeText: async (text: string) => void copied.push(text) },
  });
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(async () => {
  onlineManager.setOnline(true);
  await act(async () => root.unmount());
  document.body.innerHTML = "";
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

async function settle() {
  for (let i = 0; i < 4; i++) {
    await act(async () => {
      await vi.dynamicImportSettled();
      await new Promise((resolve) => setTimeout(resolve, 15));
    });
  }
}
async function show(ui: React.ReactNode, locale: "en" | "ar" = "en") {
  await act(async () =>
    root.render(
      <QueryClientProvider client={queryClient}>
        <IntlProvider
          locale={locale}
          messages={locale === "ar" ? arMessages : enMessages}
          timeZone="UTC"
          now={new Date("2026-11-16T05:00:00Z")}
        >
          {ui}
        </IntlProvider>
      </QueryClientProvider>
    )
  );
  await settle();
}
const open = (locale?: "en" | "ar") =>
  show(
    <ShareDialog
      conversationId={CHAT}
      title="Why did the export stop?"
      open
      onOpenChange={onOpenChange}
    />,
    locale
  );

const dialog = () =>
  document.querySelector<HTMLElement>('[data-slot="dialog-content"]');
const buttons = (within: ParentNode | null = document) => [
  ...(within?.querySelectorAll<HTMLButtonElement>("button") ?? []),
];
const button = (name: string, within: ParentNode | null = document) =>
  buttons(within).find(
    (b) => (b.getAttribute("aria-label") ?? b.textContent?.trim()) === name
  );
const click = async (el: HTMLElement | undefined | null) => {
  if (!el) throw new Error("nothing to click");
  await act(async () => el.click());
  await settle();
};
/** The rows of the list under a heading. */
const list = (heading: string) => {
  const h = [...(dialog()?.querySelectorAll("h3") ?? [])].find(
    (el) => el.textContent === heading
  );
  return h
    ? [...(h.parentElement?.querySelectorAll("li") ?? [])].map(
        (li) => li.textContent
      )
    : null;
};
const access = () => list(t.people);
const LOADING = `[role="status"][aria-label="${enMessages.common.loading}"]`;
/** The rows that wait for the server, by the text they show. */
const pending = () =>
  [...(dialog()?.querySelectorAll("li") ?? [])]
    .filter((li) => li.querySelector(LOADING))
    .map((li) => li.querySelector("bdi")?.textContent);
const confirmation = () =>
  document.querySelector<HTMLElement>('[role="alertdialog"]');
const alerts = () =>
  [...(dialog()?.querySelectorAll('[role="alert"]') ?? [])].map(
    (el) => el.textContent
  );
const options = () => [
  ...document.querySelectorAll<HTMLElement>('[role="option"]'),
];
const option = (name: string) =>
  options().find((o) => o.textContent?.includes(name));
const said = () =>
  dialog()?.querySelector('[role="status"].sr-only')?.textContent;
const pick = async (name: string) => {
  await click(button(t.add));
  await click(option(name));
};
const describedBy = (el: Element | undefined) =>
  document.getElementById(el?.getAttribute("aria-describedby") ?? "")
    ?.textContent;
const withAlex = (over: Partial<ShareState> = {}) => {
  state = {
    ...state,
    share: COPY,
    people: state.people.map((p) =>
      p.id === "alex" ? { ...p, added: true } : p
    ),
    ...over,
  };
};

const withBoth = () => {
  withAlex();
  state.people = state.people.map((p) =>
    p.id === "sam" ? { ...p, added: true } : p
  );
};

const deactivateAlex = () => {
  state.people = state.people.map((p) =>
    p.id === "alex" ? { ...p, blocker: { reason: "inactive" } } : p
  );
};

describe("reading what would be shared", () => {
  it("offers nothing on what an earlier opening read", async () => {
    withAlex({
      share: { ...COPY, outdated: true },
      next: { files: [], mayMentionOthers: false },
    });
    await open();
    expect(button(t.update)).toBeDefined();
    await act(async () => root.render(null));
    // Files were added since.
    state = { ...state, files: [REPORT] };
    const give = hold("get-share");
    await open();
    expect(dialog()?.querySelector(LOADING)).not.toBeNull();
    expect(button(t.add)).toBeUndefined();
    expect(button(t.update)).toBeUndefined();
    give();
    await settle();
    expect(list("Files that go along (1)")).toEqual(["report.pdf2 KB"]);
    expect(button(t.add)).toBeDefined();
    expect(button(t.update)).toBeDefined();
  });

  it("says so when a reopening cannot read it, and offers no change", async () => {
    withAlex({
      share: { ...COPY, outdated: true },
      next: { files: [REPORT], mayMentionOthers: false },
    });
    await open();
    await act(async () => root.render(null));
    instead.set("get-share", () => json({ error: "No" }, 400));
    await open();
    expect(alerts()).toEqual([enMessages.common.errorGeneric]);
    expect(button(t.add)).toBeUndefined();
    expect(button(t.update)).toBeUndefined();
    expect(list("Files in the new copy (1)")).toBeNull();
    // What there was can still be taken back.
    expect(button(t.stop)).toBeDefined();
    // The next opening reads before it says anything.
    await act(async () => root.render(null));
    hold("get-share");
    await open();
    expect(alerts()).toEqual([]);
    expect(dialog()?.querySelector(LOADING)).not.toBeNull();
  });

  it("says so when it cannot be read again after someone was added", async () => {
    withAlex();
    await open();
    instead.set("get-share", () => json({ error: "No" }, 400));
    await pick("Sam Roe");
    expect(sent).toHaveLength(1);
    expect(alerts()).toEqual([enMessages.common.errorGeneric]);
    expect(button(t.add)).toBeUndefined();
  });

  it("removes nobody from a list it could not read again", async () => {
    withBoth();
    await open();
    instead.set("get-share", () => json({ error: "No" }, 400));
    const removeSam = button("Remove Sam Roe");
    removeSam?.focus();
    await click(removeSam);
    expect(sent).toHaveLength(1);
    // Sam is off, but still listed: Alex would not be known as the last one.
    expect(access()).toHaveLength(2);
    expect(button("Remove Sam Roe")).toBeUndefined();
    expect(button("Remove Alex Doe")).toBeUndefined();
    expect(button(t.stop)).toBeDefined();
    // Not lost with the buttons.
    expect(document.activeElement).toBe(dialog());
    instead.delete("get-share");
    await click(button(enMessages.common.tryAgain));
    expect(access()).toHaveLength(1);
    // Now known as the last one, so it asks.
    await click(button("Remove Alex Doe"));
    expect(confirmation()).not.toBeNull();
    expect(sent).toHaveLength(1);
  });
});

describe("reading again", () => {
  it("gives the owner of a first share its people and Stop sharing", async () => {
    const give = hold("share-conversation");
    await open();
    instead.set("get-share", () => json({ error: "No" }, 400));
    await pick("Alex Doe");
    button(t.add)?.focus();
    give();
    await settle();
    // Not lost with the picker.
    expect(document.activeElement).toBe(dialog());
    expect(alerts()).toEqual([enMessages.common.errorGeneric]);
    expect(access()).toBeNull();
    expect(button(t.stop)).toBeUndefined();
    instead.delete("get-share");
    const again = button(enMessages.common.tryAgain);
    again?.focus();
    await click(again);
    expect(alerts()).toEqual([]);
    expect(button(enMessages.common.tryAgain)).toBeUndefined();
    expect(access()).toEqual(["ADAlex Doealex@example.com"]);
    expect(button(t.stop)).toBeDefined();
    expect(button(t.add)).toBeDefined();
    // Not lost with the button.
    expect(document.activeElement).toBe(dialog());
    expect(sent).toHaveLength(1);
  });

  it("cannot be asked twice at once", async () => {
    instead.set("get-share", () => json({ error: "No" }, 400));
    withAlex();
    queryClient.setQueryData(getShareQuery(CHAT).queryKey, state);
    await open();
    const give = hold("get-share");
    await click(button(enMessages.common.tryAgain));
    expect(button(enMessages.common.tryAgain)?.disabled).toBe(true);
    state = { ...state, files: [REPORT] };
    give();
    await settle();
    expect(alerts()).toEqual([]);
    expect(list("Files that go along (1)")).toHaveLength(1);
  });
});

describe("a failure without a code of its own", () => {
  it.each([400, 403, 500])(
    "%i reads as something that went wrong",
    async (status) => {
      await open();
      instead.set("share-conversation", () => json({ error: "No" }, status));
      await pick("Alex Doe");
      expect(toast.error).toHaveBeenCalledExactlyOnceWith(
        enMessages.common.errorGeneric
      );
    }
  );
});

describe("offline", () => {
  it("a change fails at once, and the dialog reads again once online", async () => {
    await open();
    onlineManager.setOnline(false);
    const down = () => Promise.reject(new TypeError("Failed to fetch"));
    instead.set("share-conversation", down);
    instead.set("get-share", down);
    await pick("Alex Doe");
    expect(toast.error).toHaveBeenCalledExactlyOnceWith(
      enMessages.common.errorGeneric
    );
    // A read is tried twice, a second apart.
    await act(() =>
      vi.waitFor(() => expect(alerts()).toHaveLength(1), { timeout: 3000 })
    );
    expect(access()).toBeNull();
    instead.clear();
    await act(async () => onlineManager.setOnline(true));
    await settle();
    expect(alerts()).toEqual([]);
    expect(button(t.add)).toBeDefined();
    // Not sent behind the user's back.
    expect(sent).toHaveLength(1);
  });
});

describe("adding people", () => {
  it("shares with who is picked, shows them and offers the link", async () => {
    await open();
    expect(access()).toBeNull();
    expect(button(enMessages.common.copyLink)).toBeUndefined();
    expect(button(t.stop)).toBeUndefined();
    // A combobox is not named by its content.
    expect(button(t.add)?.getAttribute("aria-label")).toBe(t.add);
    await pick("Alex Doe");
    expect(sent).toEqual([
      `share-conversation {"conversationId":"${CHAT}","userIds":["alex"]}`,
    ]);
    expect(access()).toEqual(["ADAlex Doealex@example.com"]);
    expect(said()).toBe("Shared with Alex Doe.");
    expect(button(enMessages.common.copyLink)).toBeDefined();
    expect(button(t.stop)).toBeDefined();
    await click(button(t.add));
    expect(options().map((o) => o.textContent)).toEqual([
      "SRSam Roesam@example.com",
      "CFCara FoxNo access to Acme",
    ]);
  });

  it("shares once on a double click", async () => {
    await open();
    await click(button(t.add));
    const alex = option("Alex Doe");
    await act(async () => {
      alex?.click();
      alex?.click();
    });
    await settle();
    expect(sent).toHaveLength(1);
    expect(access()).toHaveLength(1);
  });

  it("shows them as pending until the server has them, then says so", async () => {
    const give = hold("share-conversation");
    await open();
    await pick("Alex Doe");
    await pick("Sam Roe");
    expect(pending()).toEqual(["Alex Doe", "Sam Roe"]);
    expect(said()).toBe("");
    // One at a time: the first makes the copy, the next only joins it.
    expect(sent).toHaveLength(1);
    give();
    await settle();
    expect(sent).toHaveLength(2);
    expect(access()).toHaveLength(2);
    expect(pending()).toEqual([]);
    expect(said()).toBe("Shared with Sam Roe.");
  });

  it("puts a refused person back and says why", async () => {
    refuse("share-conversation", "assistant.share_not_allowed");
    await open();
    await pick("Alex Doe");
    expect(access()).toBeNull();
    expect(said()).toBe("");
    expect(toast.error).toHaveBeenCalledExactlyOnceWith(
      enMessages.assistantErrors.shareNotAllowed
    );
    expect(reads).toBeGreaterThan(1);
  });

  it("says that the chat just changed when it did while it was copied", async () => {
    refuse("share-conversation", "assistant.busy");
    await open();
    await pick("Alex Doe");
    expect(toast.error).toHaveBeenCalledExactlyOnceWith(t.changed);
  });

  it("lists who cannot open it last, with the reason, and never picks them", async () => {
    await open();
    await click(button(t.add));
    const cara = option("Cara Fox");
    expect(options().at(-1)).toBe(cara);
    expect(cara?.getAttribute("aria-disabled")).toBe("true");
    expect(describedBy(cara)).toBe("No access to Acme");
    expect(cara?.querySelector("bdi")?.textContent).toBe("Acme");
    await click(cara);
    const input = document.querySelector<HTMLInputElement>(
      '[data-slot="combobox-content"] input'
    );
    const key = (name: string) =>
      act(async () => {
        input?.dispatchEvent(
          new KeyboardEvent("keydown", {
            key: name,
            bubbles: true,
            cancelable: true,
          })
        );
      });
    await key("ArrowUp");
    for (const _ of options()) {
      if (option("Cara Fox")?.hasAttribute("data-highlighted")) break;
      await key("ArrowDown");
    }
    expect(option("Cara Fox")?.hasAttribute("data-highlighted")).toBe(true);
    await key("Enter");
    await settle();
    expect(sent).toEqual([]);
  });
});

describe("the people with access", () => {
  it("removes one and keeps the rest", async () => {
    withBoth();
    await open();
    await click(button("Remove Alex Doe"));
    expect(sent).toEqual([
      `remove-share-recipient {"conversationId":"${CHAT}","userId":"alex"}`,
    ]);
    expect(access()).toEqual(["SRSam Roesam@example.com"]);
    expect(said()).toBe("Alex Doe can no longer open it.");
    expect(document.activeElement).toBe(button("Remove Sam Roe"));
    expect(button(t.stop)).toBeDefined();
  });

  it("shows one as pending until they are off, then says so", async () => {
    withBoth();
    const give = hold("remove-share-recipient");
    await open();
    await click(button("Remove Alex Doe"));
    expect(pending()).toEqual(["Alex Doe"]);
    expect(button("Remove Alex Doe")).toBeUndefined();
    expect(said()).toBe("");
    await click(button(t.add));
    expect(option("Alex Doe")).toBeUndefined();
    give();
    await settle();
    expect(access()).toHaveLength(1);
    expect(said()).toBe("Alex Doe can no longer open it.");
  });

  it("asks before removing the last one, as that ends the share", async () => {
    withAlex();
    await open();
    button("Remove Alex Doe")?.focus();
    await click(button("Remove Alex Doe"));
    expect(confirmation()?.textContent).toContain(t.stopConfirm);
    expect(confirmation()?.textContent).toContain("“Why did the export stop?”");
    await click(button(enMessages.common.cancel, confirmation()));
    expect(confirmation()).toBeNull();
    expect(sent).toEqual([]);
    expect(access()).toHaveLength(1);
    expect(document.activeElement).toBe(button("Remove Alex Doe"));
  });

  it("asks for the last one left while another is being removed", async () => {
    withBoth();
    hold("remove-share-recipient");
    await open();
    await click(button("Remove Alex Doe"));
    await click(button("Remove Sam Roe"));
    expect(confirmation()).not.toBeNull();
    expect(sent).toHaveLength(1);
  });

  it("removing the last one, once confirmed, ends the share", async () => {
    withAlex();
    queryClient.setQueryData(getSharedChatQuery(SHARE).queryKey, {} as never);
    await open();
    await click(button("Remove Alex Doe"));
    await click(button(t.stop, confirmation()));
    expect(sent).toEqual([`stop-sharing {"conversationId":"${CHAT}"}`]);
    expect(confirmation()).toBeNull();
    expect(access()).toBeNull();
    expect(button(enMessages.common.copyLink)).toBeUndefined();
    expect(button(t.stop)).toBeUndefined();
    expect(document.activeElement).toBe(button(t.add));
    expect(
      queryClient.getQueryState(getSharedChatQuery(SHARE).queryKey)
        ?.isInvalidated
    ).toBe(true);
  });

  it("puts someone back when the removal fails", async () => {
    withBoth();
    instead.set("remove-share-recipient", () => json({ error: "No" }, 400));
    await open();
    await click(button("Remove Alex Doe"));
    expect(access()).toHaveLength(2);
    expect(button("Remove Alex Doe")).toBeDefined();
    expect(said()).toBe("");
    expect(toast.error).toHaveBeenCalledOnce();
  });

  it("keeps a deactivated person listed, and removes them", async () => {
    withBoth();
    deactivateAlex();
    await open();
    expect(access()).toEqual([
      "ADAlex DoeAccount deactivated",
      "SRSam Roesam@example.com",
    ]);
    await click(button("Remove Alex Doe"));
    expect(confirmation()).toBeNull();
    expect(sent).toEqual([
      `remove-share-recipient {"conversationId":"${CHAT}","userId":"alex"}`,
    ]);
    expect(access()).toHaveLength(1);
  });

  it("does not take someone for the last one while a deactivated person has it", async () => {
    withBoth();
    deactivateAlex();
    await open();
    await click(button("Remove Sam Roe"));
    expect(confirmation()).toBeNull();
    expect(access()).toEqual(["ADAlex DoeAccount deactivated"]);
    // Now they are the last one.
    await click(button("Remove Alex Doe"));
    expect(confirmation()).not.toBeNull();
  });

  it("keeps who no longer qualifies, with the reason", async () => {
    withAlex();
    state.people = state.people.map((p) =>
      p.id === "alex"
        ? {
            ...p,
            blocker: { reason: "permission", permission: "service.logs" },
          }
        : p
    );
    await open();
    expect(access()).toEqual(["ADAlex DoeCannot read logs"]);
    expect(button("Remove Alex Doe")).toBeDefined();
  });
});

describe("the copy", () => {
  it("lists the files that go along, and warns about other projects", async () => {
    state = { ...state, files: [REPORT], mayMentionOthers: true };
    await open();
    expect(list("Files that go along (1)")).toEqual(["report.pdf2 KB"]);
    expect(dialog()?.textContent).toContain(t.mayMentionOthers);
  });

  it("copies the link with the locale", async () => {
    withAlex();
    await open("ar");
    await click(button(arMessages.common.copyLink));
    expect(copied).toEqual([
      `${window.location.origin}/ar/assistant/shared/${SHARE}`,
    ]);
    expect(toast.success).toHaveBeenCalledWith(arMessages.common.linkCopied);
  });

  it("offers no update while it is current", async () => {
    withAlex();
    await open();
    expect(dialog()?.textContent).toContain("Copy from 2 hours ago");
    expect(dialog()?.textContent).not.toContain(t.outdated);
    expect(button(t.update)).toBeUndefined();
  });

  it("shows what an update would hold, then updates", async () => {
    withAlex({
      share: { ...COPY, outdated: true },
      files: [REPORT],
      next: {
        files: [REPORT, { ...REPORT, filename: "table.xlsx" }],
        mayMentionOthers: true,
      },
    });
    queryClient.setQueryData(getSharedChatQuery(SHARE).queryKey, {} as never);
    await open();
    expect(dialog()?.textContent).toContain(t.outdated);
    expect(list("Files that go along (1)")).toHaveLength(1);
    expect(list("Files in the new copy (2)")).toEqual([
      "report.pdf2 KB",
      "table.xlsx2 KB",
    ]);
    const update = button(t.update);
    expect(update?.closest("section")?.textContent).toContain(
      t.mayMentionOthers
    );
    update?.focus();
    await click(update);
    expect(document.activeElement).toBe(button(enMessages.common.copyLink));
    expect(sent).toEqual([`update-share {"conversationId":"${CHAT}"}`]);
    expect(toast.success).toHaveBeenCalledExactlyOnceWith(t.updated);
    expect(dialog()?.textContent).not.toContain(t.outdated);
    expect(list("Files that go along (2)")).toHaveLength(2);
    expect(
      queryClient.getQueryState(getSharedChatQuery(SHARE).queryKey)
        ?.isInvalidated
    ).toBe(true);
  });

  it("an update refused since keeps the old copy and says why above the people", async () => {
    withAlex({
      share: { ...COPY, outdated: true },
      next: { files: [], mayMentionOthers: false },
    });
    refuse("update-share", "assistant.share_restricted");
    await open();
    state = { ...state, refusal: "assistant.share_restricted", next: null };
    await click(button(t.update));
    const text = dialog()?.textContent ?? "";
    const why = enMessages.assistantErrors.shareRestricted;
    expect(text).toContain(why);
    expect(text.indexOf(why)).toBeLessThan(text.indexOf(t.people));
    expect(access()).toHaveLength(1);
    expect(button(t.update)).toBeUndefined();
    expect(button(enMessages.common.copyLink)).toBeDefined();
  });

  it("stops sharing only after a confirmation", async () => {
    withAlex();
    await open();
    await click(button(t.stop));
    const confirm = document.querySelector('[role="alertdialog"]');
    expect(confirm?.textContent).toContain("“Why did the export stop?”");
    expect(sent).toEqual([]);
    await click(button(t.stop, confirm));
    expect(sent).toEqual([`stop-sharing {"conversationId":"${CHAT}"}`]);
    expect(document.querySelector('[role="alertdialog"]')).toBeNull();
    expect(access()).toBeNull();
    expect(button(t.stop)).toBeUndefined();
    expect(toast.success).toHaveBeenCalledExactlyOnceWith(t.stopped);
  });
});

describe("a chat that cannot be shared", () => {
  it.each([
    [
      "assistant.share_restricted",
      "This chat used server access or needed a strong sign-in, so it can't be shared.",
    ],
    ["assistant.busy", t.busy],
    ["assistant.nothing_to_share", enMessages.assistantErrors.nothingToShare],
  ] as const)("%s: says why in place of the picker", async (refusal, why) => {
    state = { ...state, refusal, people: [] };
    await open();
    expect(dialog()?.textContent).toContain(why);
    expect(button(t.add)).toBeUndefined();
  });

  it("that cannot be read says so", async () => {
    instead.set("get-share", () => json({ error: "Not found" }, 404));
    await open();
    expect(dialog()?.querySelector('[role="alert"]')?.textContent).toBe(
      enMessages.assistant.notFound
    );
  });
});

describe("after a change", () => {
  it("reads the share and the chat list again, and nothing beside them", async () => {
    const lists = listConversationsQuery().queryKey;
    queryClient.setQueryData(lists, { pinned: [], recent: [] } as never);
    queryClient.setQueryData(["environments", "listEnvironments"], []);
    await open();
    const before = reads;
    await pick("Alex Doe");
    expect(reads).toBe(before + 1);
    expect(queryClient.getQueryState(lists)?.isInvalidated).toBe(true);
    expect(
      queryClient.getQueryState(["environments", "listEnvironments"])
        ?.isInvalidated
    ).toBe(false);
  });
});

describe("why someone cannot open it", () => {
  const reason = async (blocker: SharePerson["blocker"]) => {
    state.people = [person("cara", "Cara Fox", { blocker })];
    await open();
    await click(button(t.add));
    return describedBy(option("Cara Fox"));
  };
  it.each([
    [{ reason: "noProject" }, "No project"],
    [{ reason: "project", name: null }, "No access to one of its projects"],
    [{ reason: "allProjects" }, "Needs access to all projects"],
    [{ reason: "document", title: "Runbook" }, "Cannot open Runbook"],
    [{ reason: "document", title: null }, "Cannot open one of its documents"],
    [
      { reason: "permission", permission: "knowledge.manage" },
      "Cannot open a document that was deleted or renamed",
    ],
    [
      { reason: "permission", permission: "toString" },
      "Lacks a permission this chat needs",
    ],
  ] as const)("%o", async (blocker, text) => {
    expect(await reason(blocker)).toBe(text);
  });

  it("has words for every permission a chat can need", () => {
    const needed = new Set<string>();
    for (const def of listActions()) {
      for (const input of [undefined, {}]) {
        const found = shareClassOf(assistantToolName(def), input);
        if (found.kind !== "protected") continue;
        for (const [resource, actions] of found.permissions.flatMap((p) =>
          Object.entries(p)
        )) {
          for (const action of actions) needed.add(`${resource}.${action}`);
        }
      }
    }
    expect(needed.size).toBeGreaterThan(5);
    expect(
      [...needed].filter((p) => !Object.hasOwn(PERMISSION_WORDING, p))
    ).toEqual([]);
  });
});

describe("the button", () => {
  const chat = (over: object = {}, conversation: object = {}) =>
    ({
      conversationId: CHAT,
      chatOpen: true,
      emptyChat: false,
      busy: false,
      conversation: {
        id: CHAT,
        title: "Why?",
        temporary: false,
        messages: [{ id: "a", status: "done" }],
        ...conversation,
      },
      ...over,
    }) as unknown as AssistantChat;
  const share = () => button(t.action);

  it("opens the dialog, which gives the focus back", async () => {
    await show(<ShareButton chat={chat()} />);
    share()?.focus();
    await click(share());
    expect(dialog()?.textContent).toContain(t.description);
    await click(button("Close", dialog()));
    expect(dialog()).toBeNull();
    expect(document.activeElement).toBe(share());
  });

  it.each([
    ["New chat", chat({ chatOpen: false, conversation: undefined })],
    ["a chat not read yet", chat({ conversation: undefined })],
    ["an empty chat", chat({ emptyChat: true })],
    ["a temporary chat", chat({}, { temporary: true })],
  ])("is not there for %s", async (_, value) => {
    await show(<ShareButton chat={value} />);
    expect(share()).toBeUndefined();
  });

  it("its dialog does not outlive the chat it was opened for", async () => {
    const other = chat(
      { conversationId: OTHER_CHAT },
      { id: OTHER_CHAT, title: "Another" }
    );
    await show(<ShareButton chat={chat()} />);
    await click(share());
    expect(dialog()).not.toBeNull();
    await show(<ShareButton chat={chat({ chatOpen: false })} />);
    expect(dialog()).toBeNull();
    await show(<ShareButton chat={other} />);
    expect(share()).toBeDefined();
    expect(dialog()).toBeNull();
  });

  it("another chat in its place closes the dialog and its confirmation", async () => {
    withAlex();
    const other = chat(
      { conversationId: OTHER_CHAT },
      { id: OTHER_CHAT, title: "Another" }
    );
    await show(<ShareButton chat={chat()} />);
    await click(share());
    await click(button(t.stop));
    expect(confirmation()).not.toBeNull();
    await show(<ShareButton chat={other} />);
    expect(confirmation()).toBeNull();
    expect(dialog()).toBeNull();
    expect(sent).toEqual([]);
  });

  it("is not there while impersonating", async () => {
    queryClient.setQueryData(ME_QUERY_KEY, {
      user: { id: "me" },
      session: { impersonated: true },
    });
    await show(<ShareButton chat={chat()} />);
    expect(share()).toBeUndefined();
  });

  it.each([
    ["an answer is written", chat({ busy: true })],
    [
      "an answer waits for approval",
      chat({}, { messages: [{ id: "a", status: "awaiting_approval" }] }),
    ],
  ])("is disabled while %s", async (_, value) => {
    await show(<ShareButton chat={value} />);
    expect(share()?.getAttribute("aria-disabled")).toBe("true");
    await click(share());
    expect(dialog()).toBeNull();
  });
});

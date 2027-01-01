// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  appendToDraft,
  forgetChatDrafts,
  useChatDraft,
} from "@/web/components/chat/chat-drafts";

vi.mock("@/web/api/session", () => ({ useMe: () => ({ user: { id: "me" } }) }));

// A link that is added to the draft of a channel.

const KEY = "menara:chat-draft:me:c1:";
const ISSUE = "https://menara.test/en/ACME/issues/1";
/** Apart from what is typed after it, which would else be part of the link. */
const ADDED = `${ISSUE}\u00a0`;
const add = (link = ISSUE) => appendToDraft("me", "c1", link);
const draft = () => localStorage.getItem(KEY);
let box: ReturnType<typeof useChatDraft> | undefined;
function Box() {
  box = useChatDraft("c1");
  return null;
}
let root: ReturnType<typeof createRoot> | undefined;
/** The box of the channel in this tab. */
function openBox() {
  root = createRoot(document.createElement("div"));
  act(() => root?.render(createElement(Box)));
  return {
    text: () => box?.text,
    type: (text: string) => act(() => box?.setText(text)),
  };
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  forgetChatDrafts();
  localStorage.clear();
});
afterEach(() => {
  act(() => root?.unmount());
  vi.restoreAllMocks();
});

describe("a link added to a draft", () => {
  it("is the draft when there is none", () => {
    add();
    expect(draft()).toBe(ADDED);
  });

  it("goes below what was written", () => {
    localStorage.setItem(KEY, "Half a thou");
    add();
    expect(draft()).toBe(`Half a thou\n\n${ADDED}`);
  });

  it("takes the place of blank lines alone", () => {
    localStorage.setItem(KEY, "&nbsp;\n\n&nbsp;");
    add();
    expect(draft()).toBe(ADDED);
  });

  it.each([
    ADDED,
    `See ${ISSUE}.`,
    `[${ISSUE}](${ISSUE})\u00a0what now?`,
    `<${ISSUE}>\n\nmore`,
  ])("is there once: %j", (text) => {
    localStorage.setItem(KEY, text);
    add();
    expect(draft()).toBe(text);
  });

  it.each([`${ISSUE}2`, `${ISSUE}?comment=a`, `${ISSUE}#top`, `${ISSUE}/x`])(
    "is not taken for the longer %s",
    (other) => {
      localStorage.setItem(KEY, other);
      add();
      expect(draft()).toBe(`${other}\n\n${ADDED}`);
    }
  );

  it("is there for the tab when storage is blocked", () => {
    const blocked = () => {
      throw new DOMException("blocked", "SecurityError");
    };
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(blocked);
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(blocked);
    const box = openBox();
    act(() => add());
    expect(box.text()).toBe(ADDED);
    box.type("Mine");
    act(() => add());
    expect(box.text()).toBe(`Mine\n\n${ADDED}`);
  });

  describe("beside another tab", () => {
    const elsewhere = (text: string) =>
      text ? localStorage.setItem(KEY, text) : localStorage.removeItem(KEY);

    it.each(["", "Old"])("goes below its newer draft after %j", (before) => {
      elsewhere(before);
      const box = openBox();
      expect(box.text()).toBe(before);
      elsewhere("Theirs");
      act(() => add());
      expect(box.text()).toBe(`Theirs\n\n${ADDED}`);
      expect(draft()).toBe(box.text());
    });

    it("is alone when the other tab has sent the draft", () => {
      elsewhere("Old");
      const box = openBox();
      elsewhere("");
      act(() => add());
      expect(box.text()).toBe(ADDED);
    });

    it("goes below both texts when they differ", () => {
      const box = openBox();
      box.type("Mine");
      elsewhere("Theirs");
      act(() => add());
      expect(box.text()).toBe(`Mine\n\nTheirs\n\n${ADDED}`);
      expect(draft()).toBe(box.text());
    });

    it.each([
      ["Mine", "Mine and more", "Mine and more"],
      ["Mine and more", "Mine", "Mine and more"],
      ["Mine", "", "Mine"],
    ])("keeps %j once beside %j", (mine, theirs, kept) => {
      const box = openBox();
      box.type(mine);
      elsewhere(theirs);
      act(() => add());
      expect(box.text()).toBe(`${kept}\n\n${ADDED}`);
      expect(draft()).toBe(box.text());
    });

    it("shows the other tab's draft when the link is in it", () => {
      const box = openBox();
      elsewhere(`See ${ISSUE}.`);
      act(() => add());
      expect(box.text()).toBe(`See ${ISSUE}.`);
    });
  });

  it("is in the channel's own draft, not in a thread's or another person's", () => {
    localStorage.setItem(`${KEY}root`, "In the thread");
    localStorage.setItem("menara:chat-draft:you:c1:", "Yours");
    add();
    expect(localStorage.getItem(`${KEY}root`)).toBe("In the thread");
    expect(localStorage.getItem("menara:chat-draft:you:c1:")).toBe("Yours");
    expect(localStorage).toHaveLength(3);
  });
});

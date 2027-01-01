// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  appendToDraft,
  forgetChatDrafts,
} from "@/web/components/chat/chat-drafts";

// A link that is added to the draft of a channel.

const KEY = "menara:chat-draft:me:c1:";
const ISSUE = "https://menara.test/en/ACME/issues/1";
/** Apart from what is typed after it, which would else be part of the link. */
const ADDED = `${ISSUE}\u00a0`;
const add = (link = ISSUE) => appendToDraft("me", "c1", link);
const draft = () => localStorage.getItem(KEY);

beforeEach(() => {
  forgetChatDrafts();
  localStorage.clear();
});
afterEach(() => vi.restoreAllMocks());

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
    expect(add).not.toThrow();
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

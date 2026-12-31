import * as React from "react";
import { useMe } from "@/web/api/session";

// Unsent texts, one per user, conversation and thread, kept in this browser.
// The tab's own copy counts while it is open, so that a second tab does not
// change what is being typed here; the stored one is for the next visit.

const PREFIX = "menara:chat-draft:";

const drafts = new Map<string, string>();
const listeners = new Set<() => void>();

function read(key: string): string {
  const known = drafts.get(key);
  if (known !== undefined) return known;
  let stored = "";
  try {
    stored = localStorage.getItem(key) ?? "";
  } catch {
    // Storage blocked: the draft lives as long as the tab.
  }
  drafts.set(key, stored);
  return stored;
}

function write(key: string, text: string): void {
  if (read(key) === text) return;
  drafts.set(key, text);
  try {
    if (text) localStorage.setItem(key, text);
    else localStorage.removeItem(key);
  } catch {
    // As above.
  }
  for (const listener of listeners) listener();
}

/** Forgets every draft: at sign-out, since the computer may be shared. */
export function forgetChatDrafts(): void {
  drafts.clear();
  try {
    for (const key of Object.keys(localStorage)) {
      if (key.startsWith(PREFIX)) localStorage.removeItem(key);
    }
  } catch {
    // Storage blocked: nothing was kept.
  }
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** The draft of a channel, or of a thread in it with `rootId`. */
export function useChatDraft(conversationId: string, rootId?: string) {
  const userId = useMe()?.user.id ?? "";
  const key = `${PREFIX}${userId}:${conversationId}:${rootId ?? ""}`;
  const text = React.useSyncExternalStore(subscribe, () => read(key));
  const setText = React.useCallback((next: string) => write(key, next), [key]);
  /** Puts a text back in the box, before what is there by now. */
  const restore = React.useCallback(
    (back: string) => {
      const now = read(key);
      write(key, now ? `${back}\n\n${now}` : back);
    },
    [key]
  );
  return { text, setText, restore };
}

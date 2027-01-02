import * as React from "react";
import { useMe } from "@/web/api/session";
import { isBlank } from "./chat-text";

// Unsent texts, one per user, conversation and thread, kept in this browser.
// The tab's own copy counts while it is open, so that a second tab does not
// change what is being typed here; the stored one is for the next visit.

const PREFIX = "menara:chat-draft:";

const draftKey = (userId: string, conversationId: string, rootId?: string) =>
  `${PREFIX}${userId}:${conversationId}:${rootId ?? ""}`;

const drafts = new Map<string, string>();
const listeners = new Set<() => void>();

/** Those whose text was written in this tab, not only read by it. */
const written = new Set<string>();

/** Null when storage is blocked: the draft lives as long as the tab. */
function readStored(key: string): string | null {
  try {
    return localStorage.getItem(key) ?? "";
  } catch {
    return null;
  }
}

function read(key: string): string {
  const known = drafts.get(key);
  if (known !== undefined) return known;
  const stored = readStored(key) ?? "";
  drafts.set(key, stored);
  return stored;
}

function write(key: string, text: string): void {
  if (read(key) !== text) put(key, text);
}

function put(key: string, text: string): void {
  drafts.set(key, text);
  if (text) written.add(key);
  else written.delete(key);
  try {
    if (text) localStorage.setItem(key, text);
    else localStorage.removeItem(key);
  } catch {
    // As above.
  }
  for (const listener of listeners) listener();
}

/**
 * The draft with what another tab stored since: that one alone when nothing
 * was written here, both when they differ.
 */
function readNewest(key: string): string {
  const mine = read(key);
  const stored = readStored(key);
  if (stored === null) return mine;
  if (!written.has(key) || stored.includes(mine)) return stored;
  if (isBlank(stored) || mine.includes(stored)) return mine;
  return `${mine}\n\n${stored}`;
}

/** The open editor of a sent message, in the pane of a channel or thread. */
export type ChatEdit = {
  messageId: string;
  /** Started from the message box. */
  fromBox: boolean;
  /** Its editor was on screen before: it does not take the focus again. */
  wasShown: boolean;
};

// Kept as long as the tab, like the files of an unsent message: opening the
// place anew takes nothing away that was typed.
const edits = new Map<string, ChatEdit>();
/** What was changed and not saved, by pane and message. */
const editTexts = new Map<string, string>();
const textKey = (pane: string, messageId: string) => `${pane}:${messageId}`;
function placeOf(key: string) {
  const [, conversationId = "", rootId = "", messageId = ""] = key.split(":");
  return { conversationId, rootId, messageId };
}

/** Whether its editor shows for the first time; `showEdit` says that it did. */
export const isNewEdit = (pane: string) => !edits.get(pane)?.wasShown;
export function showEdit(pane: string): void {
  const edit = edits.get(pane);
  if (edit) edit.wasShown = true;
}

export const editTextOf = (pane: string, messageId: string) =>
  editTexts.get(textKey(pane, messageId));

/** Null when nothing is changed in it. */
export function keepEditText(
  pane: string,
  messageId: string,
  text: string | null
): void {
  const key = textKey(pane, messageId);
  if (text === null) editTexts.delete(key);
  else editTexts.set(key, text);
  for (const listener of listeners) listener();
}

/** Whether a change to a sent message would be lost with the tab. */
export const hasUnsavedEdits = () => editTexts.size > 0;

/** The conversations they are in. */
export const editedConversations = () =>
  new Set([...editTexts.keys()].map((key) => placeOf(key).conversationId));

/** Gives up what was changed in a message that is deleted, in every pane. */
export const forgetEditsOf = (messageId: string): void =>
  forgetEdits((at) => at.messageId === messageId);

/**
 * Gives up what was changed in messages nobody can save any more; `rootId` is
 * empty for the pane of a conversation.
 */
export function forgetEdits(
  isGone: (at: ReturnType<typeof placeOf>) => boolean
): void {
  const gone = [...editTexts.keys()].filter((key) => isGone(placeOf(key)));
  if (gone.length === 0) return;
  for (const key of gone) editTexts.delete(key);
  for (const listener of listeners) listener();
}

/**
 * Which message is being edited in a pane; `rootId` for that of a thread. It
 * stays when the pane goes, unless nothing was changed.
 */
export function useChatEdit(conversationId: string, rootId?: string) {
  const userId = useMe()?.user.id ?? "";
  const pane = `${userId}:${conversationId}:${rootId ?? ""}`;
  const edit = React.useSyncExternalStore(
    subscribe,
    () => edits.get(pane) ?? null
  );
  const [change] = React.useState(() => (pane: string, next?: ChatEdit) => {
    if (next) edits.set(pane, next);
    else if (!edits.delete(pane)) return;
    for (const listener of listeners) listener();
  });
  const start = React.useCallback(
    (messageId: string, fromBox: boolean) =>
      change(pane, { messageId, fromBox, wasShown: false }),
    [pane, change]
  );
  /** Closes the editor; what was changed in it is there when it is opened. */
  const leave = React.useCallback(() => change(pane), [pane, change]);
  /** Gives up what was changed in this message, and closes its editor. */
  const close = React.useCallback(
    (messageId: string) => {
      keepEditText(pane, messageId, null);
      // By now it may be the one of another message.
      if (edits.get(pane)?.messageId === messageId) change(pane);
    },
    [pane, change]
  );
  // After the editor told the last of it, as it goes.
  React.useEffect(
    () => () => {
      const open = edits.get(pane);
      if (open && editTextOf(pane, open.messageId) === undefined) change(pane);
    },
    [pane, change]
  );
  return { pane, edit, start, leave, close };
}

/** Forgets every draft and edit: at sign-out, since the computer may be shared. */
export function forgetChatDrafts(): void {
  drafts.clear();
  written.clear();
  edits.clear();
  editTexts.clear();
  try {
    for (const key of Object.keys(localStorage)) {
      if (key.startsWith(PREFIX)) localStorage.removeItem(key);
    }
  } catch {
    // Storage blocked: nothing was kept.
  }
  for (const listener of listeners) listener();
}

/** Hears of every change to a draft or an edit. */
export function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/**
 * Adds a link below what the person has written in the channel's box and not
 * sent, unless it is there already.
 */
export function appendToDraft(
  userId: string,
  conversationId: string,
  link: string
): void {
  const key = draftKey(userId, conversationId);
  const now = readNewest(key);
  // Not the beginning of a longer address: issue 1 is not issue 12.
  const isThere = now
    .split(link)
    .slice(1)
    .some((after) => !/^(?:[\w/-]|[?#]\w)/.test(after));
  if (isThere) {
    put(key, now);
    return;
  }
  // The space keeps what is typed next out of the link. An ordinary one is
  // lost at the end of a text.
  const added = `${link}\u00a0`;
  put(key, isBlank(now) ? added : `${now}\n\n${added}`);
}

/** The draft of a channel, or of a thread in it with `rootId`. */
export function useChatDraft(conversationId: string, rootId?: string) {
  const userId = useMe()?.user.id ?? "";
  const key = draftKey(userId, conversationId, rootId);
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

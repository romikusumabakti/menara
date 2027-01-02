import {
  notifyManager,
  type QueryClient,
  useQueryClient,
} from "@tanstack/react-query";
import * as React from "react";
import type {
  ChatMessage,
  ChatMessagePage,
  ChatThreadPage,
} from "@/lib/chat/types";
import { warnBeforeUnload } from "@/lib/warn-before-unload";
import { chatThreadsQuery, sendMessage } from "@/web/api/chat";
import { ApiError } from "@/web/api/client";
import {
  forgetEdits,
  hasUnsavedEdits,
  subscribe as subscribeDrafts,
} from "./chat-drafts";
import { boxPlace, filesOf, messagePlace } from "./chat-files";
import {
  currentUser,
  forgetConversation,
  isNotFound,
  isWithin,
  learnFromRefusal,
  refetchWindows,
  showSent,
  showWritten,
  syncRoot,
} from "./chat-live";
import { refusalText } from "./chat-text";

/** Why a message was not sent. */
export type SendFailure = {
  /**
   * Whether sending the same text again can work: the network, the rate
   * limit, the server, or a session that ended. False for a refusal, which is
   * final.
   */
  canRetry: boolean;
  /** The refusal's code (`chatRootDeleted`, `chatMessageTooLong`, …). */
  code: string | null;
  /** The server's words for the user; null when it had none for them. */
  message: string | null;
};

/** A message on its way: shown below the stored ones. Its files: chat-files. */
export type PendingMessage = {
  nonce: string;
  body: string;
  /** `waiting`: for its files, or behind one that does. */
  state: "waiting" | "sending" | "failed";
  /** Set when failed. */
  failure: SendFailure | null;
};

type Place = { conversationId: string; rootId: string | null };
type Entry = Place & { userId: string | null; message: PendingMessage };

// Kept for the tab, so a message on its way or failed survives moving between
// conversations. One list per query client; a reload forgets it.
type Outbox = {
  entries: Entry[];
  listeners: Set<() => void>;
  /** Per place, the last send: one after the other keeps their order. */
  queues: Map<string, Promise<void>>;
  files: ReturnType<typeof filesOf>;
};

const outboxes = new WeakMap<QueryClient, Outbox>();

function outboxOf(client: QueryClient): Outbox {
  const known = outboxes.get(client);
  if (known) return known;
  const outbox: Outbox = {
    entries: [],
    listeners: new Set(),
    queues: new Map(),
    files: filesOf(client),
  };
  outboxes.set(client, outbox);
  // Going elsewhere in the app keeps all of it; closing the tab does not.
  let stopWarning: (() => void) | undefined;
  const warn = () => {
    const isLost =
      outbox.entries.length > 0 || outbox.files.isInBox() || hasUnsavedEdits();
    if (isLost) stopWarning ??= warnBeforeUnload();
    else {
      stopWarning?.();
      stopWarning = undefined;
    }
  };
  outbox.listeners.add(warn);
  outbox.files.subscribe(warn);
  subscribeDrafts(warn);
  // A stored message replaces its pending copy whichever way it arrives: the
  // answer, its event or a refetch.
  client.getQueryCache().subscribe((event) => {
    if (event.type !== "updated" || event.action.type !== "success") return;
    const [module, kind, id] = event.query.queryKey;
    if (module !== "chat" || (kind !== "messages" && kind !== "thread")) return;
    if (outbox.entries.length === 0 && !hasUnsavedEdits()) return;
    const { pages }: { pages: Pages } = event.query.state.data;
    const messages = pages.flatMap((page) => page.messages);
    forgetGone(kind, String(id), pages, messages);
    const stored = new Set(messages.map((message) => message.nonce));
    // Along with the query's own observers, so the pending copy goes in the
    // same render as the stored message comes.
    write(
      outbox,
      (entries) => entries.filter((entry) => !stored.has(entry.message.nonce)),
      notifyManager.schedule
    );
  });
  return outbox;
}

type Pages = (ChatMessagePage | ChatThreadPage)[];

/**
 * Gives up the changes to messages that are deleted, or were where these are
 * from and are there no more.
 */
function forgetGone(
  kind: "messages" | "thread",
  id: string,
  pages: Pages,
  messages: ChatMessage[]
): void {
  const [first, last] = [pages[0], pages.at(-1)];
  if (!(first && last) || !hasUnsavedEdits()) return;
  const roots = pages.flatMap((page) => ("root" in page ? page.root : []));
  const all = new Map(
    [...roots, ...messages].map((message) => [message.id, message])
  );
  const ends = { hasOlder: first.hasOlder, hasNewer: last.hasNewer };
  forgetEdits(({ conversationId, rootId, messageId }) => {
    const message = all.get(messageId);
    if (message) return message.deleted;
    const isHere =
      kind === "messages"
        ? conversationId === id && !rootId
        : rootId === id && messageId !== id;
    return isHere && isWithin(messages, ends, messageId);
  });
}

function write(
  outbox: Outbox,
  edit: (entries: Entry[]) => Entry[],
  notify: (listener: () => void) => void = (listener) => listener()
): void {
  const next = edit(outbox.entries);
  if (
    next.length === outbox.entries.length &&
    next.every((entry, index) => entry === outbox.entries[index])
  ) {
    return;
  }
  const gone = outbox.entries.filter(
    ({ message: { nonce } }) => !next.some((e) => e.message.nonce === nonce)
  );
  outbox.entries = next;
  for (const listener of outbox.listeners) notify(listener);
  // After whoever shows them has been told.
  notify(() => {
    for (const { message } of gone) {
      outbox.files.release(messagePlace(message.nonce));
    }
  });
}

function patch(
  outbox: Outbox,
  nonce: string,
  change: Pick<PendingMessage, "state" | "failure">
): void {
  write(outbox, (entries) =>
    entries.map((entry) =>
      entry.message.nonce === nonce
        ? { ...entry, message: { ...entry.message, ...change } }
        : entry
    )
  );
}

const currentUserId = (client: QueryClient) => currentUser(client)?.id ?? null;

function failureOf(error: unknown): SendFailure {
  if (!(error instanceof ApiError)) {
    return { canRetry: true, code: null, message: null };
  }
  return {
    canRetry:
      error.status === 401 ||
      error.status === 429 ||
      error.status >= 500 ||
      // The browser still has the files, and uploads them again.
      error.code === "chatFileInvalid",
    code: error.code ?? null,
    message: refusalText(error),
  };
}

/** How a message starts out behind those of its place. */
function firstState(
  outbox: Outbox,
  { conversationId, rootId }: Place,
  nonce: string
): "waiting" | "sending" {
  const waits =
    outbox.files.isBusy(messagePlace(nonce)) ||
    outbox.entries.some(
      (entry) =>
        entry.conversationId === conversationId &&
        entry.rootId === rootId &&
        entry.message.state === "waiting"
    );
  return waits ? "waiting" : "sending";
}

function enqueue(client: QueryClient, nonce: string): void {
  const outbox = outboxOf(client);
  const entry = outbox.entries.find((e) => e.message.nonce === nonce);
  if (!entry) return;
  const place = `${entry.conversationId}/${entry.rootId ?? ""}`;
  const before = outbox.queues.get(place) ?? Promise.resolve();
  const sent = before
    .then(() => post(client, outbox, entry))
    // A fault of ours must not hold up those behind it.
    .catch((error) => {
      console.error(error);
      const now = outbox.entries.find((e) => e.message.nonce === nonce);
      if (!now || now.message.state === "failed") return;
      patch(outbox, nonce, { state: "failed", failure: failureOf(error) });
    });
  outbox.queues.set(place, sent);
  void sent.then(() => {
    if (outbox.queues.get(place) === sent) outbox.queues.delete(place);
  });
}

/**
 * Sends it once its files are uploaded. Resolves with the server's answer, not
 * once it is shown.
 */
async function post(
  client: QueryClient,
  outbox: Outbox,
  { conversationId, rootId, userId, message: { nonce, body } }: Entry
): Promise<void> {
  const { files } = outbox;
  const place = messagePlace(nonce);
  await files.settled(place);
  // Shown as stored already.
  if (!outbox.entries.some((e) => e.message.nonce === nonce)) return;
  // Signed out meanwhile: nothing is sent for them in another session. It
  // stays theirs to send again.
  if (currentUserId(client) !== userId) {
    const failure = { canRetry: true, code: null, message: null };
    patch(outbox, nonce, { state: "failed", failure });
    return;
  }
  const failed = files.read(place).flatMap((file) => file.failure ?? []);
  if (failed.length > 0) {
    const canRetry = failed.every((failure) => failure.canRetry);
    const failure = { canRetry, code: null, message: null };
    patch(outbox, nonce, { state: "failed", failure });
    return;
  }
  patch(outbox, nonce, { state: "sending", failure: null });
  const fileIds = files.read(place).flatMap(({ stored }) => stored?.id ?? []);
  try {
    const stored = await sendMessage({
      conversationId,
      ...(rootId ? { rootId } : {}),
      body,
      nonce,
      ...(fileIds.length > 0 ? { fileIds } : {}),
    });
    const isTheirs = currentUserId(client) === userId;
    void (isTheirs ? showStored(client, stored) : Promise.resolve())
      // It is stored all the same: the pages show it once they are read again.
      .catch((error) => console.error(error))
      .finally(() => drop(outbox, nonce));
  } catch (error) {
    const failure = failureOf(error);
    if (failure.code === "chatFileInvalid") files.expire(place);
    patch(outbox, nonce, { state: "failed", failure });
    learnFromRefusal(client, error);
    if (isNotFound(error)) {
      // Not theirs to open any more: the open pages find out the same way.
      forgetConversation(client, conversationId);
      void refetchWindows(client, { id: nonce, conversationId, rootId });
    }
  }
}

function drop(outbox: Outbox, nonce: string): void {
  write(outbox, (entries) => entries.filter((e) => e.message.nonce !== nonce));
}

async function showStored(
  client: QueryClient,
  message: ChatMessage
): Promise<void> {
  showWritten(client, message);
  await showSent(client, message);
  if (!message.rootId) return;
  void syncRoot(client, message);
  // A first reply makes them follow the thread.
  void client.invalidateQueries({ queryKey: chatThreadsQuery().queryKey });
}

/**
 * Forgets every unsent text and file: for a deliberate sign-out, since the
 * computer may be shared. A session that ran out keeps them, for the same
 * person.
 */
export function forgetUnsent(client: QueryClient): void {
  const outbox = outboxOf(client);
  write(outbox, () => []);
  outbox.files.forget();
}

/** Whether it is only in this tab: the server may have one under way. */
const isHere = (outbox: Outbox, nonce: string) =>
  outbox.entries.some(
    ({ message }) => message.nonce === nonce && message.state !== "sending"
  );

const NONE: PendingMessage[] = [];

/**
 * Sends messages to a channel, or to a thread in it with `rootId`. `pending`
 * holds this place's messages that are not stored yet, oldest first; a stored
 * one leaves it in the same render as it appears among the messages. What is
 * sent takes the files of the place's box along.
 */
export function useSendMessage(conversationId: string, rootId?: string) {
  const client = useQueryClient();
  const outbox = outboxOf(client);
  const subscribe = React.useCallback(
    (listener: () => void) => {
      outbox.listeners.add(listener);
      return () => {
        outbox.listeners.delete(listener);
      };
    },
    [outbox]
  );
  const entries = React.useSyncExternalStore(subscribe, () => outbox.entries);
  const userId = currentUserId(client);
  const pending = React.useMemo(() => {
    const own = entries.filter(
      (entry) =>
        entry.conversationId === conversationId &&
        entry.rootId === (rootId ?? null) &&
        entry.userId === userId
    );
    return own.length > 0 ? own.map((entry) => entry.message) : NONE;
  }, [entries, conversationId, rootId, userId]);

  const send = React.useCallback(
    (body: string) => {
      const nonce = crypto.randomUUID();
      const user = currentUserId(client);
      const box = boxPlace({ userId: user, conversationId }, rootId ?? null);
      outbox.files.move(box, messagePlace(nonce));
      const place = { conversationId, rootId: rootId ?? null };
      const state = firstState(outbox, place, nonce);
      write(outbox, (all) => [
        ...all,
        {
          ...place,
          userId: user,
          message: { nonce, body, state, failure: null },
        },
      ]);
      enqueue(client, nonce);
    },
    [client, outbox, conversationId, rootId]
  );
  const retry = React.useCallback(
    (nonce: string) => {
      const entry = outbox.entries.find((e) => e.message.nonce === nonce);
      if (entry?.message.state !== "failed") return;
      outbox.files.retry(messagePlace(nonce));
      const state = firstState(outbox, entry, nonce);
      patch(outbox, nonce, { state, failure: null });
      enqueue(client, nonce);
    },
    [client, outbox]
  );
  /** Gives up one that the server has not been sent. */
  const discard = React.useCallback(
    (nonce: string) => {
      if (!isHere(outbox, nonce)) return;
      // Before it is released as a stored one's.
      outbox.files.drop(messagePlace(nonce));
      drop(outbox, nonce);
    },
    [outbox]
  );
  /** The same, but its files go back into the box. False when it is too late. */
  const takeBack = React.useCallback(
    (nonce: string) => {
      if (!isHere(outbox, nonce)) return false;
      const box = boxPlace(
        { userId: currentUserId(client), conversationId },
        rootId ?? null
      );
      outbox.files.move(messagePlace(nonce), box);
      drop(outbox, nonce);
      return true;
    },
    [client, outbox, conversationId, rootId]
  );
  return { send, pending, retry, discard, takeBack };
}

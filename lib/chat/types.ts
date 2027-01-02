import type { ChatNoticeType } from "@/lib/db/schema";
import type { IssueCard } from "@/lib/types";
import type { ReactionSummary } from "@/server/services/issues";

// Team chat types shared by the server and the browser.

/**
 * `general` is everybody's, one per instance; a `project` conversation is its
 * project's channel; `direct` is between a few people.
 */
export type ChatConversationKind = "general" | "project" | "direct";

export type { ReactionSummary };

/** A person as chat shows them: never their email or role. */
export type ChatPerson = {
  id: string;
  name: string;
  image: string | null;
  status: {
    emoji: string | null;
    text: string | null;
    expiresAt: string | null;
  } | null;
};

/**
 * A file of a message, read at `/api/chat-files/<id>`. Its type is what the
 * uploader's browser said, except that an image type which can be shown
 * (lib/inline-image) was checked against the bytes.
 */
export type ChatFile = {
  id: string;
  name: string;
  contentType: string;
  /** In bytes. */
  size: number;
  /** Of an image, as it is shown; null for other files or when unknown. */
  width: number | null;
  height: number | null;
};

/**
 * What a message that Menara posts itself is about: names and ids as they
 * were then, worded in the reader's language by the browser.
 */
export type ChatSystem = {
  /** A deploy of one component that finished. */
  type: "deploy";
  result: "success" | "failed";
  rollback: boolean;
  environment: string;
  component: string;
  version: string;
  /**
   * Who started it, or whose commit did. Of an account only the id is stored;
   * a reader gets its present name, and null once it is deleted. A name from
   * the forge has no id; with neither, the account was gone before the post.
   * Null when no person is known to have.
   */
  startedBy: { userId: string | null; name: string | null } | null;
  /**
   * Its run's page as it is addressed now; null when the run is gone, or the
   * reader may not see it.
   */
  href: string | null;
};

/** As it is stored: an address made of names would end with a rename. */
export type StoredChatSystem = Omit<ChatSystem, "href"> & { runId: string };

/**
 * What a message links to, as the reader may see it right now: an issue, or a
 * deploy run with its components.
 */
export type ChatCard =
  | {
      kind: "issue";
      /** The one key to show (lib/issue-key#issueKey). */
      key: string;
      title: string;
      status: IssueCard["status"];
      type: IssueCard["type"];
      href: string;
    }
  | {
      kind: "deploy";
      environment: string;
      version: string;
      component: string[];
      result: ChatDeployResult;
      href: string;
    };

/** `superseded`: a newer one took its place, or a part's, before it began. */
export type ChatDeployResult =
  "queued" | "running" | "success" | "failed" | "canceled" | "superseded";

/** The agent a person's message was sent through. */
export type ChatVia =
  | { channel: "assistant" }
  /** `client` is the name the app gave itself: text, never markup. */
  | { channel: "mcp"; client: string };

export type ChatMessage = {
  id: string;
  conversationId: string;
  /** The message this one replies to; null for a message in the channel. */
  rootId: string | null;
  /**
   * The id the viewer's browser gave the message when sending it; null on
   * messages of others.
   */
  nonce: string | null;
  /** Null once the account is deleted, and when `isSystem`. */
  author: ChatPerson | null;
  /** By Menara itself, also once it is deleted. Look at it before `author`. */
  isSystem: boolean;
  /**
   * What a message by Menara itself says; null when deleted. A tab may be newer
   * or older than the server: without it, or with a `type` it does not know, it
   * shows `body`.
   */
  system: ChatSystem | null;
  /**
   * Null when the author wrote it themselves, and when deleted. Missing from an
   * older server.
   */
  via: ChatVia | null;
  /** Null when deleted; empty only for a message with files. */
  body: string | null;
  /** In the order they were sent; none when deleted. */
  files: ChatFile[];
  /**
   * For the first three issues and deploys in the text, less those the reader
   * may not see or that do not exist: nothing tells the two apart. None for a
   * message by Menara itself. Missing from an older server.
   */
  cards: ChatCard[];
  createdAt: string;
  editedAt: string | null;
  deleted: boolean;
  reactions: ReactionSummary[];
  /** Null without replies, and always for a reply. */
  replies: {
    count: number;
    lastAt: string | null;
    /** The latest repliers, at most three, the latest first. */
    authors: ChatPerson[];
  } | null;
  /** The viewer follows the thread the message is in. */
  following: boolean;
};

/** Messages oldest first, and whether there are more on either side. */
export type ChatMessagePage = {
  messages: ChatMessage[];
  hasOlder: boolean;
  hasNewer: boolean;
};

export type ChatThreadPage = ChatMessagePage & {
  root: ChatMessage;
  /** How far the viewer read the thread; null when they never did. */
  lastReadId: string | null;
};

export type ChatConversationSummary = {
  id: string;
  kind: ChatConversationKind;
  project: { id: string; key: string; name: string } | null;
  /**
   * The other members of a direct conversation by name, deactivated ones
   * included; empty for the other kinds.
   */
  people: ChatPerson[];
  /** How many members of a direct conversation had their account deleted. */
  deletedCount: number;
  /**
   * Why nobody can send, edit or react here; null when they can. One's own
   * messages can still be deleted.
   */
  readOnly: "noOneLeft" | null;
  muted: boolean;
  /** Somebody else wrote in it after the marker; false when muted. */
  unread: boolean;
  /**
   * Unread mentions, plus unread replies in followed threads unless muted. In
   * a direct conversation unread messages and replies, and 0 when muted.
   * Counting stops at 100, which means "more than 99".
   */
  count: number;
  /**
   * Null when the viewer never read it: in a channel the last 7 days are
   * unread then, in a direct conversation everything (lib/chat/marker).
   */
  lastReadId: string | null;
  /** The newest message of the conversation itself, replies left out. */
  lastMessageAt: string | null;
};

export type ChatThreadSummary = {
  root: ChatMessage;
  conversationId: string;
  /**
   * Unread replies; when muted only those that mention the viewer, and in a
   * direct conversation none. Counting stops at 100, which means "more than
   * 99".
   */
  unread: number;
  lastReplyAt: string;
};

export type ChatThreadList = {
  threads: ChatThreadSummary[];
  /** The next page's `before`; null on the last page. */
  next: string | null;
};

/** A channel message that names an issue, as the issue's page lists it. */
export type ChatIssueDiscussion = {
  messageId: string;
  /** The thread it is in; null for a message in the channel. */
  rootId: string | null;
  conversation: Pick<ChatConversationSummary, "id" | "kind" | "project">;
  /** Null once the account is deleted. */
  author: ChatPerson | null;
  /** As in ChatMessage. */
  via: ChatVia | null;
  createdAt: string;
  /** The beginning of it, as plain text. */
  text: string;
};

export type ChatIssueDiscussions = {
  /** Newest first. */
  discussions: ChatIssueDiscussion[];
  /** The next page's `before`; null on the last page. */
  next: string | null;
};

/** A message a search found. */
export type ChatSearchHit = {
  messageId: string;
  /** The thread it is in; null for a message in the conversation itself. */
  rootId: string | null;
  conversation: Pick<
    ChatConversationSummary,
    "id" | "kind" | "project" | "people" | "deletedCount"
  >;
  /** Null once the account is deleted, and when `isSystem`. */
  author: ChatPerson | null;
  /** As in ChatMessage: by Menara itself, and what it says. */
  isSystem: boolean;
  system: ChatSystem | null;
  /** As in ChatMessage. */
  via: ChatVia | null;
  createdAt: string;
  /** As in ChatMessage: whether the text is still the one that was found. */
  editedAt: string | null;
  /**
   * Plain text around the first word that is in it, or its beginning: a word
   * may be in an address or a file's name only. Empty for files without text.
   */
  excerpt: string;
  /** The first file whose name has all the words. */
  fileName: string | null;
};

export type ChatSearchResult = {
  /** Newest first. */
  items: ChatSearchHit[];
  /** The next page's `before`; null on the last page. */
  next: string | null;
  /**
   * No word was long enough for the whole history: only the newest 100,000
   * messages were searched, of the conversations the person may open, or of
   * the one asked for.
   */
  newestOnly: boolean;
};

/**
 * What waits for a person in one conversation or thread, as the bell shows it.
 * Counted by the rules of the sidebar; one with nothing unread is not listed.
 * It stands among the other notifications, so `id`, `type`, `href` and
 * `createdAt` mean the same as there. There is no read one.
 */
export type ChatNotice = {
  id: string;
  /** A mention as long as an unread mention is in it. */
  type: ChatNoticeType;
  /** Where it opens: the conversation or, with `rootId`, the thread. */
  href: string;
  /** When something last happened there for the person. */
  createdAt: string;
  conversation: Pick<
    ChatConversationSummary,
    "id" | "kind" | "project" | "people" | "deletedCount"
  >;
  /** The thread; null for the conversation's own messages. */
  rootId: string | null;
  /** The newest of the unread messages counted here. */
  messageId: string;
  /**
   * Who wrote what is unread, the latest first, at most three, without those
   * whose account was deleted; `peopleCount` counts all, the deleted ones
   * together as one.
   */
  people: ChatPerson[];
  peopleCount: number;
  /** Unread messages that concern the person; 100 means "more than 99". */
  count: number;
};

/**
 * What a live event tells a browser: ids only, never a name or text. It is a
 * hint; the browser reads what changed through the API.
 */
export type ChatEvent = {
  conversationId: string;
  /** The thread it is about; null for a message in the channel. */
  rootId: string | null;
  /** Null when no single message is meant (`read`, `muted`). */
  messageId: string | null;
  /**
   * `created`: new. `message`: changed, a deleted one that stays included.
   * `removed`: gone. `read`: the person's own marker moved, in the channel or,
   * with `rootId`, in a thread. `muted`: they muted or unmuted it.
   *
   * A tab may be older than the server: it must take a value it does not know
   * as `message`, or without a `messageId` as a reason to read its lists.
   */
  change: "created" | "message" | "removed" | "read" | "muted";
  /**
   * False when what the person has unread cannot have changed: their own
   * message, a reply in a thread they do not follow, a reaction. The
   * conversation list needs no refetch then. True for one's own reply when it
   * marked earlier replies of others read, or is the first one in the thread:
   * the person follows it from then on.
   */
  affectsUnread: boolean;
  /**
   * Set for a direct conversation. The stream of an administrator acting as
   * a member leaves those events out.
   */
  direct?: true;
};

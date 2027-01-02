import { z } from "zod";
import { MAX_DIRECT_OTHERS } from "@/lib/chat/direct";
import { MAX_MESSAGE_FILES } from "@/lib/chat/file-limits";
import { MAX_EMOJI_INPUT_LENGTH } from "@/lib/emoji";
import { uuidSchema } from "@/lib/validation";
import { sessionRouter } from "@/server/router";
import {
  addReaction,
  deleteMessage,
  editMessage,
  getMessage,
  getMessages,
  getThread,
  listCandidates,
  listConversations,
  listDiscussions,
  listPeople,
  listThreads,
  markRead,
  markThreadRead,
  removeReaction,
  searchChat,
  sendMessage,
  setMuted,
  startDirect,
} from "@/server/services/chat";
import { json, query } from "@/server/validation";

const cursor = uuidSchema.optional();
const limit = z.coerce.number().int().min(1).max(100).default(50);

const messagesQuery = z
  .object({
    conversationId: uuidSchema,
    before: cursor,
    after: cursor,
    around: cursor,
    limit,
  })
  .refine((q) => [q.before, q.after, q.around].filter(Boolean).length <= 1);
const threadQuery = z
  .object({ rootId: uuidSchema, before: cursor, after: cursor, limit })
  .refine((q) => !(q.before && q.after));

// list-threads' own `next` (server/services/chat#formatThreadCursor).
const threadCursor = z
  .templateLiteral([z.enum(["unread", "read"]), ".", uuidSchema])
  .transform((value) => {
    const [state, lastReplyId = ""] = value.split(".");
    return { unread: state === "unread", lastReplyId };
  });

// An empty or overlong text and an emoji that is none are the service's coded
// refusals, after the 404 of a conversation the person may not open.
const reaction = z.object({
  id: uuidSchema,
  emoji: z.string().max(MAX_EMOJI_INPUT_LENGTH),
});

export const chatRouter = sessionRouter()
  .get("/list-conversations", async (c) => c.json(await listConversations()))
  .get("/get-messages", query(messagesQuery), async (c) => {
    const { conversationId, limit, ...cursor } = c.req.valid("query");
    return c.json(await getMessages(conversationId, cursor, limit));
  })
  .get("/get-message", query(z.object({ id: uuidSchema })), async (c) =>
    c.json(await getMessage(c.req.valid("query").id))
  )
  .get("/get-thread", query(threadQuery), async (c) => {
    const { rootId, limit, ...cursor } = c.req.valid("query");
    return c.json(await getThread(rootId, cursor, limit));
  })
  .get(
    "/list-threads",
    query(z.object({ before: threadCursor.optional() })),
    async (c) => c.json(await listThreads(c.req.valid("query").before ?? null))
  )
  .get(
    "/list-people",
    query(z.object({ conversationId: uuidSchema })),
    async (c) => c.json(await listPeople(c.req.valid("query").conversationId))
  )
  .get(
    "/list-issue-discussions",
    query(z.object({ issueId: uuidSchema, before: cursor })),
    async (c) => {
      const { issueId, before } = c.req.valid("query");
      return c.json(await listDiscussions(issueId, before));
    }
  )
  // Too little or too much to search for is the service's coded refusal.
  .get(
    "/search",
    query(
      z.object({
        q: z.string(),
        conversationId: uuidSchema.optional(),
        authorId: uuidSchema.optional(),
        before: cursor,
      })
    ),
    async (c) =>
      c.json(await searchChat(c.req.valid("query"), c.req.raw.signal))
  )
  .get("/list-candidates", async (c) => c.json(await listCandidates()))
  .post(
    "/start-direct",
    json(
      z.object({ userIds: z.array(uuidSchema).min(1).max(MAX_DIRECT_OTHERS) })
    ),
    async (c) => c.json(await startDirect(c.req.valid("json").userIds))
  )
  .post(
    "/send-message",
    json(
      z.object({
        conversationId: uuidSchema,
        rootId: uuidSchema.optional(),
        body: z.string(),
        nonce: uuidSchema,
        fileIds: z.array(uuidSchema).max(MAX_MESSAGE_FILES).optional(),
      })
    ),
    async (c) => c.json(await sendMessage(c.req.valid("json")))
  )
  .post(
    "/edit-message",
    json(z.object({ id: uuidSchema, body: z.string() })),
    async (c) => {
      const { id, body } = c.req.valid("json");
      return c.json(await editMessage(id, body));
    }
  )
  .post("/delete-message", json(z.object({ id: uuidSchema })), async (c) =>
    c.json(await deleteMessage(c.req.valid("json").id))
  )
  .post("/add-reaction", json(reaction), async (c) => {
    const { id, emoji } = c.req.valid("json");
    return c.json(await addReaction(id, emoji));
  })
  .post("/remove-reaction", json(reaction), async (c) => {
    const { id, emoji } = c.req.valid("json");
    return c.json(await removeReaction(id, emoji));
  })
  .post(
    "/mark-read",
    json(z.object({ conversationId: uuidSchema, messageId: uuidSchema })),
    async (c) => {
      const { conversationId, messageId } = c.req.valid("json");
      return c.json(await markRead(conversationId, messageId));
    }
  )
  .post(
    "/mark-thread-read",
    json(z.object({ rootId: uuidSchema, messageId: uuidSchema })),
    async (c) => {
      const { rootId, messageId } = c.req.valid("json");
      return c.json(await markThreadRead(rootId, messageId));
    }
  )
  .post(
    "/set-muted",
    json(z.object({ conversationId: uuidSchema, muted: z.boolean() })),
    async (c) => {
      const { conversationId, muted } = c.req.valid("json");
      return c.json(await setMuted(conversationId, muted));
    }
  );

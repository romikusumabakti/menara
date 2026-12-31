import { z } from "zod";
import { uuidSchema } from "@/lib/validation";
import { sessionRouter } from "@/server/router";
import {
  getMessage,
  getMessages,
  getThread,
  listConversations,
  listPeople,
  listThreads,
} from "@/server/services/chat";
import { query } from "@/server/validation";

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
  );

import { UI_MESSAGE_STREAM_HEADERS } from "ai";
import { bodyLimit } from "hono/body-limit";
import { z } from "zod";
import { getSuggestions } from "@/lib/assistant/suggestions";
import { uuidSchema } from "@/lib/validation";
import { refuseWhileImpersonating } from "@/server/impersonation";
import { sessionRouter } from "@/server/router";
import {
  conversationIdInputSchema,
  createConversation,
  createConversationInputSchema,
  createJiraIssue,
  deleteConversation,
  draftIdInputSchema,
  editQuestion,
  editQuestionInputSchema,
  getAllowance,
  getConversation,
  listConversations,
  listConversationsInputSchema,
  listDraftProjects,
  listIssueAttachmentsForPicker,
  pinConversation,
  pinConversationInputSchema,
  rateAnswer,
  rateAnswerInputSchema,
  renameConversation,
  renameConversationInputSchema,
  retryAnswer,
  saveDraft,
  saveDraftInputSchema,
  sendMessage,
  sendMessageInputSchema,
  stopAnswer,
} from "@/server/services/assistant";
import {
  deleteUpload,
  downloadFile,
  fileTooLarge,
  UPLOAD_BODY_LIMIT,
  uploadFile,
  uploadGate,
} from "@/server/services/assistant-files";
import {
  downloadSharedFile,
  getShare,
  getShared,
  leaveShare,
  listShared,
  removeShareRecipient,
  removeShareRecipientInputSchema,
  shareConversation,
  shareConversationInputSchema,
  shareIdInputSchema,
  stopSharing,
  updateShare,
} from "@/server/services/assistant-shares";
import { openAnswerStream } from "@/server/services/assistant-stream";
import { json, query } from "@/server/validation";

/** The assistant's chats. Each service function authorizes the caller. */
export const assistantRouter = sessionRouter()
  // An impersonating admin starts no turn: its tools would act as the user.
  .use("/send-message", async (_c, next) => {
    await refuseWhileImpersonating();
    await next();
  })
  .use("/retry-answer", async (_c, next) => {
    await refuseWhileImpersonating();
    await next();
  })
  .use("/edit-last-question", async (_c, next) => {
    await refuseWhileImpersonating();
    await next();
  })
  // A rating is the person's own opinion, never one given in their name.
  .use("/rate-answer", async (_c, next) => {
    await refuseWhileImpersonating();
    await next();
  })
  // Nor does an admin decide in their name who reads their chats.
  .use("/share-conversation", async (_c, next) => {
    await refuseWhileImpersonating();
    await next();
  })
  .use("/remove-share-recipient", async (_c, next) => {
    await refuseWhileImpersonating();
    await next();
  })
  .use("/update-share", async (_c, next) => {
    await refuseWhileImpersonating();
    await next();
  })
  .use("/stop-sharing", async (_c, next) => {
    await refuseWhileImpersonating();
    await next();
  })
  .use("/leave-share", async (_c, next) => {
    await refuseWhileImpersonating();
    await next();
  })
  .get("/allowance", async (c) => c.json(await getAllowance()))
  // Starter questions from the caller's own activity (scoped by the queries).
  .get("/suggestions", async (c) => c.json({ items: await getSuggestions() }))
  // The caller's own conversations, all projects: `{ pinned, recent }`,
  // never a temporary chat; `query` searches titles and message text.
  .get("/list-conversations", query(listConversationsInputSchema), async (c) =>
    c.json(await listConversations(c.req.valid("query")))
  )
  // `{ temporary: true }` for a temporary chat.
  .post(
    "/create-conversation",
    json(createConversationInputSchema),
    async (c) => c.json(await createConversation(c.req.valid("json")))
  )
  .post("/pin-conversation", json(pinConversationInputSchema), async (c) => {
    const { conversationId, pinned } = c.req.valid("json");
    return c.json(await pinConversation(conversationId, pinned));
  })
  .get(
    "/get-conversation",
    query(z.object({ conversationId: uuidSchema })),
    async (c) =>
      c.json(await getConversation(c.req.valid("query").conversationId))
  )
  .post(
    "/rename-conversation",
    json(renameConversationInputSchema),
    async (c) => {
      const { conversationId, title } = c.req.valid("json");
      await renameConversation(conversationId, title);
      return c.json({ id: conversationId });
    }
  )
  // With its messages, drafts and files; a running answer stops.
  .post("/delete-conversation", json(conversationIdInputSchema), async (c) => {
    const { conversationId } = c.req.valid("json");
    await deleteConversation(conversationId);
    return c.json({ id: conversationId });
  })
  // The running answer ends as failed (assistant.stopped), keeping its text.
  .post("/stop-answer", json(conversationIdInputSchema), async (c) =>
    c.json(await stopAnswer(c.req.valid("json").conversationId))
  )
  // Replaces the last answer with a new one to the same question.
  .post("/retry-answer", json(conversationIdInputSchema), async (c) =>
    c.json(await retryAnswer(c.req.valid("json").conversationId))
  )
  // Replaces the last question's text and its answer (stop a running one first).
  .post("/edit-last-question", json(editQuestionInputSchema), async (c) =>
    c.json(await editQuestion(c.req.valid("json")))
  )
  // `{ rating: null }` clears it.
  .post("/rate-answer", json(rateAnswerInputSchema), async (c) => {
    const input = c.req.valid("json");
    await rateAnswer(input);
    return c.json({ id: input.messageId });
  })
  .post("/send-message", json(sendMessageInputSchema), async (c) =>
    c.json(await sendMessage(c.req.valid("json")))
  )
  /**
   * One file for the next question (multipart, field `file`) →
   * `{ id, filename, mediaType, size }`. The gate runs first, then the body
   * is capped before it is parsed, so an oversized request is a 413 without
   * being buffered whole.
   */
  .post(
    "/upload",
    uploadGate,
    bodyLimit({
      maxSize: UPLOAD_BODY_LIMIT,
      onError: async () => {
        throw await fileTooLarge();
      },
    }),
    async (c) =>
      c.json(
        await uploadFile(async () => {
          const form = await c.req.raw.formData().catch(() => null);
          const file = form?.get("file");
          return file instanceof File ? file : null;
        })
      )
  )
  // The caller's own upload, while no question carries it.
  .delete("/upload/:id", async (c) => {
    const id = c.req.param("id");
    await deleteUpload(id);
    return c.json({ id });
  })
  // The caller's own file of a chat, uploaded or made in it, as a download.
  .get("/files/:id", (c) => downloadFile(c.req.param("id")))
  // Sharing: a frozen copy of the caller's chat for chosen people.
  // Its share, whether it can be shared now and who could open it.
  .get("/get-share", query(conversationIdInputSchema), async (c) =>
    c.json(await getShare(c.req.valid("query").conversationId))
  )
  // The first people make the copy; later ones get that same copy.
  .post("/share-conversation", json(shareConversationInputSchema), async (c) =>
    c.json(await shareConversation(c.req.valid("json")))
  )
  // `{ stopped: true }` when it was the last person.
  .post(
    "/remove-share-recipient",
    json(removeShareRecipientInputSchema),
    async (c) => c.json(await removeShareRecipient(c.req.valid("json")))
  )
  // Replaces the copy with the chat as it is now.
  .post("/update-share", json(conversationIdInputSchema), async (c) =>
    c.json(await updateShare(c.req.valid("json").conversationId))
  )
  .post("/stop-sharing", json(conversationIdInputSchema), async (c) =>
    c.json(await stopSharing(c.req.valid("json").conversationId))
  )
  // What others shared with the caller, only what they can open now.
  .get("/list-shared", async (c) => c.json(await listShared()))
  // Any id that is not open to the caller is the same 404, as below.
  .get("/get-shared", query(shareIdInputSchema), async (c) =>
    c.json(await getShared(c.req.valid("query").shareId))
  )
  .post("/leave-share", json(shareIdInputSchema), async (c) =>
    c.json(await leaveShare(c.req.valid("json").shareId))
  )
  .get("/shared-files/:id", (c) => downloadSharedFile(c.req.param("id")))
  // Drafts: saved by the assistant's draft tools, edited by the user, and
  // (Jira drafts) created as an issue on an explicit request.
  // The projects a draft can be filed in, each with its push switch.
  .get("/draft-projects", async (c) => c.json(await listDraftProjects()))
  .post("/save-draft", json(saveDraftInputSchema), async (c) =>
    c.json(await saveDraft(c.req.valid("json")))
  )
  .post("/create-jira-issue", json(draftIdInputSchema), async (c) =>
    c.json(await createJiraIssue(c.req.valid("json")))
  )
  .get(
    "/list-issue-attachments",
    query(z.object({ issueKey: z.string().max(64) })),
    async (c) => {
      const { issueKey } = c.req.valid("query");
      return c.json(await listIssueAttachmentsForPicker(issueKey));
    }
  )
  /**
   * The live answer of a chat as an AI SDK UI message stream, from its first
   * chunk (lib/assistant/turn-stream.ts); 204 when none is running.
   */
  .get("/answer-stream", query(conversationIdInputSchema), async (c) => {
    const stream = await openAnswerStream(c.req.valid("query").conversationId);
    if (!stream) return c.body(null, 204);
    return new Response(stream.pipeThrough(new TextEncoderStream()), {
      headers: {
        ...UI_MESSAGE_STREAM_HEADERS,
        "cache-control": "no-cache, no-transform",
        "x-accel-buffering": "no",
      },
    });
  });

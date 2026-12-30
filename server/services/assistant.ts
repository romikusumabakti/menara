import { z } from "zod";
import { accessScopeFromSession } from "@/lib/access-scope";
import {
  awaitedApprovalIds,
  lapseSupersededApprovals,
} from "@/lib/assistant/approval-turns";
import {
  ATTACHMENT_ID_PATTERN,
  formatAttachmentRef,
  JIRA_KEY_PATTERN,
} from "@/lib/assistant/attachment-refs";
import {
  type AssistantRuntime,
  loadAssistantRuntime,
} from "@/lib/assistant/client";
import {
  type QuestionContext,
  type QuestionContextInput,
  questionContextInputSchema,
} from "@/lib/assistant/context";
import {
  type ConversationDetail,
  type ConversationList,
  type ConversationOwner,
  type CreatedTurn,
  deleteConversationRows,
  editLastQuestion,
  failQueuedMessage,
  findConversation,
  findEnvironment,
  findProject,
  insertConversation,
  insertTurn,
  lastQuestionContext,
  listConversationsOf,
  loadAssistantLimits,
  loadConversationDetail,
  replaceLastAnswer,
  SEARCH_QUERY_MAX_CHARS,
  setConversationPinned,
  stopPendingAnswer,
  TITLE_MAX_CHARS,
  updateConversationTitle,
} from "@/lib/assistant/conversation-store";
import {
  type DraftOwner,
  type DraftProject,
  findDraftOwner,
  findUnlinkedRemoteOf,
  loadDraftProjects,
  updateDraftContent,
} from "@/lib/assistant/draft-store";
import { draftContentSchema } from "@/lib/assistant/drafts";
import {
  ASSISTANT_ERROR_MESSAGE_KEYS,
  type AssistantErrorCodeKey,
} from "@/lib/assistant/errors";
import { removeStoredUpload } from "@/lib/assistant/file-store";
import { enqueueAssistantTurn } from "@/lib/assistant/queue";
import {
  clearRating,
  findRatedMessage,
  type RatedMessage,
  setRating,
} from "@/lib/assistant/rating-store";
import {
  type QuestionSubjectInput,
  questionSubjectInputSchema,
  type StoredSubject,
} from "@/lib/assistant/subject";
import {
  describeSubjects,
  resolveSubject,
} from "@/lib/assistant/subject-resolver";
import {
  type IssueAttachment,
  listIssueAttachments,
  normalizeJiraKey,
  visibleIssueByKey,
} from "@/lib/assistant/tools/context";
import { MAX_UPLOADS_PER_QUESTION } from "@/lib/assistant/upload-types";
import { quotaDayResetsAt, spentTodayUsd } from "@/lib/assistant/usage";
import { loadAssistantViewer } from "@/lib/assistant/viewer";
import { requireSession } from "@/lib/auth-session";
import {
  accessibleProjectIds,
  ForbiddenError,
  getProjectAccess,
  requireProjectPermission,
} from "@/lib/authz";
import { createJiraIssueFromDraft, JiraCreateError } from "@/lib/jira/create";
import { canProject } from "@/lib/permissions";
import { deleteObject } from "@/lib/storage";
import { uuidSchema } from "@/lib/validation";
import { CodedHTTPException, notFound } from "@/server/errors";
import { getServerTranslator } from "@/server/i18n";

/**
 * The assistant's chat API. Every function authorizes the caller itself.
 * Chats (conversations) are global (not bound to a project) and sit behind the
 * global gate (requireAssistantGate). A conversation is visible to its owner
 * only (admins included: audit goes through the database and the usage
 * view), and another user's conversation, message or draft is a 404, so ids
 * of other users' chats reveal nothing. Each question carries a context
 * (lib/assistant/context.ts); a pinned project or environment needs
 * assistant:use on its project when the question is sent, and is checked
 * again when the turn runs (lib/assistant/run-turn.ts). So is the object a
 * question names as on screen (lib/assistant/subject.ts), which must be one
 * the caller may open.
 */

export const MAX_MESSAGE_CHARS = 8000;
export const MAX_ATTACHMENTS = 10;

export const sendMessageInputSchema = z.object({
  conversationId: uuidSchema,
  text: z.string().trim().min(1).max(MAX_MESSAGE_CHARS),
  // What the question asks about: automatic, a pinned project (its
  // branches) or a pinned environment (its running commits). Required, so a
  // client cannot drop it by omission.
  context: questionContextInputSchema,
  // What is on screen, by identifier only: its label is the server's.
  subject: questionSubjectInputSchema.optional(),
  // Each ticked attachment with the issue it is on, so the model can read it.
  attachments: z
    .array(
      z.strictObject({
        issueKey: z.string().regex(JIRA_KEY_PATTERN),
        attachmentId: z.string().regex(ATTACHMENT_ID_PATTERN),
      })
    )
    .max(MAX_ATTACHMENTS)
    .optional(),
  // The caller's unsent uploads (POST /upload). More than
  // MAX_UPLOADS_PER_QUESTION is a coded refusal, so the bound here is only
  // against oversized bodies.
  fileIds: z
    .array(uuidSchema)
    .max(MAX_UPLOADS_PER_QUESTION * 5)
    .optional(),
});

export type SendMessageInput = z.infer<typeof sendMessageInputSchema>;

/**
 * A coded refusal, worded in the caller's language for logs and old
 * clients; `params` (a Date sent as ISO) let the client word it itself.
 */
export async function refusal(
  status: 400 | 404 | 409 | 413 | 415 | 422 | 429 | 502 | 503,
  code: AssistantErrorCodeKey,
  params?: Record<string, string | number | Date>
): Promise<CodedHTTPException> {
  const t = await getServerTranslator("assistantErrors");
  const message = t(ASSISTANT_ERROR_MESSAGE_KEYS[code], params);
  return new CodedHTTPException(
    status,
    code,
    message,
    params
      ? Object.fromEntries(
          Object.entries(params).map(([key, value]) => [
            key,
            value instanceof Date ? value.toISOString() : value,
          ])
        )
      : undefined
  );
}

/**
 * The global gate in front of every conversation: the assistant is switched
 * on with a key (else the assistant.not_configured refusal) and the caller
 * sees at least one project (else 403).
 */
export async function requireAssistantGate() {
  const session = await requireSession();
  const limits = await loadAssistantLimits();
  if (!(limits.enabled && limits.hasApiKey)) {
    throw await refusal(503, "assistant.not_configured");
  }
  const visible = await accessibleProjectIds();
  if (visible !== "all" && visible.length === 0) throw new ForbiddenError();
  return session;
}

/**
 * The caller's own conversation, found by `find` once the gate passed.
 * Unknown or someone else's: 404. A conversation stays its owner's when a
 * project it asked about is lost: each question's context is checked on its
 * own (resolveQuestionContext, and again when the turn runs).
 */
async function requireOwnConversation(
  find: () => Promise<ConversationOwner | null>
): Promise<{ conversation: ConversationOwner; userId: string }> {
  const session = await requireAssistantGate();
  const conversation = await find();
  if (!conversation || conversation.userId !== session.user.id) notFound();
  return { conversation, userId: session.user.id };
}

/** The caller's own conversation by id; unknown or someone else's: 404. */
export function ownConversation(conversationId: string) {
  return requireOwnConversation(async () =>
    uuidSchema.safeParse(conversationId).success
      ? findConversation(conversationId)
      : null
  );
}

export const listConversationsInputSchema = z.object({
  query: z.string().max(SEARCH_QUERY_MAX_CHARS).optional(),
});

/**
 * The caller's own conversations, all projects: pinned (most recently pinned
 * first) and recent (newest first), never a temporary chat. A `query`
 * searches the caller's chats only, by title or message text.
 */
export async function listConversations(
  input: z.infer<typeof listConversationsInputSchema> = {}
): Promise<ConversationList> {
  const session = await requireAssistantGate();
  return listConversationsOf(session.user.id, { query: input.query });
}

export const createConversationInputSchema = z.object({
  // Never listed, searched, pinned or auto-titled; deleted 24 h after its
  // last activity.
  temporary: z.boolean().optional(),
});

/** A new conversation; each question then picks its context. */
export async function createConversation(
  input: z.infer<typeof createConversationInputSchema> = {}
): Promise<{ id: string }> {
  const session = await requireAssistantGate();
  const id = await insertConversation({
    userId: session.user.id,
    temporary: input.temporary ?? false,
  });
  return { id };
}

export const pinConversationInputSchema = z.object({
  conversationId: uuidSchema,
  pinned: z.boolean(),
});

/**
 * Pins or unpins the caller's own conversation; a temporary chat is
 * refused (assistant.temporary_chat).
 */
export async function pinConversation(
  conversationId: string,
  pinned: boolean
): Promise<{ id: string; pinned: boolean }> {
  const { conversation, userId } = await ownConversation(conversationId);
  const result = await setConversationPinned(userId, conversation.id, pinned);
  if (result === "not_found") notFound();
  if (result === "temporary") {
    throw await refusal(409, "assistant.temporary_chat");
  }
  return { id: conversation.id, pinned };
}

export const renameConversationInputSchema = z.object({
  conversationId: uuidSchema,
  // One line, 1..TITLE_MAX_CHARS characters (code points), like a title
  // taken from the first question.
  title: z
    .string()
    .max(TITLE_MAX_CHARS * 4)
    .transform((title) => title.trim().replace(/\s+/g, " "))
    .refine((title) => {
      const length = Array.from(title).length;
      return length >= 1 && length <= TITLE_MAX_CHARS;
    }),
});

export const conversationIdInputSchema = z.object({
  conversationId: uuidSchema,
});

/** Renames the caller's own conversation (`title` validated by the route). */
export async function renameConversation(
  conversationId: string,
  title: string
): Promise<void> {
  const { conversation } = await ownConversation(conversationId);
  await updateConversationTitle(conversation.id, title);
}

/**
 * Deletes the caller's own conversation with its messages, drafts and files;
 * a Jira issue created from a draft stays. A turn still queued or streaming
 * stops when it next writes (lib/assistant/run-turn.ts). The stored file
 * objects are removed after the commit: one that cannot be removed is logged
 * and left behind, never the rows.
 */
export async function deleteConversation(
  conversationId: string
): Promise<void> {
  const { conversation } = await ownConversation(conversationId);
  const keys = await deleteConversationRows(conversation.id);
  await Promise.all(
    keys.map((key) =>
      deleteObject(key).catch((error) => {
        console.error(
          `[assistant] could not delete stored file ${key} of a deleted chat:`,
          error
        );
      })
    )
  );
}

/** requireProjectPermission with an invisible-or-forbidden project as 404. */
async function usableOr404(
  check: () => ReturnType<typeof requireProjectPermission>
): Promise<string> {
  try {
    return (await check()).projectId;
  } catch (error) {
    if (error instanceof ForbiddenError) notFound();
    throw error;
  }
}

/**
 * The context a question asks about, checked against the caller: a pinned
 * project, or a pinned environment, needs assistant:use on its project, else
 * 404 (as for a project that does not exist). Automatic needs nothing more
 * than the gate.
 */
export async function resolveQuestionContext(
  input: QuestionContextInput
): Promise<QuestionContext> {
  switch (input.kind) {
    case "auto":
      return { kind: "auto" };
    case "project": {
      await usableOr404(() =>
        requireProjectPermission(
          { projectId: input.projectId },
          { assistant: ["use"] }
        )
      );
      const project = await findProject(input.projectId);
      if (!project) notFound();
      return {
        kind: "project",
        projectId: project.id,
        projectName: project.name,
      };
    }
    case "environment": {
      const projectId = await usableOr404(() =>
        requireProjectPermission(
          { environmentId: input.environmentId },
          { assistant: ["use"] }
        )
      );
      const environment = await findEnvironment(input.environmentId);
      if (!environment || environment.projectId !== projectId) notFound();
      return {
        kind: "environment",
        environmentId: environment.id,
        environmentName: environment.name,
        projectId: environment.projectId,
        projectName: environment.projectName,
      };
    }
  }
}

/**
 * What the question names as on screen. One the caller cannot open is a 404
 * with its own code, whether it is missing or hidden from them: the client
 * tells it from anything else a send may not find.
 */
async function requireSubject(
  input: QuestionSubjectInput
): Promise<StoredSubject> {
  const resolved = await resolveSubject(await accessScopeFromSession(), input);
  if (!resolved) throw await refusal(404, "assistant.subject_gone");
  return resolved.stored;
}

/**
 * The caller's conversation. A draft's project shows only while the caller
 * sees it: one they lost reads as none, to be chosen again. What was on screen
 * for a question links to its page only while the caller may open it.
 */
export async function getConversation(
  conversationId: string
): Promise<ConversationDetail> {
  await ownConversation(conversationId);
  const detail = await loadConversationDetail(conversationId);
  if (!detail) notFound();
  const { roles } = await getProjectAccess();
  const stored = detail.messages.flatMap((m) => m.subject ?? []);
  const subjects =
    stored.length > 0
      ? await describeSubjects(await accessScopeFromSession(), stored)
      : [];
  return {
    ...detail,
    messages: detail.messages.map((message) => ({
      ...message,
      // Described in the order they were collected above.
      subject: message.subject ? (subjects.shift() ?? null) : null,
    })),
    drafts: detail.drafts.map((draft) => ({
      ...draft,
      projectId:
        draft.projectId && roles[draft.projectId] ? draft.projectId : null,
    })),
  };
}

/** The usable runtime, else the assistant.not_configured refusal. */
async function requireRuntime(): Promise<AssistantRuntime> {
  let runtime: AssistantRuntime | null;
  try {
    runtime = await loadAssistantRuntime();
  } catch (error) {
    // A key the current SECRETS_KEY cannot decrypt is as good as none.
    console.error("[assistant] could not load the runtime:", error);
    runtime = null;
  }
  if (!runtime) throw await refusal(503, "assistant.not_configured");
  return runtime;
}

/** Refuses once the user has spent the day's cap. */
async function requireAllowance(
  userId: string,
  runtime: { dailyCapUsd: number },
  now: Date
): Promise<void> {
  const spent = await spentTodayUsd(userId, now);
  if (spent >= runtime.dailyCapUsd) {
    throw await refusal(429, "assistant.daily_cap_reached", {
      resetsAt: quotaDayResetsAt(now),
    });
  }
}

/**
 * Stores the question with its context, what was on screen, its uploaded files
 * and a queued answer, then queues the turn. A pinned project or environment
 * must be one the caller may use the assistant on, the object on screen one
 * they may open, and each file one of their unsent uploads, else 404. Refuses
 * when the assistant is off or has no usable key, when the caller has spent
 * the day's cap, or while the conversation's previous answer is still running.
 */
export async function sendMessage(
  input: SendMessageInput
): Promise<CreatedTurn> {
  const { conversation, userId } = await ownConversation(input.conversationId);
  const context = await resolveQuestionContext(input.context);
  const subject = input.subject ? await requireSubject(input.subject) : null;
  const fileIds = [...new Set(input.fileIds ?? [])];
  if (fileIds.length > MAX_UPLOADS_PER_QUESTION) {
    throw await refusal(400, "assistant.too_many_files", {
      max: MAX_UPLOADS_PER_QUESTION,
    });
  }

  const now = new Date();
  await requireAllowance(userId, await requireRuntime(), now);

  const turn = await insertTurn({
    conversationId: conversation.id,
    text: input.text,
    // Stored as `KEY:id` (lib/assistant/attachment-refs.ts), deduplicated.
    attachmentIds: [
      ...new Set((input.attachments ?? []).map(formatAttachmentRef)),
    ],
    fileIds,
    context,
    subject,
    now,
  });
  if (turn === "busy") throw await refusal(409, "assistant.busy");
  // Deleted between the check above and the insert.
  if (turn === "context_gone") notFound();
  // A file that is not the caller's own unsent upload (another user's, sent
  // already, removed, or unknown): 404, and nothing was written.
  if (turn === "files_gone") notFound();

  await lapseSupersededApprovals(conversation.id, userId);
  await enqueueOrFail(turn.assistantMessageId);
  return turn;
}

/**
 * Queues the job of a committed queued answer, so the worker always finds the
 * rows it is given. When it cannot be queued the answer fails
 * (assistant.unavailable) and the caller gets that 503.
 */
async function enqueueOrFail(assistantMessageId: string): Promise<void> {
  try {
    await enqueueAssistantTurn(assistantMessageId);
  } catch (error) {
    console.error("[assistant] could not enqueue the turn:", error);
    await failQueuedMessage(assistantMessageId, "assistant.unavailable");
    throw await refusal(503, "assistant.unavailable");
  }
}

/**
 * Removes the objects of files whose rows are gone, whatever became of the
 * new answer. Not awaited: storage that hangs must hold up neither the answer
 * nor the response. A failure is logged (removeStoredUpload never rejects).
 */
function removeInBackground(storageKeys: string[]): void {
  for (const key of storageKeys) void removeStoredUpload(key);
}

/**
 * Retry: replaces the caller's last answer (done or failed, a stopped one
 * included) with a new queued one that answers the same question; the files
 * the old one made go with it, objects included. Counts against the daily
 * allowance like a send.
 */
export async function retryAnswer(
  conversationId: string
): Promise<{ assistantMessageId: string }> {
  const { conversation, userId } = await ownConversation(conversationId);
  const now = new Date();
  await requireAllowance(userId, await requireRuntime(), now);

  // Retry answers the same question as asked, so its context must still be
  // usable: checked before the old answer is replaced (the worker checks
  // again when the turn runs).
  await requireUsableLastContext(conversation.id);

  const awaited = await awaitedApprovalIds(conversation.id, {
    includeLatest: true,
  });
  const result = await replaceLastAnswer(conversation.id, now);
  if (result === "busy") throw await refusal(409, "assistant.busy");
  if (result === "nothing_to_retry") {
    throw await refusal(409, "assistant.nothing_to_retry");
  }
  const { storageKeys, ...turn } = result;
  try {
    await lapseSupersededApprovals(conversation.id, userId, awaited);
    await enqueueOrFail(turn.assistantMessageId);
  } finally {
    removeInBackground(storageKeys);
  }
  return turn;
}

export const editQuestionInputSchema = z.object({
  conversationId: uuidSchema,
  text: z.string().trim().min(1).max(MAX_MESSAGE_CHARS),
});

/**
 * Edit of the last question: its text is replaced and its answer with a new
 * queued one (the files the old one made go, as for a retry), then the turn is
 * queued. Checked like a retry: the daily allowance, and the question's
 * context must still be usable. Refused while the answer runs
 * (assistant.busy: stop it first) and before any question.
 */
export async function editQuestion(
  input: z.infer<typeof editQuestionInputSchema>
): Promise<CreatedTurn> {
  const { conversation, userId } = await ownConversation(input.conversationId);
  const now = new Date();
  await requireAllowance(userId, await requireRuntime(), now);
  await requireUsableLastContext(conversation.id);

  const awaited = await awaitedApprovalIds(conversation.id, {
    includeLatest: true,
  });
  const result = await editLastQuestion(
    userId,
    conversation.id,
    input.text,
    now
  );
  if (result === "not_found") notFound();
  if (result === "busy") throw await refusal(409, "assistant.busy");
  if (result === "nothing_to_edit") {
    throw await refusal(409, "assistant.nothing_to_edit");
  }
  const { storageKeys, ...turn } = result;
  try {
    await lapseSupersededApprovals(conversation.id, userId, awaited);
    await enqueueOrFail(turn.assistantMessageId);
  } finally {
    removeInBackground(storageKeys);
  }
  return turn;
}

/**
 * The context of the chat's last question, which a retry or an edit answers
 * again, must still be usable: refused when its project or environment is
 * gone, 404 when the caller lost access (the worker checks again).
 */
async function requireUsableLastContext(conversationId: string): Promise<void> {
  const context = await lastQuestionContext(conversationId);
  if (context?.kind === "gone") {
    throw await refusal(
      409,
      context.of === "environment"
        ? "assistant.environment_gone"
        : "assistant.context_gone"
    );
  }
  if (context && context.kind !== "auto") {
    await resolveQuestionContext(
      context.kind === "project"
        ? { kind: "project", projectId: context.projectId }
        : { kind: "environment", environmentId: context.environmentId }
    );
  }
}

/**
 * Stops the caller's pending (queued or streaming) answer in a chat: it ends
 * as failed with `assistant.stopped`, keeping the text streamed so far. `id`
 * is the stopped answer, null when none was pending.
 */
export async function stopAnswer(
  conversationId: string
): Promise<{ id: string | null }> {
  const { conversation } = await ownConversation(conversationId);
  return { id: await stopPendingAnswer(conversation.id) };
}

export const MAX_RATING_COMMENT_CHARS = 1000;

export const rateAnswerInputSchema = z.object({
  // Any string: rateAnswer answers a malformed id as an unknown one.
  messageId: z.string(),
  // Null clears the rating.
  rating: z.enum(["up", "down"]).nullable(),
  comment: z.string().trim().max(MAX_RATING_COMMENT_CHARS).optional(),
});

/**
 * Sets or clears the caller's rating of an answer in their own chat; an
 * unknown, malformed or someone else's message is a 404, and so is one
 * replaced while the request ran. Only a finished answer can be rated (done or
 * failed): a question, a pending or stopped answer and a temporary chat are
 * refused (assistant.not_ratable).
 */
export async function rateAnswer({
  messageId,
  rating,
  comment,
}: z.infer<typeof rateAnswerInputSchema>): Promise<void> {
  const found: { message?: RatedMessage } = {};
  const { userId } = await requireOwnConversation(async () => {
    if (!uuidSchema.safeParse(messageId).success) return null;
    found.message = (await findRatedMessage(messageId)) ?? undefined;
    return found.message?.conversation ?? null;
  });
  const { message } = found;
  if (!message) notFound();
  if (
    message.temporary ||
    message.role !== "assistant" ||
    (message.status !== "done" && message.status !== "failed") ||
    message.errorCode === "assistant.stopped"
  ) {
    throw await refusal(409, "assistant.not_ratable");
  }
  const written =
    rating === null
      ? await clearRating(messageId, userId)
      : await setRating({
          messageId,
          userId,
          rating,
          comment: comment || null,
        });
  if (!written) notFound();
}

export type Allowance = {
  /** Switched on by an admin and holding an API key. */
  enabled: boolean;
  /** Share of today's limit spent, 0..1. A cap of 0 reads as fully used. */
  usedFraction: number;
  capReached: boolean;
  /** The next quota-day start (APP_TIMEZONE midnight), ISO. */
  resetsAt: string;
  /** The configured model can view uploaded images. */
  readsImages: boolean;
};

/**
 * The caller's daily allowance as a share of the limit, never in dollars
 * (admins see those on Admin > Assistant); any signed-in user may ask (no
 * project).
 */
export async function getAllowance(): Promise<Allowance> {
  const session = await requireSession();
  const now = new Date();
  const [limits, spent] = await Promise.all([
    loadAssistantLimits(),
    spentTodayUsd(session.user.id, now),
  ]);
  const cap = limits.dailyCapUsd;
  const usedFraction = cap > 0 ? Math.min(1, Math.max(0, spent / cap)) : 1;
  return {
    enabled: limits.enabled && limits.hasApiKey,
    usedFraction: Math.round(usedFraction * 1e4) / 1e4,
    // Same test as requireAllowance, which refuses the send.
    capReached: spent >= cap,
    resetsAt: quotaDayResetsAt(now).toISOString(),
    readsImages: limits.readsImages,
  };
}

export type IssueAttachmentList = {
  key: string;
  attachments: IssueAttachment[];
};

/**
 * The attachments of a Jira issue the caller can see, for the tick list under
 * the question box. Behind the global gate; the issue is looked up among the
 * caller's visible projects, the same rule and listing as the get_issue tool
 * (a question may be about any of them, or automatic).
 */
export async function listIssueAttachmentsForPicker(
  issueKey: string
): Promise<IssueAttachmentList> {
  const session = await requireAssistantGate();
  const key = normalizeJiraKey(issueKey);
  if (!key) notFound();
  const viewer = await loadAssistantViewer(session.user.id);
  const visible = await visibleIssueByKey(viewer, key);
  if (!visible) notFound();
  return { key, attachments: await listIssueAttachments(visible) };
}

// --- drafts -----------------------------------------------------------------

export const saveDraftInputSchema = z.object({
  draftId: uuidSchema,
  // Checked against the draft's own kind in saveDraft.
  content: z.record(z.string(), z.unknown()),
  // The project the draft's issue goes to; omitted keeps the current one.
  projectId: uuidSchema.optional(),
});

export const draftIdInputSchema = z.object({ draftId: uuidSchema });

/** The caller's own draft, by its conversation; otherwise 404. */
async function ownDraft(
  draftId: string
): Promise<{ draft: DraftOwner; userId: string }> {
  const found: { draft?: DraftOwner } = {};
  const { userId } = await requireOwnConversation(async () => {
    if (!uuidSchema.safeParse(draftId).success) return null;
    found.draft = (await findDraftOwner(draftId)) ?? undefined;
    return found.draft?.conversation ?? null;
  });
  if (!found.draft) notFound();
  return { draft: found.draft, userId };
}

export type DraftProjectOption = DraftProject & {
  /** The caller has issue:write on it (creating the issue needs it). */
  canCreateIssue: boolean;
};

/**
 * The projects a draft can be filed in: the caller's visible projects, by
 * name, each with its own Jira write-back switch and the caller's issue
 * right, behind the global gate.
 */
export async function listDraftProjects(): Promise<DraftProjectOption[]> {
  await requireAssistantGate();
  const { roles } = await getProjectAccess();
  const projects = await loadDraftProjects(Object.keys(roles));
  return projects.map((project) => ({
    ...project,
    canCreateIssue: canProject(roles[project.id] ?? null, {
      issue: ["write"],
    }),
  }));
}

/** Saves the user's edit of a draft, validated against its kind's shape. */
export async function saveDraft(
  input: z.infer<typeof saveDraftInputSchema>
): Promise<{ id: string }> {
  const { draft } = await ownDraft(input.draftId);
  const parsed = draftContentSchema(draft.kind).safeParse(input.content);
  if (!parsed.success) throw await refusal(400, "assistant.invalid_draft");
  // Only an issue draft has a project; one sent with a BRD draft is ignored.
  const projectId = draft.kind === "jira" ? input.projectId : undefined;
  if (projectId) {
    // A chosen project must be one the caller sees (else 404, as unknown).
    await usableOr404(() =>
      requireProjectPermission({ projectId }, { assistant: ["use"] })
    );
  }
  if (draft.issueId)
    throw await refusal(409, "assistant.draft_already_created");
  if (projectId && projectId !== draft.projectId) {
    // A Jira issue an earlier create left unlinked belongs to the project
    // it was created in: the draft stays there until the retry links it.
    const unlinked = await findUnlinkedRemoteOf(input.draftId);
    if (unlinked && projectId !== (unlinked.projectId ?? draft.projectId)) {
      throw await refusal(409, "assistant.draft_project_locked");
    }
  }
  if (!(await updateDraftContent(input.draftId, parsed.data, { projectId }))) {
    throw await refusal(409, "assistant.draft_already_created");
  }
  return { id: input.draftId };
}

/**
 * Creates the Jira issue of the caller's Jira draft in the draft's project
 * (chosen on the draft), with that project's Jira link. Besides owning the
 * conversation, the caller needs issue:write on it: the issue lands in the
 * Menara's issue list too. A draft without a project is refused until one is
 * chosen.
 */
export async function createJiraIssue(
  input: z.infer<typeof draftIdInputSchema>
): Promise<{ issueId: string; jiraKey: string }> {
  const { draft, userId } = await ownDraft(input.draftId);
  if (draft.kind !== "jira")
    throw await refusal(400, "assistant.invalid_draft");
  if (!draft.projectId) {
    throw await refusal(400, "assistant.draft_project_required");
  }
  await requireProjectPermission(
    { projectId: draft.projectId },
    { issue: ["write"] }
  );
  if (draft.issueId)
    throw await refusal(409, "assistant.draft_already_created");
  try {
    // The project just authorized: a draft moved since is refused.
    return await createJiraIssueFromDraft(
      input.draftId,
      userId,
      draft.projectId
    );
  } catch (error) {
    if (error instanceof JiraCreateError) {
      throw await refusal(
        error.code === "assistant.invalid_draft" ||
          error.code === "assistant.draft_project_required"
          ? 400
          : 409,
        error.code
      );
    }
    console.error("[assistant] Jira issue creation failed:", error);
    throw await refusal(502, "assistant.jira_create_failed");
  }
}

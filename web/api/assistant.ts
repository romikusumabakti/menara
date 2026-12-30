import { queryOptions } from "@tanstack/react-query";
import { parseResponse } from "hono/client";
import type { UploadSummary } from "@/lib/assistant/file-store";
import {
  ApiError,
  api,
  apiErrorOf,
  NO_REFETCH,
  type PostJson,
} from "@/web/api/client";

// The assistant's chats. Every call returns plain data, so a refusal
// rejects with an ApiError (rule 2 of web/api/client.ts's error contract):
// a refused send carries `code` (`assistant.busy`, …) and, for the daily cap,
// `params` `{ resetsAt }`, worded with the `assistantErrors` messages.
//
// Asking (create, send, retry, edit, stop) is NO_REFETCH: it changes nothing
// of the page beside the chat, whose slowest query it would else wait for. The
// caller refreshes the chat's own reads (refreshChat).

const routes = api.api.assistant;
type Body<K extends keyof typeof routes> = PostJson<typeof routes, K>;

export async function getAllowance() {
  return parseResponse(routes.allowance.$get());
}

export const getAllowanceQuery = () =>
  queryOptions({
    queryKey: ["assistant", "getAllowance"],
    queryFn: getAllowance,
  });

export async function getSuggestions() {
  return parseResponse(routes.suggestions.$get());
}

/** Starter questions for the composer: `{ items }`, at most 4. */
export const assistantSuggestionsQuery = () =>
  queryOptions({
    queryKey: ["assistant", "suggestions"],
    queryFn: getSuggestions,
    // Not refetched on every composer mount.
    staleTime: 60_000,
  });

/**
 * The caller's conversations, all projects: `pinned` (most recently pinned
 * first) and `recent` (newest first), each with the label of its latest
 * question's context (`lastContextLabel`); never a temporary chat. `query`
 * (at most 200 characters) searches the caller's chats by title or message
 * text, case-insensitively.
 */
export async function listConversations(query?: string) {
  return parseResponse(
    routes["list-conversations"].$get({
      query: query ? { query } : {},
    })
  );
}

/** Without a query: the list. With one: its search results, cached apart. */
export const listConversationsQuery = (query?: string) =>
  queryOptions({
    queryKey: query
      ? ["assistant", "listConversations", { query }]
      : ["assistant", "listConversations"],
    queryFn: () => listConversations(query),
  });

export async function getConversation(conversationId: string) {
  return parseResponse(
    routes["get-conversation"].$get({ query: { conversationId } })
  );
}

export const getConversationQuery = (
  ...args: Parameters<typeof getConversation>
) =>
  queryOptions({
    queryKey: ["assistant", "getConversation", args],
    queryFn: () => getConversation(...args),
  });

/** The attachments of an issue in any of the caller's visible projects. */
export async function listIssueAttachments(issueKey: string) {
  return parseResponse(
    routes["list-issue-attachments"].$get({ query: { issueKey } })
  );
}

export const listIssueAttachmentsQuery = (
  ...args: Parameters<typeof listIssueAttachments>
) =>
  queryOptions({
    queryKey: ["assistant", "listIssueAttachments", args],
    queryFn: () => listIssueAttachments(...args),
  });

/**
 * A new conversation (no project); each question then picks its context.
 * `temporary`: never listed, searched, pinned or auto-titled, deleted 24 h
 * after its last activity.
 */
export async function createConversation(
  input: Body<"create-conversation"> = {}
) {
  return parseResponse(
    routes["create-conversation"].$post({ json: input }, NO_REFETCH)
  );
}

/** Pins or unpins the caller's chat; a temporary one is refused. */
export async function pinConversation(input: Body<"pin-conversation">) {
  return parseResponse(routes["pin-conversation"].$post({ json: input }));
}

/**
 * Replaces the last question's text and its answer with a new one
 * (`assistantMessageId`); refused with `assistant.busy` while the answer
 * runs.
 */
export async function editLastQuestion(input: Body<"edit-last-question">) {
  return parseResponse(
    routes["edit-last-question"].$post({ json: input }, NO_REFETCH)
  );
}

/** Renames the caller's chat (1..80 characters, one line). */
export async function renameConversation(input: Body<"rename-conversation">) {
  return parseResponse(routes["rename-conversation"].$post({ json: input }));
}

/**
 * Deletes the caller's chat with its messages, drafts and files. Without the
 * refetch of every active query: the open chat's read would only come back
 * 404. The caller drops that read and refreshes the chat lists itself.
 */
export async function deleteConversation(conversationId: string) {
  return parseResponse(
    routes["delete-conversation"].$post(
      { json: { conversationId } },
      NO_REFETCH
    )
  );
}

/** Stops the chat's running answer; `id` is null when none was pending. */
export async function stopAnswer(conversationId: string) {
  return parseResponse(
    routes["stop-answer"].$post({ json: { conversationId } }, NO_REFETCH)
  );
}

/** Replaces the last answer with a new one; `assistantMessageId` is it. */
export async function retryAnswer(conversationId: string) {
  return parseResponse(
    routes["retry-answer"].$post({ json: { conversationId } }, NO_REFETCH)
  );
}

/**
 * Rates an answer `up` or `down` with an optional comment (at most 1,000
 * characters); `rating: null` clears it. Refused with `assistant.not_ratable`
 * for a pending or stopped answer and in a temporary chat.
 */
export async function rateAnswer(input: Body<"rate-answer">) {
  return parseResponse(routes["rate-answer"].$post({ json: input }));
}

/**
 * Sends a question. `context` is what it asks about: `{ kind: "auto" }`, a
 * pinned project `{ kind: "project", projectId }` (its branches) or a pinned
 * environment `{ kind: "environment", environmentId }` (its running commits).
 * `subject` names what is on screen by its identifiers
 * (lib/assistant/subject.ts); one the caller cannot open is a 404.
 */
export async function sendMessage(input: Body<"send-message">) {
  return parseResponse(
    routes["send-message"].$post({ json: input }, NO_REFETCH)
  );
}

export type UploadedFile = UploadSummary;

/**
 * Uploads one file for the next question (POST /api/assistant/upload). Sent
 * with XMLHttpRequest, the one browser API that reports upload progress:
 * `onProgress` gets 0..1. Rejects with an ApiError (a refusal's `code`:
 * `assistant.file_too_large`, `assistant.file_type_unsupported`,
 * `assistant.too_many_files`), or an AbortError once `signal` aborts.
 */
export function uploadFile(
  file: File,
  options: {
    onProgress?: (fraction: number) => void;
    signal?: AbortSignal;
  } = {}
): Promise<UploadedFile> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    const aborted = () =>
      reject(new DOMException("The upload was aborted.", "AbortError"));
    if (options.signal?.aborted) return aborted();
    options.signal?.addEventListener("abort", () => xhr.abort(), {
      once: true,
    });
    xhr.upload.addEventListener("progress", (event) => {
      if (event.lengthComputable && event.total > 0) {
        options.onProgress?.(event.loaded / event.total);
      }
    });
    xhr.addEventListener("abort", aborted);
    xhr.addEventListener("error", () =>
      reject(new ApiError(0, "Network error"))
    );
    xhr.addEventListener("load", () => {
      const response = new Response(xhr.responseText, {
        status: xhr.status,
        headers: { "Content-Type": "application/json" },
      });
      if (xhr.status >= 200 && xhr.status < 300) {
        response.json().then(resolve, reject);
      } else {
        apiErrorOf(response).then(reject, reject);
      }
    });
    const body = new FormData();
    body.set("file", file);
    xhr.open("POST", "/api/assistant/upload");
    xhr.send(body);
  });
}

/** Removes an upload no question carries yet (a chip's remove). */
export async function deleteUpload(id: string) {
  return parseResponse(
    routes.upload[":id"].$delete({ param: { id } }, NO_REFETCH)
  );
}

/**
 * The projects a draft can be filed in (the caller's visible ones, by name),
 * each with its own Jira write-back switch and the caller's issue:write.
 */
export async function listDraftProjects() {
  return parseResponse(routes["draft-projects"].$get());
}

export const listDraftProjectsQuery = () =>
  queryOptions({
    queryKey: ["assistant", "listDraftProjects"],
    queryFn: listDraftProjects,
  });

/**
 * Saves the user's edit, with the project chosen for the draft
 * (`projectId`, omitted: unchanged); refused once a Jira draft became an
 * issue, 404 for a project the caller does not see.
 */
export async function saveDraft(input: Body<"save-draft">) {
  return parseResponse(routes["save-draft"].$post({ json: input }));
}

/**
 * Creates the Jira issue of a Jira draft in the draft's project (needs one
 * chosen, with a push-enabled link).
 */
export async function createJiraIssue(
  draftId: Body<"create-jira-issue">["draftId"]
) {
  return parseResponse(
    routes["create-jira-issue"].$post({ json: { draftId } })
  );
}

/**
 * The URL of a chat's live answer as an AI SDK UI message stream (a 204
 * when none is running), for the chat transport.
 */
export function answerStreamUrl(conversationId: string): string {
  return `/api/assistant/answer-stream?conversationId=${encodeURIComponent(conversationId)}`;
}

export type Allowance = Awaited<ReturnType<typeof getAllowance>>;
export type Conversation = Awaited<ReturnType<typeof getConversation>>;
export type ConversationMessage = Conversation["messages"][number];
export type ConversationDraft = Conversation["drafts"][number];
export type DraftProjectOption = Awaited<
  ReturnType<typeof listDraftProjects>
>[number];
/** A user message's context; null on assistant messages. */
export type MessageContext = NonNullable<ConversationMessage["context"]>;
/** What was on screen for a user message; null when nothing was. */
export type MessageSubject = NonNullable<ConversationMessage["subject"]>;
export type ConversationList = Awaited<ReturnType<typeof listConversations>>;
export type ConversationSummary = ConversationList["recent"][number];
export type IssueAttachmentList = Awaited<
  ReturnType<typeof listIssueAttachments>
>;

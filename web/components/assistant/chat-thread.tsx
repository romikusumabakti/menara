import { useQuery, useQueryClient } from "@tanstack/react-query";
import type { UIMessage } from "ai";
import * as React from "react";
import { useTranslations } from "use-intl";
import {
  MessageScroller,
  MessageScrollerButton,
  MessageScrollerContent,
  MessageScrollerItem,
  MessageScrollerProvider,
  MessageScrollerViewport,
} from "@/components/ui/message-scroller";
import type { AssistantPart } from "@/lib/assistant/turn-parts";
import {
  type Conversation,
  type ConversationMessage,
  getConversationQuery,
} from "@/web/api/assistant";
import { listEnvironmentsQuery } from "@/web/api/environments";
import type { getMe } from "@/web/api/session";
import { ME_QUERY_KEY, refetchChanged } from "@/web/query-client";
import { mayHaveChangedData } from "./answer-changes";
import { draftResultsOf } from "./draft-results";
import type { NamedEnvironment } from "./message-sources";
import { MessageView, type ShownMessage } from "./message-view";
import { refreshTitleAfterFirstAnswer } from "./title-refresh";
import { useAnswerStream } from "./use-answer-stream";

const isPending = (m: ConversationMessage) =>
  m.role === "assistant" && (m.status === "queued" || m.status === "streaming");

const ASSISTANT_PART_TYPES = new Set(["step-start", "text", "dynamic-tool"]);

/** The parts an answer is made of (a live message carries no others). */
const isAssistantPart = (
  part: UIMessage["parts"][number]
): part is UIMessage["parts"][number] & AssistantPart =>
  ASSISTANT_PART_TYPES.has(part.type);

/**
 * Whether something may have changed the app's data between two reads of a
 * chat: an answer that has ended since, or one replaced while it ran, whose
 * end was never read.
 */
function changedSince(before: Conversation, now: Conversation): boolean {
  const had = new Map(before.messages.map((m) => [m.id, m]));
  const has = new Set(now.messages.map((m) => m.id));
  return (
    before.messages.some((m) => isPending(m) && !has.has(m.id)) ||
    now.messages.some((m) => {
      const old = had.get(m.id);
      const ended = !isPending(m) && (!old || isPending(old));
      return ended && mayHaveChangedData(m.parts);
    })
  );
}

/**
 * The question read project branches: a pinned project still there, or an
 * automatic question (it reads the branches of the projects it opens).
 */
function isProjectBranches(question: ShownMessage | undefined) {
  const context = question?.context;
  return (
    context?.kind === "auto" ||
    (context?.kind === "project" && !context.deleted)
  );
}

/**
 * The environment the question asked about, if it did: its name then, and its
 * slug when it is still among the `environments` the caller sees.
 */
function ownEnvironmentOf(
  question: ShownMessage | undefined,
  environments: { id: string; slug: string }[]
): NamedEnvironment | null {
  const context = question?.context;
  if (context?.kind !== "environment" || !context.label) return null;
  const known = environments.find((e) => e.id === context.environmentId);
  return { name: context.label, slug: known?.slug ?? null };
}

/** The conversation's unfinished answer, if any (at most one at a time). */
export function pendingAnswer(
  conversation: Conversation | undefined
): ConversationMessage | null {
  return conversation?.messages.findLast(isPending) ?? null;
}

type ThreadProps = {
  conversationId: string;
  /** Asks the last answer again (offered on that answer only). */
  onRetry?: () => void;
  retryDisabled?: boolean;
  /** Resends the last question with new text (offered on it only). */
  onEditLast?: (text: string) => Promise<void>;
  editDisabled?: boolean;
  /** Opens the draft the user chose from an answer's chip. */
  onOpenDraft?: (draftId: string) => void;
  /**
   * An answer streamed in this thread ended with a saved draft (the last
   * one): not called for answers read from an earlier visit.
   */
  onDraftReady?: (draftId: string) => void;
};

/**
 * The messages of one conversation in their own scroll area, once it is
 * read. The unfinished answer is followed over its stream
 * (`useAnswerStream`) and shown from the live parts; once it ends the
 * conversation (sources, final status) and the allowance are refetched. A
 * chat's first answer done (its finish, or its row once its stream was cut)
 * also gets an auto title, written after the stream closed: the chat list is
 * read again until it shows (`refreshTitleAfterFirstAnswer`). An answer that
 * may have changed data (`mayHaveChangedData`) has the page beside the chat
 * read its queries again, once its row says it ended: that is read after every
 * end (a finish, a cut stream, a stop), and only then once.
 */
export function ChatThread(props: ThreadProps) {
  const conversation = useQuery(
    getConversationQuery(props.conversationId)
  ).data;
  if (!conversation) return <div className="min-h-0 flex-1" />;
  return <LoadedThread {...props} conversation={conversation} />;
}

function LoadedThread({
  conversationId,
  conversation,
  onRetry,
  retryDisabled,
  onEditLast,
  editDisabled,
  onOpenDraft,
  onDraftReady,
}: ThreadProps & { conversation: Conversation }) {
  const t = useTranslations("assistant");
  const queryClient = useQueryClient();
  // The API refuses a rating given in someone's name (and in a temporary chat).
  const impersonated =
    queryClient.getQueryData<Awaited<ReturnType<typeof getMe>>>(ME_QUERY_KEY)
      ?.session.impersonated ?? false;
  // Only what the app shell already loaded: never a request of its own.
  const environments =
    useQuery({ ...listEnvironmentsQuery(), enabled: false }).data ?? [];
  const pending = pendingAnswer(conversation);
  const conversationRef = React.useRef(conversation);
  React.useEffect(() => {
    conversationRef.current = conversation;
  });

  // A chat's first answer done gets its auto title: told by its stream's
  // finish, or by its row when the stream was cut (once per answer).
  const titled = React.useRef<string | null>(null);
  const titleAfter = (answerId: string | undefined) => {
    const read = conversationRef.current;
    if (!answerId || titled.current === answerId) return;
    titled.current = answerId;
    if (
      !read.temporary &&
      read.messages.filter((m) => m.role === "user").length === 1
    ) {
      refreshTitleAfterFirstAnswer(queryClient, conversationId, read.title);
    }
  };
  const { live } = useAnswerStream(
    conversationId,
    pending?.id ?? null,
    (status) => {
      if (status === "done")
        titleAfter(pendingAnswer(conversationRef.current)?.id);
    }
  );
  const wasPending = React.useRef(pending?.id);
  // biome-ignore lint/correctness/useExhaustiveDependencies: the read conversation is the trigger
  React.useEffect(() => {
    const previous = wasPending.current;
    wasPending.current = pending?.id;
    if (!previous || previous === pending?.id) return;
    const ended = conversation.messages.find((m) => m.id === previous);
    if (ended?.status === "done") {
      titleAfter(previous);
      const ready = draftResultsOf(ended.parts).at(-1);
      if (ready) onDraftReady?.(ready.draftId);
    }
  }, [conversation]);
  const lastRead = React.useRef(conversation);
  React.useEffect(() => {
    const before = lastRead.current;
    lastRead.current = conversation;
    if (before === conversation || !changedSince(before, conversation)) return;
    // Not waited for. The chat's own queries were just read.
    void refetchChanged(queryClient, { except: "assistant" });
  }, [conversation, queryClient]);
  const liveParts = live?.parts.filter(isAssistantPart);

  const messages: ShownMessage[] = conversation.messages.map((m) =>
    liveParts && m.id === pending?.id
      ? {
          ...m,
          parts: liveParts,
          status: m.status === "queued" ? ("streaming" as const) : m.status,
        }
      : m
  );

  const lastQuestionId = messages.findLast((m) => m.role === "user")?.id;

  // A question sent moves to the top and its answer grows below it, so the
  // answer is read from its start; new text never moves the reader. A chat
  // opened later starts at its last question too. The button goes to the end.
  return (
    <MessageScrollerProvider defaultScrollPosition="last-anchor">
      <MessageScroller className="h-auto flex-1">
        <MessageScrollerViewport aria-label={t("thread")}>
          <MessageScrollerContent
            aria-busy={pending !== null}
            className="mx-auto w-full max-w-3xl gap-6"
          >
            {messages.map((message, index) => {
              const question = messages
                .slice(0, index)
                .findLast((m) => m.role === "user");
              // Only the last question is an anchor, and it is a new element
              // for each new answer: when a retry or an edit replaces
              // messages, the scroller moves to the first anchor element it
              // has not moved to yet, which must not be an older question.
              const asksLast = message.id === lastQuestionId;
              return (
                <MessageScrollerItem
                  key={
                    asksLast
                      ? `${message.id}:${messages[index + 1]?.id}`
                      : message.id
                  }
                  messageId={message.id}
                  scrollAnchor={asksLast}
                  // Real heights from the first layout: with the stock
                  // `content-visibility: auto` a long answer first measures
                  // 10rem, so a chat opened at its last question lands
                  // somewhere in the answer.
                  className="[content-visibility:visible]"
                >
                  <MessageView
                    conversationId={conversationId}
                    message={message}
                    isLast={index === messages.length - 1}
                    onRetry={
                      index === messages.length - 1 ? onRetry : undefined
                    }
                    retryDisabled={retryDisabled}
                    onEdit={asksLast ? onEditLast : undefined}
                    editDisabled={editDisabled}
                    onOpenDraft={onOpenDraft}
                    rateable={!conversation.temporary && !impersonated}
                    projectBranches={isProjectBranches(question)}
                    ownEnvironment={ownEnvironmentOf(question, environments)}
                  />
                </MessageScrollerItem>
              );
            })}
          </MessageScrollerContent>
        </MessageScrollerViewport>
        <MessageScrollerButton aria-label={t("scrollToEnd")} />
      </MessageScroller>
    </MessageScrollerProvider>
  );
}

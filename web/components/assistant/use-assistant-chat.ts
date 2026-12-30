import {
  useQuery,
  useQueryClient,
  useSuspenseQuery,
} from "@tanstack/react-query";
import * as React from "react";
import { toast } from "sonner";
import type { AttachmentRef } from "@/lib/assistant/attachment-refs";
import type { QuestionContextInput } from "@/lib/assistant/context";
import {
  type Conversation,
  createConversation,
  editLastQuestion,
  getAllowanceQuery,
  getConversationQuery,
  type MessageContext,
  retryAnswer,
  sendMessage,
  stopAnswer,
} from "@/web/api/assistant";
import { ApiError } from "@/web/api/client";
import { capReached } from "./allowance-badge";
import { pendingAnswer } from "./chat-thread";
import {
  composerDrafts,
  type DraftKey,
  draftContext,
  NEW_CHAT,
  useComposerDraft,
  useDraftUser,
} from "./composer-drafts";
import { useContextOptions, visibleContext } from "./context-picker";
import { useAssistantErrorText } from "./error-text";
import {
  contextOfPlace,
  type PagePlace,
  type PageSubject,
} from "./page-subject";

const AUTO: QuestionContextInput = { kind: "auto" };

/**
 * A stored question context as the chip's value: its environment, or, once
 * that environment is gone, its project; Automatic when neither is left.
 */
function pickOf(context: MessageContext | null): QuestionContextInput {
  if (context?.kind === "environment" && context.environmentId) {
    return { kind: "environment", environmentId: context.environmentId };
  }
  if (context?.kind !== "auto" && context?.projectId) {
    return { kind: "project", projectId: context.projectId };
  }
  return AUTO;
}

/**
 * The context of the conversation's last question, undefined without one.
 */
function lastContextOf(
  conversation: Conversation
): QuestionContextInput | undefined {
  const last = conversation.messages.findLast((m) => m.role === "user");
  return last && pickOf(last.context);
}

/** A stable key for a context (or none), to notice a new preselection. */
function keyOf(context: QuestionContextInput | null): string {
  if (!context) return "";
  if (context.kind === "project") return `p:${context.projectId}`;
  if (context.kind === "environment") return `e:${context.environmentId}`;
  return "auto";
}

/** The page a chat is shown beside. */
export type ChatScreen = {
  /** What the next question is labeled with, if anything. */
  subject: PageSubject | null;
  removeSubject: () => void;
  /** Called once a question that carried this label is stored. */
  subjectSent: (subject: PageSubject | null) => void;
  /** Where the page belongs. */
  place: PagePlace | null;
};

/**
 * One open chat (or New chat) and everything asked of it, without the page
 * around it: `ChatPane` shows it, its host decides where the chat's id is
 * kept. Each question asks about the context in the composer's chip:
 * Automatic, a project, or an environment. The question box keeps an unsent
 * draft per chat (text, files, attachments and chip; New chat has its own),
 * so switching chats shows that chat's. A chat without a chip yet starts at
 * the context of its last question (New chat: Automatic); `initialContext`
 * sets the chip of the chat open when it arrives. A project or environment
 * the caller no longer sees reads as Automatic. A new conversation is created
 * by its first question.
 *
 * Beside a page (`screen`) the question is labeled with what is on screen,
 * and the chip follows that label, else the page, else the chat's last
 * question; only a chip picked by hand comes first. Elsewhere the label is
 * the draft's, if it was carried there.
 *
 * All state is the instance's own except the drafts, which every instance
 * and Home share on purpose. Reads the allowance with suspense.
 */
export function useAssistantChat({
  conversationId,
  onConversationChange,
  initialContext = null,
  focusOnChange = true,
  watchCreated,
  temporaryChoice,
  screen,
}: {
  /** The open conversation, e.g. `?c=`; a change from outside opens it. */
  conversationId: string | null;
  /** Called with the conversation the user opens, or null for a new one. */
  onConversationChange: (id: string | null) => void;
  /** Sets the open chat's chip, e.g. from `?project=` or `?env=`. */
  initialContext?: QuestionContextInput | null;
  /**
   * A `conversationId` from outside takes the focus to the box, as a pick
   * does. False where the host moves the focus itself.
   */
  focusOnChange?: boolean;
  /**
   * Called as a first question is sent, for a host whose open chat outlives
   * this hook: the returned function opens the chat it made, or says no when
   * the user has moved on since. Default: `onConversationChange`.
   */
  watchCreated?: () => (id: string) => boolean;
  /** Holds New chat's Temporary choice, where it must outlive this hook. */
  temporaryChoice?: readonly [boolean, (on: boolean) => void];
  /** The page beside the chat, for a host that shows it next to one. */
  screen?: ChatScreen;
}) {
  const allowance = useSuspenseQuery(getAllowanceQuery()).data;
  const [selectedId, setSelectedIdState] = React.useState(conversationId);
  // A new `conversationId` from the URL opens that conversation.
  const [seenProp, setSeenProp] = React.useState(conversationId);
  // A preselection (at mount, or a link followed while here) waiting to be
  // written into the chip of the chat open when it came; dropping it from
  // the URL changes nothing.
  const [preselect, setPreselect] = React.useState<{
    key: DraftKey;
    context: QuestionContextInput;
  } | null>(
    initialContext
      ? { key: conversationId ?? NEW_CHAT, context: initialContext }
      : null
  );
  const [seenInitial, setSeenInitial] = React.useState(keyOf(initialContext));
  if (keyOf(initialContext) !== seenInitial) {
    setSeenInitial(keyOf(initialContext));
    if (initialContext) {
      // The chat open after this change: a link can close one and preselect
      // in the same step (?c=A to ?project=).
      const target = conversationId !== seenProp ? conversationId : selectedId;
      setPreselect({ key: target ?? NEW_CHAT, context: initialContext });
    }
  }
  // Counts the chats the user opened, which take the focus to the box. The
  // hook's own steps do not count: New chat becoming the chat its first
  // question made, or taking the place of a chat that is gone.
  const [focusKey, setFocusKey] = React.useState(0);
  if (conversationId !== seenProp) {
    setSeenProp(conversationId);
    if (conversationId !== selectedId) {
      setSelectedIdState(conversationId);
      if (focusOnChange) setFocusKey((n) => n + 1);
    }
  }
  const change = (id: string | null) => {
    setSelectedIdState(id);
    onConversationChange(id);
  };
  // Every choice of a chat, also of the one already open: a send that settles
  // later must not undo it.
  const choices = React.useRef(0);
  const select = (id: string | null) => {
    choices.current += 1;
    if (id !== selectedId) setFocusKey((n) => n + 1);
    change(id);
  };
  const conversationQuery = useQuery({
    ...getConversationQuery(selectedId ?? ""),
    enabled: selectedId !== null,
  });
  // A link (`?c=`) to a conversation that is gone (or someone else's) opens
  // nothing: the selection is cleared and the URL with it.
  const foreign =
    selectedId !== null &&
    conversationQuery.error instanceof ApiError &&
    conversationQuery.error.status === 404;
  const conversation = foreign ? undefined : conversationQuery.data;
  const dropForeign = React.useEffectEvent(() => {
    // A preselection meant for that chat belongs to New chat now.
    setPreselect((p) => (p?.key === selectedId ? { ...p, key: NEW_CHAT } : p));
    change(null);
  });
  React.useEffect(() => {
    if (foreign) dropForeign();
  }, [foreign]);

  // The open chat's draft. Its chip, until set, is seeded: a chat's from its
  // last question once read, New chat's Automatic. A pending preselection
  // for this chat is shown until written.
  const userId = useDraftUser();
  const draftKey: DraftKey = selectedId ?? NEW_CHAT;
  const [draft] = useComposerDraft(userId, draftKey);
  const loaded = conversation !== undefined && conversation.id === selectedId;
  const seed =
    selectedId === null
      ? AUTO
      : loaded
        ? (lastContextOf(conversation) ?? AUTO)
        : undefined;
  // Store writes, so after render (and after `useDraftUser` made the user
  // the store's owner): a preselection replaces its chat's chip, a seed
  // fills an unset one.
  // One for a chat not read yet waits for it (it may turn out foreign).
  const waitingForChat =
    preselect !== null && preselect.key === selectedId && (foreign || !loaded);
  React.useEffect(() => {
    if (!userId || !preselect || waitingForChat) return;
    composerDrafts.update(preselect.key, (d) => ({
      ...d,
      context: preselect.context,
      contextPicked: true,
    }));
    setPreselect(null);
  }, [userId, preselect, waitingForChat]);
  React.useEffect(() => {
    if (!userId || seed === undefined || draft.context !== null) return;
    composerDrafts.update(draftKey, (d) =>
      d.context === null ? { ...d, context: seed } : d
    );
  }, [userId, draftKey, draft.context, seed]);
  // Beside a page only what it shows, or what was asked about there, counts:
  // a label the draft carries is for the full page and Home.
  const subject = screen ? screen.subject : draft.subject;
  const removeSubject = () => {
    if (screen) return screen.removeSubject();
    composerDrafts.update(draftKey, (d) => ({ ...d, subject: null }));
  };
  // Beside a page the chip follows it: what a draft kept is only its seed,
  // which the chat's last question outdates.
  const wanted =
    screen && !draft.contextPicked
      ? (contextOfPlace(subject) ??
        contextOfPlace(screen.place) ??
        seed ??
        draft.context)
      : (draftContext(draft) ?? seed);
  // A project or environment the caller does not (or no longer) see is
  // Automatic.
  const contextOptions = useContextOptions();
  const context = visibleContext(
    (preselect?.key === draftKey ? preselect.context : wanted) ?? AUTO,
    contextOptions
  );

  const [draftsOpen, setDraftsOpen] = React.useState(false);
  const draftCount = conversation?.drafts.length ?? 0;
  // The draft chosen from a chip, or the one the assistant just saved.
  const [selectedDraft, setSelectedDraft] = React.useState<{
    conversationId: string;
    draftId: string;
  } | null>(null);
  const openDraft = (draftId: string) => {
    if (!selectedId) return;
    setSelectedDraft({ conversationId: selectedId, draftId });
    setDraftsOpen(true);
  };

  const busy = pendingAnswer(conversation) !== null;
  const queryClient = useQueryClient();
  const { errorText } = useAssistantErrorText();
  // Stop is disabled from the click until its request settles.
  const [stopping, setStopping] = React.useState(false);
  const stop = async () => {
    if (!selectedId || stopping) return;
    setStopping(true);
    try {
      await stopAnswer(selectedId);
      await queryClient.invalidateQueries({
        queryKey: getConversationQuery(selectedId).queryKey,
      });
    } catch (e) {
      toast.error(errorText(e));
    } finally {
      setStopping(false);
    }
  };
  const capped = capReached(allowance);
  // Retry is disabled from the click until its request settles, so a double
  // click cannot hit assistant.busy.
  const [retrying, setRetrying] = React.useState(false);
  const retry = async () => {
    if (!selectedId || retrying) return;
    setRetrying(true);
    try {
      await retryAnswer(selectedId);
      await Promise.all([
        queryClient.invalidateQueries({
          queryKey: getConversationQuery(selectedId).queryKey,
        }),
        queryClient.invalidateQueries({
          queryKey: getAllowanceQuery().queryKey,
        }),
      ]);
    } catch (e) {
      toast.error(errorText(e));
    } finally {
      setRetrying(false);
    }
  };

  // Resends the last question with new text, replacing it and its answer;
  // a running answer is stopped first. Rejects (after saying why) so the
  // edit stays open.
  const editLast = async (text: string) => {
    if (!selectedId) return;
    try {
      if (busy) await stopAnswer(selectedId);
      await editLastQuestion({ conversationId: selectedId, text });
    } catch (e) {
      toast.error(errorText(e));
      throw e;
    }
    // Not waited for: the edit is stored, the thread follows the new answer.
    void queryClient.invalidateQueries({
      queryKey: getConversationQuery(selectedId).queryKey,
    });
    void queryClient.invalidateQueries({
      queryKey: getAllowanceQuery().queryKey,
    });
  };

  // The conversation made for a first question whose send then failed: the
  // retry sends into it rather than leaving another empty one behind.
  const created = React.useRef<string | null>(null);
  // New chat's Temporary toggle: the next chat it creates is temporary
  // (never listed, searched or titled; deleted 24 h after its last
  // activity). It stays as set for further new chats, as in ChatGPT.
  const ownTemporary = React.useState(false);
  const [temporary, setTemporary] = temporaryChoice ?? ownTemporary;

  // The current selection, for a send that resolves after the user moved on.
  const selectedRef = React.useRef(selectedId);
  React.useEffect(() => {
    selectedRef.current = selectedId;
  }, [selectedId]);

  const send = async (
    text: string,
    attachments: AttachmentRef[],
    fileIds: string[]
  ) => {
    const choice = choices.current;
    const openCreated = selectedId === null ? watchCreated?.() : undefined;
    let id = selectedId;
    if (!id) {
      id = created.current ?? (await createConversation({ temporary })).id;
      created.current = id;
    }
    await sendMessage({
      conversationId: id,
      text,
      context,
      ...(subject ? { subject: subject.subject } : {}),
      ...(attachments.length > 0 ? { attachments } : {}),
      ...(fileIds.length > 0 ? { fileIds } : {}),
    });
    screen?.subjectSent(subject);
    if (!selectedId && userId) {
      // A first question: New chat's chip starts over (the composer empties
      // what was sent), and the chat it created keeps the context just sent,
      // as a pick while it still is one.
      const contextPicked =
        draft.contextPicked && composerDrafts.get(NEW_CHAT).contextPicked;
      composerDrafts.update(NEW_CHAT, (d) => ({
        ...d,
        context: null,
        contextPicked: false,
      }));
      composerDrafts.update(id, (d) =>
        d.context === null ? { ...d, context, contextPicked } : d
      );
    } else if (userId) {
      // The chip may have followed a label or the page: the chat's own is
      // the context just sent, unless one was picked meanwhile.
      composerDrafts.update(id, (d) =>
        d.contextPicked ? d : { ...d, context }
      );
    }
    if (id !== selectedRef.current) {
      created.current = null;
      // Only if the user is still on the new-conversation view: one who
      // opened another conversation, or New chat again, while the send ran
      // stays there.
      if (
        selectedId === null &&
        selectedRef.current === null &&
        choices.current === choice
      ) {
        // Opened only once its first question is stored: a read racing the
        // send could come back empty, and nothing would read it again.
        if (!openCreated) change(id);
        else if (openCreated(id)) setSelectedIdState(id);
      }
    }
  };

  // New chat's toggle. A chat made for a failed send keeps its kind: start
  // afresh.
  const toggleTemporary = () => {
    created.current = null;
    setTemporary(!temporary);
  };

  // After a chat was deleted, before its cached read is dropped.
  const forget = (id: string) => {
    if (created.current === id) created.current = null;
    // Its unsent text goes, and its unsent uploads are deleted.
    if (userId) composerDrafts.drop(id);
    // Deleting the open chat returns to a new one (and clears ?c=).
    if (id !== selectedRef.current) return;
    select(null);
    setDraftsOpen(false);
  };

  const chatOpen = selectedId !== null && !foreign;

  return {
    /** The selected chat, null for New chat; set before it is read. */
    conversationId: selectedId,
    /** The selected chat once read; undefined for New chat and a gone one. */
    conversation,
    /** A chat is selected and not known to be gone. */
    chatOpen,
    /** Changes when the user opens another chat: the box takes the focus. */
    focusKey,
    /** Nothing asked yet: a new chat, or one whose first send failed. */
    emptyChat: !chatOpen || (loaded && conversation.messages.length === 0),
    /** Opens a chat, or New chat (its draft as it was left) with null. */
    select,
    forget,
    allowance,
    /** Today's limit is reached. */
    capped,
    userId,
    draftKey,
    /** What the next question is about, as the chip shows it. */
    context,
    /** What the next question names as on screen, if anything. */
    subject,
    removeSubject,
    /** An answer is queued or running. */
    busy,
    send,
    stop,
    stopping,
    retry,
    retrying,
    editLast,
    /** The next new chat is temporary. */
    temporary,
    toggleTemporary,
    /** The view of the chat's saved drafts; the host decides where it shows. */
    drafts: {
      count: draftCount,
      open: draftsOpen,
      setOpen: setDraftsOpen,
      /** The draft to bring into view, if one of this chat was chosen. */
      selectedId:
        selectedDraft !== null && selectedDraft.conversationId === selectedId
          ? selectedDraft.draftId
          : null,
      /** Opens the view at a draft. */
      show: openDraft,
    },
  };
}

export type AssistantChat = ReturnType<typeof useAssistantChat>;

import { and, eq, isNull } from "drizzle-orm";
import { db } from "@/lib/db";
import { chatFiles, chatMessages, projects, users } from "@/lib/db/schema";
import { chatHref } from "@/lib/nav-path";
import { pushEnabled } from "@/lib/notifications/prefs";
import {
  type PushJob,
  sendToSubscriptions,
} from "@/lib/notifications/push-job";
import { loadUserPushTarget } from "@/lib/notifications/push-store";
import { pushLocale } from "@/lib/notifications/render";
import { getVapidKeys } from "@/lib/push/vapid";
import type { JobMap } from "@/lib/queue";
import { getTranslatorFor } from "@/server/i18n";
import {
  findConversation,
  isInAudience,
  type OpenConversation,
} from "./access";
import { conversationName } from "./conversation-name";
import { claimPush, unreadForPush } from "./notices";
import { plainText, shorten, withoutBidi } from "./plain-text";
import { directDetails, listChatPeople } from "./store";

// The `chat/push` job: one push for what a conversation or thread has waiting
// for a person, some seconds after the message that queued it. All that
// decides about it is asked now, in the recipient's name. Nothing here logs or
// keeps a text or a name.

const TITLE_MAX = 120;
const BODY_MAX = 200;

/**
 * Pushes the newest unread message that concerns the person, unless the job's
 * own message no longer calls for it: read, deleted, muted, its kind switched
 * off, the conversation closed to them, or covered by another job's push. So
 * ten messages in a row are one push, and one after it is another.
 *
 * A job claims the push before it sends, and the others it covers end. So when
 * it runs again (its worker died, or `subscriptionIds` failed) it goes on with
 * its own claim, for whatever of it is still unread, until another job's push
 * replaces it. That may repeat a push, which replaces itself on the device,
 * but loses none.
 */
export async function handleChatPush(
  data: JobMap["chat/push"],
  job: PushJob<JobMap["chat/push"]>
): Promise<{ sent: number }> {
  const none = { sent: 0 };
  const { userId, rootId, messageId, subscriptionIds } = data;
  const conversation = await findConversation(data.conversationId);
  if (!(conversation && (await isInAudience(userId, conversation)))) {
    return none;
  }
  const target = await loadUserPushTarget(userId, subscriptionIds);
  if (!target || target.subscriptions.length === 0) return none;

  const place = { conversationId: conversation.id, rootId };
  const waiting = await unreadForPush(userId, place);
  if (!waiting) return none;
  const wanted = waiting.unread.filter(({ type }) =>
    pushEnabled(target.prefs, type)
  );
  const { pushedId, pushedBy } = waiting;
  const isClaimed = pushedBy === messageId;
  if (!(isClaimed || wanted.some(({ id }) => id === messageId))) return none;
  // To some devices only what the others got: a newer message has a job of its
  // own, which reaches them all.
  const pushed = subscriptionIds
    ? wanted.find(({ id }) => isClaimed && pushedId && id <= pushedId)
    : wanted[0];
  if (!pushed) return none;

  // What can fail comes before the claim.
  const text = await pushText(conversation, pushed.id, userId, target.locale);
  // Deleted this moment. Another message may be waiting, so look again.
  if (!text) throw new Error(`Chat message ${pushed.id} was deleted meanwhile`);
  const vapid = await getVapidKeys();
  const isOurs =
    subscriptionIds ||
    (await claimPush(userId, place, { messageId, upTo: pushed.id }));
  if (!isOurs) return none;

  return sendToSubscriptions({
    subscriptions: target.subscriptions,
    vapid,
    urgency: "normal",
    text,
    href: chatHref(conversation.id, {
      threadId: rootId,
      messageId: pushed.id,
    }),
    tag: ["chat", conversation.id, ...(rootId ? [rootId] : [])].join(":"),
    job,
    label: `of chat message ${pushed.id}`,
    retryWith: (ids) => ({ ...data, subscriptionIds: ids }),
  });
}

/**
 * What the push says in the recipient's language; null when the message is
 * gone. A direct message never shows its text or file names.
 */
async function pushText(
  conversation: OpenConversation,
  messageId: string,
  userId: string,
  locale: string | null
): Promise<{ title: string; body: string } | null> {
  const [message] = await db
    .select({ body: chatMessages.body, author: users.name })
    .from(chatMessages)
    .leftJoin(users, eq(users.id, chatMessages.authorId))
    .where(and(eq(chatMessages.id, messageId), isNull(chatMessages.deletedAt)));
  if (!message) return null;
  const { t } = await getTranslatorFor(pushLocale(locale));
  const sender = message.author ?? t("people.deletedUser");
  const title = (place: string | null) =>
    shorten(withoutBidi(place ? `${sender} · ${place}` : sender), TITLE_MAX);
  const place = await placeName(conversation, userId, t);
  if (conversation.kind === "direct") {
    return { title: title(place), body: t("notifications.push_chat_direct") };
  }
  const body = plainText(message.body) || (await filesText(messageId, t));
  return { title: title(place), body: shorten(body, BODY_MAX) };
}

type Translate = Awaited<ReturnType<typeof getTranslatorFor>>["t"];

/** The conversation's name; null for two people, who know where they are. */
async function placeName(
  { kind, projectId, memberIds, peopleKey }: OpenConversation,
  userId: string,
  t: Translate
): Promise<string | null> {
  if (kind === "direct" && peopleKey?.split(",").length === 2) return null;
  const [[project], others] = await Promise.all([
    projectId
      ? db
          .select({ id: projects.id, key: projects.key, name: projects.name })
          .from(projects)
          .where(eq(projects.id, projectId))
      : [],
    kind === "direct"
      ? listChatPeople(memberIds.filter((id) => id !== userId))
      : [],
  ]);
  const { people, deletedCount } = directDetails(
    peopleKey,
    others.map((person) => ({ person, isActive: true }))
  );
  return conversationName(
    { kind, project: project ?? null, people, deletedCount },
    {
      general: t("chat.general"),
      deletedUser: t("people.deletedUser"),
      directUnnamed: t("chat.directUnnamed"),
    }
  );
}

/** A message without words: its file by name, or how many there are. */
async function filesText(messageId: string, t: Translate): Promise<string> {
  const files = await db
    .select({ name: chatFiles.name })
    .from(chatFiles)
    .where(eq(chatFiles.messageId, messageId));
  const [file] = files;
  if (files.length === 1 && file) {
    return withoutBidi(file.name).replace(/\s+/g, " ");
  }
  return files.length === 0
    ? ""
    : t("notifications.push_chat_files", { count: files.length });
}

import {
  type AccessScope,
  AccessScopeError,
  accessScopeForUser,
  ForbiddenError,
} from "@/lib/access-scope";
import {
  REDACTED_LINE,
  redactSecretLines,
} from "@/lib/assistant/secret-filter";
import { compact, iso } from "@/lib/assistant/tools/data-shared";
import { instanceOrigin } from "@/lib/assistant/tools/links";
import { mentionLinkPattern, unescapeMentionLabel } from "@/lib/mentions";
import { chatHref } from "@/lib/nav-path";
import { getTranslatorFor } from "@/server/i18n";
import { refusal } from "@/server/services/chat";
import type { Hiding } from "./search";
import type {
  ChatConversationSummary,
  ChatMessage,
  ChatNotice,
  ChatPerson,
  ChatSearchHit,
  ChatSystem,
} from "./types";

// Team chat as an agent gets it: with the person's own access and no more, no
// direct conversation in any way (lib/chat/access), and as plain data: names
// instead of ids of people, no address of a file, no line with a secret. The
// cards under a message are left out: in General they may be of a project that
// whoever reads the Assistant chat cannot see.

/**
 * What the person may open right now. The scope of an Assistant answer is as
 * old as the answer, so it is read again for every call. Nobody speaks or reads
 * for somebody they only act as.
 */
export async function currentScope(scope: AccessScope): Promise<AccessScope> {
  if (scope.isActingAs) throw await refusal("chatImpersonation");
  try {
    return await accessScopeForUser(scope.userId);
  } catch (error) {
    // Deactivated or deleted since.
    if (error instanceof AccessScopeError) throw new ForbiddenError();
    throw error;
  }
}

/** So much of a message's text is in a list (UTF-16 units). */
export const LISTED_TEXT = 2000;

/** The text without lines that hold a secret. */
export const withoutSecrets = (text: string) => redactSecretLines(text).text;
/** The same for a search, which finds nothing by what is hidden. */
export const SECRETS_HIDDEN: Hiding = {
  hide: withoutSecrets,
  mark: REDACTED_LINE,
};

/**
 * A text as an agent reads it. Secrets go first: what is left of a cut one
 * would not be known for one.
 */
const readable = (body: string) =>
  withoutSecrets(body).replace(
    mentionLinkPattern(),
    (_link, label: string) => `@${unescapeMentionLabel(label)}`
  );

/** The beginning of a long text, and how long all of it is. */
function listed(text: string) {
  if (text.length <= LISTED_TEXT) return { text };
  // Not in the middle of a letter.
  const beginning = text.slice(0, LISTED_TEXT).replace(/[\uD800-\uDBFF]$/, "");
  return { text: `${beginning}…`, cut: true, length: text.length };
}

type Conversation = Pick<ChatConversationSummary, "id" | "project">;

const urlOf = (...address: Parameters<typeof chatHref>) =>
  `${instanceOrigin()}${chatHref(...address)}`;

/** The words of an agent's view: English, whatever the person's language. */
export async function createAgentView() {
  const { t } = await getTranslatorFor("en");

  const channel = ({ id, project }: Conversation) => ({
    id,
    name: project?.name ?? t("chat.general"),
    ...(project && { project: project.key }),
    url: urlOf(id),
  });

  /** Which message it is, where and from when. */
  const place = (
    message: Pick<ChatMessage, "id" | "rootId" | "conversationId"> & {
      createdAt: Date | string;
    }
  ) => ({
    id: message.id,
    ...(message.rootId && { threadRootId: message.rootId }),
    at: iso(message.createdAt),
    url: urlOf(message.conversationId, {
      threadId: message.rootId,
      messageId: message.id,
    }),
  });

  const nameOf = (author: ChatPerson | null) =>
    author?.name ?? t("people.deletedUser");

  /** What a message by Menara says, as the browser words it. */
  function said(system: ChatSystem): string {
    const { result, rollback, environment, component, version } = system;
    const key = rollback
      ? { success: "rollbackDone", failed: "rollbackFailed" }
      : { success: "deployDone", failed: "deployFailed" };
    return t("chat.deployText", {
      result: t(`chat.${key[result]}`),
      what: [environment, component, version].join(" · "),
      starter: system.startedBy
        ? t("chat.startedBy", {
            name: system.startedBy.name ?? t("people.deletedUser"),
          })
        : t("chat.startedAutomatically"),
    });
  }

  const byWhom = ({
    isSystem,
    author,
  }: Pick<ChatMessage, "isSystem" | "author">) =>
    isSystem ? { byMenara: true } : { author: nameOf(author) };

  /** Edited when, and sent through which agent, if so. */
  const origin = ({ editedAt, via }: Pick<ChatMessage, "editedAt" | "via">) =>
    compact({
      editedAt: iso(editedAt),
      via: via && (via.channel === "mcp" ? via.client : "Assistant"),
    });

  /** `whole`: with all of its text. */
  function message(from: ChatMessage, { whole = false } = {}) {
    const text = from.system ? said(from.system) : readable(from.body ?? "");
    return {
      ...place(from),
      ...byWhom(from),
      ...origin(from),
      ...(from.deleted ? { deleted: true } : whole ? { text } : listed(text)),
      ...compact({
        files: from.files.map(({ name, contentType }) => ({
          name,
          type: contentType,
        })),
        replies: from.replies?.count,
      }),
    };
  }

  const hit = (found: ChatSearchHit) => ({
    ...place({
      id: found.messageId,
      rootId: found.rootId,
      conversationId: found.conversation.id,
      createdAt: found.createdAt,
    }),
    channel: channel(found.conversation),
    ...byWhom(found),
    ...origin(found),
    text: found.system ? said(found.system) : found.excerpt,
    ...compact({ file: found.fileName }),
  });

  /** A row of the bell, in the shape of the other notifications. */
  const notice = (row: ChatNotice) => {
    const { id, name, project } = channel(row.conversation);
    return {
      id: row.id,
      type: row.type,
      data: {
        channel: name,
        ...(project && { project }),
        people: row.people.map(nameOf),
        peopleCount: row.peopleCount,
        unread: row.count,
        conversationId: id,
        ...(row.rootId && { threadRootId: row.rootId }),
      },
      href: row.href,
      // There is no read one: it goes away.
      readAt: null,
      createdAt: row.createdAt,
    };
  };

  return { channel, place, message, hit, notice };
}

import { useLocale, useTranslations } from "use-intl";
import type { ChatConversationSummary, ChatMessage } from "@/lib/chat/types";
import { absoluteHref, chatHref, runHref } from "@/lib/nav-path";
import { useMe } from "@/web/api/session";
import { useIssueDialog } from "@/web/routes/$locale/_app/-components/home/home-issue-dialog";
import { useConversationName } from "./conversation-names";
import { escapeText, issueDraft } from "./issue-draft";
import { systemOf, useSystemWords } from "./system-message";

/**
 * Opens the issue form with a message of this conversation: its text, and a
 * link back. Null where the person can create none, in a direct conversation
 * and while impersonating. In General the person picks the project. Once it is
 * closed `focusMessage` is asked for the message.
 */
export function useCreateIssue(
  conversation: ChatConversationSummary,
  focusMessage: (messageId: string) => void
): ((message: ChatMessage) => void) | null {
  const t = useTranslations("chat");
  const locale = useLocale();
  const dialog = useIssueDialog();
  const impersonated = useMe()?.session.impersonated ?? false;
  const nameOf = useConversationName();
  const { textOf } = useSystemWords();
  const { kind, project } = conversation;
  const canCreate =
    kind === "project"
      ? project !== null && dialog.canCreateIn(project.id)
      : kind === "general" && dialog.canCreate;
  if (!canCreate || impersonated) return null;
  return (message) => {
    const { id, conversationId, rootId, body, files } = message;
    const system = systemOf(message);
    const links = [
      {
        label: t("messageInChat"),
        url: absoluteHref(
          locale,
          chatHref(conversationId, { threadId: rootId, messageId: id })
        ),
      },
    ];
    if (system) {
      const { projectKey, envSlug, runId } = system;
      links.unshift({
        label: t("viewRun"),
        url: absoluteHref(locale, runHref(`/${projectKey}/${envSlug}`, runId)),
      });
    }
    dialog.open({
      projectId: project?.id,
      askProject: true,
      // The menu's button may be gone, as after a right-click.
      returnFocus: () => focusMessage(id),
      ...issueDraft({
        text: system ? escapeText(textOf(system)) : (body ?? ""),
        name: files[0]?.name ?? nameOf(conversation),
        links,
      }),
    });
  };
}

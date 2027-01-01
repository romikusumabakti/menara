import { useQuery } from "@tanstack/react-query";
import { type LucideIcon, MessagesSquare } from "lucide-react";
import { useLocale, useTranslations } from "use-intl";
import { Button } from "@/components/ui/button";
import { useRouter } from "@/i18n/navigation";
import { absoluteHref, chatHref } from "@/lib/nav-path";
import { chatConversationsQuery } from "@/web/api/chat";
import { useMe } from "@/web/api/session";
import { appendToDraft } from "./chat-drafts";

/** "Discuss in chat" as a menu's action (RowAction). */
export type DiscussAction = {
  label: string;
  icon: LucideIcon;
  onSelect: () => void;
};

/**
 * Makes the action that discusses a page of the project: it opens the
 * project's channel with the page's link added to what is in the box, and
 * sends nothing. Null for who cannot open the channel, or not write in it
 * because they impersonate somebody.
 */
export function useDiscussInChat(
  projectId: string | null
): ((href: string) => DiscussAction) | null {
  const t = useTranslations("chat");
  const locale = useLocale();
  const router = useRouter();
  const me = useMe();
  // The sidebar keeps the list current.
  const channel = useQuery({
    ...chatConversationsQuery(),
    refetchOnMount: false,
  }).data?.find(({ project }) => project?.id === projectId);
  if (!channel || !me || me.session.impersonated) return null;
  return (href) => ({
    label: t("discussInChat"),
    icon: MessagesSquare,
    onSelect: () => {
      appendToDraft(me.user.id, channel.id, absoluteHref(locale, href));
      router.push(chatHref(channel.id));
    },
  });
}

/** The button in a page's header; nothing where the action is not offered. */
export function DiscussInChatButton({
  projectId,
  href,
  size,
}: {
  projectId: string | null;
  /** The page's own address in the app, without what is open on it. */
  href: string;
  size?: React.ComponentProps<typeof Button>["size"];
}) {
  const action = useDiscussInChat(projectId);
  if (!action) return null;
  const { label, icon: Icon, onSelect } = action(href);
  return (
    <Button type="button" variant="outline" size={size} onClick={onSelect}>
      <Icon data-icon="inline-start" />
      {label}
    </Button>
  );
}

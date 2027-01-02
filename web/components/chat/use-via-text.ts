import { useTranslations } from "use-intl";
import type { ChatVia } from "@/lib/chat/types";

/**
 * Words for the agent a message was sent through, or null. They hold a name an
 * app gave itself: show them as text, in an element of their own direction.
 */
export function useViaText() {
  const t = useTranslations("chat");
  // An older server says nothing, a newer one maybe what this tab cannot word.
  return (via: ChatVia | null | undefined): string | null => {
    switch (via?.channel) {
      case "assistant":
        return t("viaAssistant");
      case "mcp":
        return t("viaClient", { client: via.client });
      default:
        return null;
    }
  };
}

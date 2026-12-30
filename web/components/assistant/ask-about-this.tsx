import { Bot, type LucideIcon } from "lucide-react";
import { useTranslations } from "use-intl";
import { Button } from "@/components/ui/button";
import { DropdownMenuItem } from "@/components/ui/dropdown-menu";
import { useAssistantPanel } from "./assistant-panel-provider";
import type { PageSubject } from "./page-subject";

/** "Ask about this" as a menu's action (RowAction). */
export type AskAction = {
  label: string;
  icon: LucideIcon;
  onSelect: () => void;
};

/**
 * Makes the action that asks about an object: it opens the assistant with
 * the object as the question's label and the box focused, and sends nothing.
 * Null while the assistant is not available.
 */
export function useAskAboutThis():
  | ((subject: PageSubject) => AskAction)
  | null {
  const t = useTranslations("assistant");
  const { available, ask } = useAssistantPanel();
  if (!available) return null;
  return (subject) => ({
    label: t("askAboutThis"),
    icon: Bot,
    onSelect: () => ask(subject),
  });
}

/**
 * The button in a page's header or toolbar; nothing while the assistant is
 * not available or there is no object to ask about.
 */
export function AskAboutThisButton({
  subject,
  size,
  onAsk,
}: {
  subject: PageSubject | null;
  size?: React.ComponentProps<typeof Button>["size"];
  /**
   * Takes the subject instead of asking at once: inside a modal sheet, which
   * has to close first.
   */
  onAsk?: (subject: PageSubject) => void;
}) {
  const action = useAskAboutThis();
  if (!action || !subject) return null;
  const { label, icon: Icon, onSelect } = action(subject);
  return (
    <Button
      type="button"
      variant="outline"
      size={size}
      onClick={onAsk ? () => onAsk(subject) : onSelect}
    >
      <Icon data-icon="inline-start" />
      {label}
    </Button>
  );
}

/** The item in an object's ⋯ menu; nothing while there is no assistant. */
export function AskAboutThisItem({ subject }: { subject: PageSubject }) {
  const action = useAskAboutThis();
  if (!action) return null;
  const { label, icon: Icon, onSelect } = action(subject);
  return (
    <DropdownMenuItem onClick={onSelect}>
      <Icon className="size-4" />
      {label}
    </DropdownMenuItem>
  );
}

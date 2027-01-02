import { ArrowLeft } from "lucide-react";
import type { ReactNode } from "react";
import { useTranslations } from "use-intl";
import { Button } from "@/components/ui/button";
import { Link } from "@/i18n/navigation";
import { useChatHref } from "./chat-search-context";

/** The bar over the middle column, with the way back on a narrow page. */
export function PaneHeader({ children }: { children: ReactNode }) {
  const t = useTranslations("chat");
  const chatHref = useChatHref();
  return (
    <header className="flex h-12 shrink-0 items-center gap-2 border-b px-4 sm:px-6">
      <Button
        variant="ghost"
        size="icon-sm"
        nativeButton={false}
        aria-label={t("back")}
        className="-ms-2 @3xl/page:hidden"
        render={<Link href={chatHref(null)} />}
      >
        <ArrowLeft className="rtl:rotate-180" />
      </Button>
      {children}
    </header>
  );
}

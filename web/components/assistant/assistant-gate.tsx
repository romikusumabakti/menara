import { useSuspenseQuery } from "@tanstack/react-query";
import { Bot } from "lucide-react";
import type { ReactNode } from "react";
import { useTranslations } from "use-intl";
import {
  Empty,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "@/components/ui/empty";
import { getAllowanceQuery } from "@/web/api/assistant";
import { useContextOptions } from "./context-picker";

/**
 * A page of the Assistant, or why there is none: it is switched off, or the
 * caller sees no project (it takes questions only from users who do).
 */
export function AssistantGate({ children }: { children: ReactNode }) {
  const t = useTranslations("assistant");
  const tErrors = useTranslations("assistantErrors");
  const { enabled } = useSuspenseQuery(getAllowanceQuery()).data;
  const { loaded, projects } = useContextOptions();
  if (enabled && !(loaded && projects.length === 0)) return children;
  return (
    <div className="flex flex-col gap-6">
      <h1 className="sr-only">{t("title")}</h1>
      <Empty className="border border-dashed">
        <EmptyHeader>
          <EmptyMedia variant="icon">
            <Bot />
          </EmptyMedia>
          <EmptyTitle>
            {enabled ? t("noProjectsTitle") : t("notEnabledTitle")}
          </EmptyTitle>
          <EmptyDescription>
            {enabled ? t("noProjectsDescription") : tErrors("notConfigured")}
          </EmptyDescription>
        </EmptyHeader>
      </Empty>
    </div>
  );
}

import { useQuery } from "@tanstack/react-query";
import { X } from "lucide-react";
import * as React from "react";
import { useTranslations } from "use-intl";
import { RelativeTime } from "@/components/relative-time";
import { Button } from "@/components/ui/button";
import { Sheet, SheetContent } from "@/components/ui/sheet";
import {
  getConversationQuery,
  listDraftProjectsQuery,
} from "@/web/api/assistant";
import { BrdDraftForm } from "./brd-draft-form";
import { JiraDraftForm } from "./jira-draft-form";
import type { AssistantChat } from "./use-assistant-chat";

/**
 * The drafts the assistant saved in the conversation when asked: a BRD
 * section set or an issue, newest first, each editable before anything
 * leaves Menara. An issue draft picks its project among the caller's visible
 * ones. `selectedId` is the draft to bring into view and mark.
 */
export function DraftPanel({
  conversationId,
  selectedId = null,
  onClose,
}: {
  conversationId: string;
  selectedId?: string | null;
  onClose?: () => void;
}) {
  const t = useTranslations("assistant");
  const conversation = useQuery(getConversationQuery(conversationId)).data;
  const selectedRef = React.useRef<HTMLElement | null>(null);
  const found = conversation?.drafts.some((d) => d.id === selectedId) ?? false;
  // biome-ignore lint/correctness/useExhaustiveDependencies: a new selection is the trigger
  React.useEffect(() => {
    selectedRef.current?.scrollIntoView?.({ block: "nearest" });
  }, [selectedId, found]);

  const drafts = [...(conversation?.drafts ?? [])].reverse();
  const projects = useQuery({
    ...listDraftProjectsQuery(),
    enabled: drafts.some((d) => d.kind === "jira"),
  }).data;
  const title = t("draftsTitle");

  return (
    <section aria-label={title} className="flex flex-col gap-3">
      <div className="flex items-start justify-between gap-2">
        <div className="flex flex-col gap-1">
          <h2 className="text-base font-medium">{title}</h2>
          <p className="text-sm text-muted-foreground">{t("draftsHint")}</p>
        </div>
        {onClose && (
          <Button
            variant="ghost"
            size="icon-sm"
            onClick={onClose}
            aria-label={t("closeDrafts")}
          >
            <X />
          </Button>
        )}
      </div>
      {drafts.map((draft) => (
        <article
          key={draft.id}
          ref={draft.id === selectedId ? selectedRef : undefined}
          data-selected={draft.id === selectedId || undefined}
          className="flex flex-col gap-3 rounded-lg border p-3 data-selected:ring-2 data-selected:ring-ring"
        >
          <header className="flex items-baseline justify-between gap-2">
            <h3 className="text-sm font-medium">
              {draft.kind === "brd" ? t("draftBrd") : t("draftJira")}
            </h3>
            <RelativeTime
              date={draft.updatedAt}
              className="text-xs text-muted-foreground"
            />
          </header>
          {draft.kind === "jira" ? (
            <JiraDraftForm draft={draft} projects={projects} />
          ) : (
            <BrdDraftForm draft={draft} />
          )}
        </article>
      ))}
    </section>
  );
}

/** The open chat's drafts in a sheet, where no column is left for them. */
export function DraftsSheet({
  chat: { chatOpen, conversationId, drafts },
  side = "right",
}: {
  chat: AssistantChat;
  side?: "left" | "right";
}) {
  const t = useTranslations("assistant");
  if (!chatOpen || !conversationId) return null;
  return (
    <Sheet open={drafts.open} onOpenChange={drafts.setOpen}>
      <SheetContent
        side={side}
        showCloseButton={false}
        aria-label={t("draftsTitle")}
        className="overflow-y-auto p-4"
      >
        <DraftPanel
          conversationId={conversationId}
          selectedId={drafts.selectedId}
          onClose={() => drafts.setOpen(false)}
        />
      </SheetContent>
    </Sheet>
  );
}

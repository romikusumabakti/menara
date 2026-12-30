import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useTranslations } from "use-intl";
import { RelativeTime } from "@/components/relative-time";
import { Card, CardContent } from "@/components/ui/card";
import { Link, useRouter } from "@/i18n/navigation";
import type { AttachmentRef } from "@/lib/assistant/attachment-refs";
import type { QuestionContextInput } from "@/lib/assistant/context";
import { getAllowanceQuery, listConversationsQuery } from "@/web/api/assistant";
import { listProjectsQuery } from "@/web/api/project-catalog";
import { ASSISTANT_COMPOSER_ID } from "@/web/components/assistant/assistant-panel-provider";
import { Composer } from "@/web/components/assistant/composer";
import {
  composerDrafts,
  draftContext,
  NEW_CHAT,
  useComposerDraft,
  useDraftUser,
} from "@/web/components/assistant/composer-drafts";
import {
  useContextOptions,
  visibleContext,
} from "@/web/components/assistant/context-picker";
import { sendQuestion } from "@/web/components/assistant/send-question";
import { SuggestionChips } from "@/web/components/assistant/suggestion-chips";

const AUTO: QuestionContextInput = { kind: "auto" };
const MAX_RECENTS = 3;

/**
 * Starts a chat from Home with the Assistant's own composer: Home's box IS
 * New chat's, so what is typed, attached or picked here is the same draft
 * the Assistant shows under New chat (kept when leaving, cleared by a send).
 * The send creates the chat and opens it on /assistant. Below the box:
 * starter-question chips that fill it (not once the daily cap is reached),
 * then the latest chats. Hidden unless the assistant is on and the user sees
 * a project.
 */
export function AskAssistantCard() {
  const t = useTranslations("homePage");
  const tAssistant = useTranslations("assistant");
  const router = useRouter();
  const queryClient = useQueryClient();
  const allowance = useQuery(getAllowanceQuery()).data;
  const projects = useQuery(listProjectsQuery()).data;
  const conversations = useQuery({
    ...listConversationsQuery(),
    enabled: allowance?.enabled === true && (projects?.length ?? 0) > 0,
  }).data;
  const options = useContextOptions();
  const userId = useDraftUser();
  const [draft] = useComposerDraft(userId, NEW_CHAT);
  // Only a label carried into New chat's draft, never one of another page.
  const { subject } = draft;
  // New chat's chip, Automatic until picked (as on the Assistant page).
  const context = visibleContext(draftContext(draft) ?? AUTO, options);

  if (!allowance?.enabled || !projects || projects.length === 0) return null;

  const capped = allowance.capReached;

  const send = async (
    text: string,
    attachments: AttachmentRef[],
    fileIds: string[]
  ) => {
    const id = await sendQuestion(
      queryClient,
      { temporary: false },
      {
        text,
        context,
        ...(subject ? { subject: subject.subject } : {}),
        ...(attachments.length > 0 ? { attachments } : {}),
        ...(fileIds.length > 0 ? { fileIds } : {}),
      }
    );
    if (id === null) return;
    // As after a first question on the Assistant page: New chat's chip
    // starts over (the composer empties what was sent), and the chat it
    // made keeps the context just sent.
    composerDrafts.update(NEW_CHAT, (d) => ({
      ...d,
      context: null,
      contextPicked: false,
    }));
    composerDrafts.update(id, (d) =>
      d.context === null
        ? { ...d, context, contextPicked: draft.contextPicked }
        : d
    );
    router.push(`/assistant?c=${id}`);
  };

  // The latest chats, pinned or not.
  const recents = conversations
    ? [...conversations.pinned, ...conversations.recent]
        .sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt))
        .slice(0, MAX_RECENTS)
    : undefined;

  return (
    <Card>
      <CardContent className="flex flex-col gap-3">
        <Composer
          id={ASSISTANT_COMPOSER_ID}
          disabled={capped}
          running={false}
          onStop={() => {}}
          onSend={send}
          focusKey={NEW_CHAT}
          autoFocus={false}
          draftKey={NEW_CHAT}
          userId={userId}
          context={context}
          subject={subject}
          onRemoveSubject={() =>
            composerDrafts.update(NEW_CHAT, (d) => ({ ...d, subject: null }))
          }
          capResetsAt={capped ? allowance.resetsAt : null}
          readsImages={allowance.readsImages}
        />
        {!capped && (
          <SuggestionChips
            draftKey={NEW_CHAT}
            composerId={ASSISTANT_COMPOSER_ID}
          />
        )}
        {/* Nothing until the chats load. */}
        {recents === undefined ? null : recents.length > 0 ? (
          <div
            data-recent-chats
            className="-mx-1 flex flex-col gap-1 border-t pt-3"
          >
            <h2 className="px-1 text-xs font-medium text-muted-foreground">
              {t("askRecent")}
            </h2>
            <ul className="flex flex-col">
              {recents.map((c) => (
                <li key={c.id}>
                  <Link
                    data-recent
                    href={`/assistant?c=${c.id}`}
                    className="flex flex-col gap-0.5 rounded-lg px-2 py-1.5 text-sm outline-none hover:bg-muted focus-visible:ring-3 focus-visible:ring-ring/50"
                  >
                    <span className="truncate">
                      {c.title || tAssistant("untitled")}
                    </span>
                    <span className="flex min-w-0 items-baseline gap-1.5 text-xs text-muted-foreground">
                      <span className="truncate">
                        {c.lastContextLabel === null
                          ? tAssistant("contextAuto")
                          : c.lastContextDeleted
                            ? `${c.lastContextLabel} ${tAssistant("contextDeleted")}`
                            : c.lastContextLabel}
                      </span>
                      <span aria-hidden>·</span>
                      <RelativeTime date={c.updatedAt} className="shrink-0" />
                    </span>
                  </Link>
                </li>
              ))}
            </ul>
          </div>
        ) : null}
      </CardContent>
    </Card>
  );
}

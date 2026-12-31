import { Share2 } from "lucide-react";
import * as React from "react";
import { toast } from "sonner";
import { useTranslations } from "use-intl";
import { Button } from "@/components/ui/button";
import { TooltipHint } from "@/components/ui/tooltip";
import { useMe } from "@/web/api/session";
import type { ShareDialog, ShareDialogProps } from "./share-dialog";
import type { AssistantChat } from "./use-assistant-chat";

/** The share dialog, its code loaded with the first opening. */
export function LazyShareDialog(props: ShareDialogProps) {
  const tCommon = useTranslations("common");
  const { open, onOpenChange } = props;
  const [Loaded, setLoaded] = React.useState<typeof ShareDialog | null>(null);
  // Not React.lazy: a failed load would take the chat around it along.
  const failed = React.useEffectEvent(() => {
    toast.error(tCommon("errorGeneric"));
    onOpenChange(false);
  });
  React.useEffect(() => {
    if (!open || Loaded) return;
    let wanted = true;
    import("./share-dialog").then(
      (module) => wanted && setLoaded(() => module.ShareDialog),
      () => wanted && failed()
    );
    return () => {
      wanted = false;
    };
  }, [open, Loaded]);
  return Loaded && <Loaded {...props} />;
}

/** False while impersonating: the API refuses a share in someone's name. */
export function useMayShare(): boolean {
  return !useMe()?.session.impersonated;
}

/**
 * Opens the share dialog of the open chat. Not there for one that cannot be
 * shared (new, empty, temporary); disabled until its answer is finished.
 */
export function ShareButton({ chat }: { chat: AssistantChat }) {
  const mayShare = useMayShare();
  const { conversation, chatOpen, emptyChat, busy } = chat;
  if (
    !mayShare ||
    !chatOpen ||
    !conversation ||
    emptyChat ||
    conversation.temporary
  ) {
    return null;
  }
  const unfinished =
    busy || conversation.messages.some((m) => m.status === "awaiting_approval");
  // By chat: its dialog must not stay open, or open later, for another one.
  return (
    <ShareThisChat
      key={conversation.id}
      conversation={conversation}
      disabled={unfinished}
    />
  );
}

function ShareThisChat({
  conversation,
  disabled,
}: {
  conversation: { id: string; title: string };
  disabled: boolean;
}) {
  const tShare = useTranslations("assistantShare");
  const [open, setOpen] = React.useState(false);
  return (
    <>
      <TooltipHint label={tShare("action")}>
        <Button
          variant="ghost"
          size="icon-sm"
          aria-label={tShare("action")}
          disabled={disabled}
          focusableWhenDisabled
          onClick={() => setOpen(true)}
        >
          <Share2 />
        </Button>
      </TooltipHint>
      <LazyShareDialog
        conversationId={conversation.id}
        title={conversation.title}
        open={open}
        onOpenChange={setOpen}
      />
    </>
  );
}

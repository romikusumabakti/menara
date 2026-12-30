import { Bot, RotateCw } from "lucide-react";
import * as React from "react";
import { useLocale, useTranslations } from "use-intl";
import { Button } from "@/components/ui/button";
import { Sheet, SheetContent } from "@/components/ui/sheet";
import { Spinner } from "@/components/ui/spinner";
import { TooltipHint } from "@/components/ui/tooltip";
import { useModKey } from "@/hooks/use-is-mac";
import { isRtlLocale, type Locale } from "@/i18n/locales";
import { usePathname } from "@/i18n/navigation";
import {
  ASSISTANT_PANEL_ID,
  ASSISTANT_PATH,
  PANEL_COMPOSER_ID,
  useAssistantPanel,
  usePanelHost,
} from "./assistant-panel-provider";
import { assistantShortcutLabel } from "./assistant-shortcut";

/** The chat's code could not be loaded: offline, or an update replaced it. */
class ChatLoadError extends Error {}

// React.lazy keeps a failed import for good, so a failure leaves a fresh one
// for the next try. Browsers may keep it too: from the second on, only
// reloading the page helps.
let failedLoads = 0;
const lazyChat = () =>
  React.lazy(() =>
    import("./assistant-panel-chat").catch((cause: unknown) => {
      failedLoads += 1;
      PanelChat = lazyChat();
      throw new ChatLoadError("The assistant could not be loaded", { cause });
    })
  );
let PanelChat = lazyChat();

/**
 * The shell header's button for the panel; the full view needs none. Not on
 * phones: it would squeeze the breadcrumb to nothing, and a sheet as wide as
 * the screen shows no more than the Assistant page in the sidebar.
 */
export function AssistantPanelToggle() {
  const t = useTranslations("assistant");
  const modKey = useModKey();
  const pathname = usePathname();
  const { available, open, openPanel, closePanel } = useAssistantPanel();
  if (!available || pathname === ASSISTANT_PATH) return null;
  return (
    <TooltipHint label={`${t("title")} (${assistantShortcutLabel(modKey)})`}>
      <Button
        variant={open ? "secondary" : "ghost"}
        size="icon-sm"
        className="max-sm:hidden"
        aria-label={t("title")}
        aria-expanded={open}
        aria-controls={open ? ASSISTANT_PANEL_ID : undefined}
        onClick={() => (open ? closePanel() : openPanel())}
      >
        <Bot />
      </Button>
    </TooltipHint>
  );
}

/**
 * The assistant beside the page: docked at the inline end of the shell from
 * 80rem, where the page narrows and both stay usable, else a modal sheet.
 * Belongs next to PageContainer in the shell, so a docked panel (and an
 * answer streaming in it) outlives the page. Not shown on `/assistant`.
 */
export function AssistantPanel() {
  const t = useTranslations("assistant");
  const side = isRtlLocale(useLocale() as Locale) ? "left" : "right";
  const pathname = usePathname();
  const { available, open, docked, closePanel } = useAssistantPanel();
  const { returnTarget } = usePanelHost();
  if (!available) return null;
  const shown = open && pathname !== ASSISTANT_PATH;

  const chat = <PanelContent side={side} />;

  if (docked) {
    if (!shown) return null;
    return (
      <aside
        id={ASSISTANT_PANEL_ID}
        aria-label={t("title")}
        className="flex min-h-0 w-100 shrink-0 flex-col border-s bg-background"
      >
        {chat}
      </aside>
    );
  }
  return (
    <Sheet open={shown} onOpenChange={(next) => !next && closePanel()}>
      <SheetContent
        id={ASSISTANT_PANEL_ID}
        side={side}
        showCloseButton={false}
        aria-label={t("title")}
        initialFocus={() => document.getElementById(PANEL_COMPOSER_ID)}
        finalFocus={() => {
          // The page a link led to may have taken the focus already.
          const active = document.activeElement;
          const moved =
            active !== document.body &&
            !document.getElementById(ASSISTANT_PANEL_ID)?.contains(active);
          return moved ? false : returnTarget();
        }}
        className="gap-0 data-[side=left]:w-full data-[side=right]:w-full data-[side=left]:sm:max-w-100 data-[side=right]:sm:max-w-100"
      >
        {chat}
      </SheetContent>
    </Sheet>
  );
}

/**
 * The chat inside its own loading and error boundaries: neither its code
 * still on the way nor an error in it may take the page along.
 */
function PanelContent({ side }: { side: "left" | "right" }) {
  const { conversationId } = useAssistantPanel();
  const { focusBox } = usePanelHost();
  const [Chat, setChat] = React.useState(() => PanelChat);
  return (
    <PanelErrorBoundary
      conversationId={conversationId}
      onRetry={() => {
        setChat(() => PanelChat);
        focusBox();
      }}
    >
      <React.Suspense
        fallback={
          <div className="flex flex-1 items-center justify-center">
            <Spinner className="text-muted-foreground" />
          </div>
        }
      >
        <Chat side={side} />
      </React.Suspense>
    </PanelErrorBoundary>
  );
}

type BoundaryProps = {
  /** Another chat starts over. */
  conversationId: string | null;
  onRetry: () => void;
  children: React.ReactNode;
};
type BoundaryState = { error: unknown; conversationId: string | null };

class PanelErrorBoundary extends React.Component<BoundaryProps, BoundaryState> {
  state: BoundaryState = {
    error: null,
    conversationId: this.props.conversationId,
  };
  static getDerivedStateFromError(error: unknown) {
    return { error };
  }
  static getDerivedStateFromProps(
    { conversationId }: BoundaryProps,
    state: BoundaryState
  ) {
    return conversationId === state.conversationId
      ? null
      : { error: null, conversationId };
  }
  render() {
    if (this.state.error === null) return this.props.children;
    return (
      <PanelError
        reload={this.state.error instanceof ChatLoadError && failedLoads > 1}
        onRetry={() => {
          this.props.onRetry();
          this.setState({ error: null });
        }}
      />
    );
  }
}

function PanelError({
  reload,
  onRetry,
}: {
  reload: boolean;
  onRetry: () => void;
}) {
  const t = useTranslations("assistant");
  const tCommon = useTranslations("common");
  const { closePanel } = useAssistantPanel();
  return (
    <div
      role="alert"
      className="flex flex-1 flex-col items-center justify-center gap-4 p-4 text-center"
    >
      <p className="text-sm text-muted-foreground">{t("chatCrashed")}</p>
      <div className="flex gap-2">
        <Button
          variant="outline"
          size="sm"
          aria-label={t("closeAssistant")}
          onClick={closePanel}
        >
          {tCommon("close")}
        </Button>
        <Button
          size="sm"
          onClick={reload ? () => window.location.reload() : onRetry}
        >
          <RotateCw data-icon="inline-start" />
          {reload ? t("reloadPage") : tCommon("tryAgain")}
        </Button>
      </div>
    </div>
  );
}

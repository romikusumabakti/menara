import * as React from "react";
import { useMediaQuery } from "@/hooks/use-media-query";
import { usePathname, useRouter, useSearchParams } from "@/i18n/navigation";
import { readPanelState, writePanelState } from "./assistant-panel-storage";

/** The Assistant page: the full view of the chats the panel shows. */
export const ASSISTANT_PATH = "/assistant";
/** The DOM id of the page's own question box (the Assistant's, Home's). */
export const ASSISTANT_COMPOSER_ID = "assistant-composer";
/** The panel's DOM id, docked or as a sheet. */
export const ASSISTANT_PANEL_ID = "assistant-panel";
/** The panel's own question box: Home's can be on screen with it. */
export const PANEL_COMPOSER_ID = "assistant-panel-composer";

/** From here the panel docks beside the page; below it is a sheet. */
const DOCKED_QUERY = "(min-width: 80rem)";

export type AssistantPanel = {
  /** The assistant is on and the user sees a project. */
  available: boolean;
  /** Open, also while `/assistant` (the full view) hides it. */
  open: boolean;
  /** Beside the page rather than a modal sheet over it. */
  docked: boolean;
  /** The panel's chat, null for New chat. */
  conversationId: string | null;
  /** Opens the panel and focuses its box; on `/assistant`, that page's box. */
  openPanel: (options?: { newChat?: boolean }) => void;
  /** Closes it; focus inside goes back to where it was. */
  closePanel: () => void;
  /**
   * The shortcut: opens the panel; open, focuses its box; with the focus
   * already inside, closes it.
   */
  toggle: () => void;
  /** Sets the panel's chat (null: New chat); does not open the panel. */
  openConversation: (id: string | null) => void;
};

const UNAVAILABLE: AssistantPanel = {
  available: false,
  open: false,
  docked: false,
  conversationId: null,
  openPanel: () => {},
  closePanel: () => {},
  toggle: () => {},
  openConversation: () => {},
};

const PanelContext = React.createContext<AssistantPanel>(UNAVAILABLE);
const ReturnTargetContext = React.createContext<() => HTMLElement | null>(
  () => null
);

/** The Assistant's side panel. Unavailable, and inert, outside the shell. */
export function useAssistantPanel(): AssistantPanel {
  return React.useContext(PanelContext);
}

/** Reads what takes the focus when the panel closes. */
export function usePanelReturnTarget(): () => HTMLElement | null {
  return React.useContext(ReturnTargetContext);
}

const page = () => document.getElementById("main-content");
const focusInPanel = () =>
  document
    .getElementById(ASSISTANT_PANEL_ID)
    ?.contains(document.activeElement) ?? false;

/**
 * Holds what outlives the panel's own chat component, which is unmounted
 * while the panel is closed or hidden on `/assistant`: whether it is open and
 * which chat it shows, per tab and user (sessionStorage), and where the focus
 * was before it moved into the panel. Mount it with the user's id as key. A
 * sheet closes when the page behind it changes and is never restored.
 */
export function AssistantPanelProvider({
  userId,
  available,
  children,
}: {
  userId: string;
  available: boolean;
  children: React.ReactNode;
}) {
  const router = useRouter();
  const pathname = usePathname();
  const search = useSearchParams().toString();
  const docked = useMediaQuery(DOCKED_QUERY);
  const [{ open, conversationId }, setState] = React.useState(() => {
    const stored = readPanelState(userId);
    return { ...stored, open: stored.open && docked };
  });
  const setOpen = (next: boolean) => setState((s) => ({ ...s, open: next }));
  const openConversation = React.useCallback(
    (id: string | null) => setState((s) => ({ ...s, conversationId: id })),
    []
  );
  React.useEffect(() => {
    writePanelState(userId, { open, conversationId });
  }, [userId, open, conversationId]);

  // A link followed in the sheet shows its page. The search counts too: a
  // link can lead to another tab of the page behind.
  const location = `${pathname}?${search}`;
  const [seenLocation, setSeenLocation] = React.useState(location);
  if (location !== seenLocation) {
    setSeenLocation(location);
    if (!docked && open) setOpen(false);
  }

  // The last element outside the panel that had the focus. Menus, dialogs
  // and the command palette do not count: they are gone by the time the
  // panel closes.
  const lastFocus = React.useRef<HTMLElement | null>(null);
  React.useEffect(() => {
    if (!available) return;
    const onFocusIn = ({ target }: FocusEvent) => {
      if (
        target instanceof HTMLElement &&
        !target.closest(
          `#${ASSISTANT_PANEL_ID}, [data-base-ui-portal], [data-base-ui-focus-guard]`
        )
      ) {
        lastFocus.current = target;
      }
    };
    document.addEventListener("focusin", onFocusIn);
    return () => document.removeEventListener("focusin", onFocusIn);
  }, [available]);
  const returnTarget = React.useCallback(
    () => (lastFocus.current?.isConnected ? lastFocus.current : page()),
    []
  );

  // Bumped by every request to focus the box: it may mount with this very
  // render. (A sheet mounts later and takes its initial focus itself.)
  const [focusRequest, setFocusRequest] = React.useState(0);
  React.useEffect(() => {
    if (focusRequest > 0) document.getElementById(PANEL_COMPOSER_ID)?.focus();
  }, [focusRequest]);

  const openPanel: AssistantPanel["openPanel"] = ({ newChat = false } = {}) => {
    if (pathname === ASSISTANT_PATH) {
      // The full view of the same chats: its box, there already.
      if (newChat) router.push(ASSISTANT_PATH);
      document.getElementById(ASSISTANT_COMPOSER_ID)?.focus();
      return;
    }
    // Nothing had the focus: an element that had it earlier must not get it.
    if (document.activeElement === document.body) lastFocus.current = null;
    if (newChat) openConversation(null);
    setOpen(true);
    setFocusRequest((n) => n + 1);
  };
  const closePanel = () => {
    // A sheet hands the focus back itself (usePanelReturnTarget).
    if (docked && focusInPanel()) {
      const target = returnTarget();
      target?.focus({ preventScroll: true });
      // Still there, but hidden or disabled by now.
      if (document.activeElement !== target) {
        page()?.focus({ preventScroll: true });
      }
    }
    setOpen(false);
  };
  const toggle = () => {
    if (open && pathname !== ASSISTANT_PATH && focusInPanel()) closePanel();
    else openPanel();
  };

  const value: AssistantPanel = available
    ? {
        available,
        open,
        docked,
        conversationId,
        openPanel,
        closePanel,
        toggle,
        openConversation,
      }
    : UNAVAILABLE;
  return (
    <ReturnTargetContext value={returnTarget}>
      <PanelContext value={value}>{children}</PanelContext>
    </ReturnTargetContext>
  );
}

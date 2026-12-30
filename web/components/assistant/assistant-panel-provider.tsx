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

/** What the panel itself needs from its provider. */
type PanelHost = {
  /** What takes the focus when the panel closes. */
  returnTarget: () => HTMLElement | null;
  /** Focuses the panel's box now, or once it is there. */
  focusBox: () => void;
  /** The box is there: focuses it if that was asked for. */
  boxReady: () => void;
  /**
   * Taken as New chat's first question is sent: opens the chat it made, or
   * returns false when another chat (or New chat) was opened since.
   */
  watchCreated: () => (id: string) => boolean;
  /** The next new chat is temporary; opening New chat turns it off. */
  temporary: readonly [boolean, (on: boolean) => void];
};
const PanelHostContext = React.createContext<PanelHost | null>(null);

/** The Assistant's side panel. Unavailable, and inert, outside the shell. */
export function useAssistantPanel(): AssistantPanel {
  return React.useContext(PanelContext);
}

/** For the panel's own components, below the provider. */
export function usePanelHost(): PanelHost {
  const host = React.useContext(PanelHostContext);
  if (!host) throw new Error("usePanelHost needs AssistantPanelProvider");
  return host;
}

const page = () => document.getElementById("main-content");
const focusInPanel = () =>
  document
    .getElementById(ASSISTANT_PANEL_ID)
    ?.contains(document.activeElement) ?? false;

/**
 * Holds what outlives the panel's own chat component, which is unmounted
 * while the panel is closed or hidden on `/assistant`: whether it is open and
 * which chat it shows, per tab and user (sessionStorage), New chat's Temporary
 * choice, and where the focus was before it moved into the panel. Mount it with the user's id as key. A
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
  const [temporary, setTemporary] = React.useState(false);
  // Counts the chats opened, so a send that settles late can tell.
  const opened = React.useRef(0);
  const openConversation = React.useCallback((id: string | null) => {
    opened.current += 1;
    setState((s) => ({ ...s, conversationId: id }));
    if (id === null) setTemporary(false);
  }, []);
  const watchCreated = React.useCallback(() => {
    const at = opened.current;
    return (id: string) => {
      if (opened.current !== at) return false;
      openConversation(id);
      return true;
    };
  }, [openConversation]);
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

  // Set while the box should take the focus and is not there yet: the first
  // time, the chat's code still loads. Whatever the user does meanwhile
  // outside the panel calls it off.
  const boxWanted = React.useRef(false);
  const boxReady = React.useCallback(() => {
    const box = document.getElementById(PANEL_COMPOSER_ID);
    if (!boxWanted.current || !box) return;
    boxWanted.current = false;
    box.focus();
  }, []);
  const focusBox = React.useCallback(() => {
    boxWanted.current = true;
    boxReady();
  }, [boxReady]);
  React.useEffect(() => {
    if (!available) return;
    // Capturing: before the handler of the key or click that asks for it.
    const callOff = ({ target }: Event) => {
      if (
        !(target instanceof Element && target.closest(`#${ASSISTANT_PANEL_ID}`))
      ) {
        boxWanted.current = false;
      }
    };
    document.addEventListener("pointerdown", callOff, true);
    document.addEventListener("keydown", callOff, true);
    return () => {
      document.removeEventListener("pointerdown", callOff, true);
      document.removeEventListener("keydown", callOff, true);
    };
  }, [available]);
  const host = React.useMemo<PanelHost>(
    () => ({
      returnTarget,
      focusBox,
      boxReady,
      watchCreated,
      temporary: [temporary, setTemporary],
    }),
    [returnTarget, focusBox, boxReady, watchCreated, temporary]
  );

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
    focusBox();
  };
  const closePanel = () => {
    boxWanted.current = false;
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
    <PanelHostContext value={host}>
      <PanelContext value={value}>{children}</PanelContext>
    </PanelHostContext>
  );
}

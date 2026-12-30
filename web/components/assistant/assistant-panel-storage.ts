/** Where a tab keeps its Assistant panel between reloads. */
export const PANEL_STORAGE_KEY = "menara:assistant-panel";

export type PanelState = {
  open: boolean;
  /** The panel's chat, null for New chat. */
  conversationId: string | null;
};

const CLOSED: PanelState = { open: false, conversationId: null };

/** What this tab kept for `userId`; another user's state counts as none. */
export function readPanelState(userId: string): PanelState {
  try {
    const stored = JSON.parse(
      sessionStorage.getItem(PANEL_STORAGE_KEY) ?? "null"
    );
    if (stored?.userId !== userId) return CLOSED;
    return {
      open: stored.open === true,
      conversationId:
        typeof stored.conversationId === "string"
          ? stored.conversationId
          : null,
    };
  } catch {
    // Storage blocked, or a value that is not ours.
    return CLOSED;
  }
}

/** Keeps the state for `userId`; a closed panel on New chat keeps nothing. */
export function writePanelState(userId: string, state: PanelState) {
  if (!state.open && state.conversationId === null) return clearPanelState();
  try {
    sessionStorage.setItem(
      PANEL_STORAGE_KEY,
      JSON.stringify({ userId, ...state })
    );
  } catch {
    // Storage blocked: the panel starts closed after a reload.
  }
}

/** Forgets it: at sign-out, so the next user of the tab finds nothing. */
export function clearPanelState() {
  try {
    sessionStorage.removeItem(PANEL_STORAGE_KEY);
  } catch {
    // Storage blocked: nothing was kept.
  }
}

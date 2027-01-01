import * as React from "react";
import type { ChatMessage } from "@/lib/chat/types";

/**
 * What the messages of a channel or thread offer. Stable, so that memoized
 * messages render only when they change themselves.
 */
export type MessageActions = {
  /**
   * False while impersonating and where nobody else is left: the server
   * refuses replies, edits and reactions then.
   */
  canWrite: boolean;
  /**
   * Whose messages the user may delete: an administrator anybody's, but not
   * in a direct conversation.
   */
  canDelete: "any" | "own" | "none";
  /** Who the conversation is with, if it is with one person alone. */
  directWith: string | null;
  /**
   * Opens the message's thread, or goes to its reply box when it is open
   * already. Null in a thread: there is only one level.
   */
  openThread: ((rootId: string) => void) | null;
  /** Opens the issue form with the message; null where that is not offered. */
  createIssue: ((message: ChatMessage) => void) | null;
  edit: (message: ChatMessage) => void;
  /** The pane, as the store of unsaved edits names it (chat-drafts). */
  editPane: string;
  /**
   * Leaves this message's editor, if it is the open one; a focus that was in
   * it goes back to where it was started.
   */
  closeEditor: (messageId: string) => void;
  /** Asks first. */
  remove: (message: ChatMessage) => void;
};

/** A function that stays the same and calls the newest `action`. */
export function useStable<A extends unknown[]>(
  action: (...args: A) => void
): (...args: A) => void {
  const latest = React.useRef(action);
  React.useLayoutEffect(() => {
    latest.current = action;
  });
  const [stable] = React.useState(
    () =>
      (...args: A) =>
        latest.current(...args)
  );
  return stable;
}

export const MessageActionsContext = React.createContext<MessageActions>({
  canWrite: false,
  canDelete: "none",
  directWith: null,
  openThread: null,
  createIssue: null,
  edit: () => {},
  editPane: "",
  closeEditor: () => {},
  remove: () => {},
});

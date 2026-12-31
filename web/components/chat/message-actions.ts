import * as React from "react";
import type { ChatMessage } from "@/lib/chat/types";

/**
 * What the messages of a channel or thread offer. Stable, so that memoized
 * messages render only when they change themselves.
 */
export type MessageActions = {
  /** False while impersonating: the server refuses every write then. */
  canWrite: boolean;
  /**
   * Opens the message's thread, or goes to its reply box when it is open
   * already. Null in a thread: there is only one level.
   */
  openThread: ((rootId: string) => void) | null;
  edit: (message: ChatMessage) => void;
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
  openThread: null,
  edit: () => {},
  closeEditor: () => {},
  remove: () => {},
});

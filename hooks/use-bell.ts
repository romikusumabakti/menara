import { useQueryClient, useSuspenseQuery } from "@tanstack/react-query";
import * as React from "react";
import {
  type BellRow,
  bellQuery,
  isChatNotice,
  markAllNotificationsRead,
  markNotificationRead,
} from "@/web/api/notifications";
import {
  isBeingRead,
  readingNow,
  watchReading,
} from "@/web/components/chat/chat-live";

const isUnread = (row: BellRow) => isChatNotice(row) || !row.readAt;

/**
 * What the bell shows, and marking it read. That shows at once and until the
 * server's answer is in, whatever is fetched meanwhile: a notification stays
 * as a read one, a row of team chat goes. So does one whose conversation is
 * on screen and about to be marked read there. Somebody acting as the person
 * (`impersonated`) cannot clear rows of chat.
 */
export function useBell(impersonated: boolean) {
  const client = useQueryClient();
  const bell = useSuspenseQuery(bellQuery()).data;
  const reading = React.useSyncExternalStore(
    React.useCallback((listener) => watchReading(client, listener), [client]),
    () => readingNow(client)
  );
  const [marking, setMarking] = React.useState<readonly string[]>([]);
  const [isMarkingAll, setMarkingAll] = React.useState(false);

  const canClear = (row: BellRow) => !(impersonated && isChatNotice(row));
  const isMarked = (row: BellRow) =>
    (isMarkingAll && canClear(row)) || marking.includes(row.id);
  const isHidden = (row: BellRow) =>
    isChatNotice(row) && (isMarked(row) || isBeingRead(reading, row));
  const unreadRows = bell.rows.filter(isUnread);
  const rows = bell.rows
    .filter((row) => !isHidden(row))
    .map((row) =>
      isChatNotice(row) || row.readAt || !isMarked(row)
        ? row
        : { ...row, readAt: new Date().toISOString() }
    );
  const left = unreadRows.filter((row) => !(isMarked(row) || isHidden(row)));

  // All of them, also those the list has no room for.
  const unread = isMarkingAll
    ? left.length
    : Math.max(0, bell.unread - (unreadRows.length - left.length));

  return {
    rows,
    unread,
    canClear,
    canClearAny: impersonated ? left.some(canClear) : unread > 0,
    /** Resolves to whether it worked; what did not shows as unread again. */
    markRead: async (ids: readonly string[]): Promise<boolean> => {
      setMarking((now) => [...now, ...ids]);
      try {
        const results = await Promise.all(ids.map(markNotificationRead));
        return results.every(({ success }) => success);
      } finally {
        setMarking((now) => now.filter((id) => !ids.includes(id)));
      }
    },
    markAllRead: async (): Promise<boolean> => {
      setMarkingAll(true);
      try {
        return (await markAllNotificationsRead()).success;
      } finally {
        setMarkingAll(false);
      }
    },
  };
}

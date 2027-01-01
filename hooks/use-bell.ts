import { useQueryClient, useSuspenseQuery } from "@tanstack/react-query";
import * as React from "react";
import {
  type BellRow,
  bellQuery,
  isChatNotice,
  isUnread,
  markAllNotificationsRead,
  markNotificationRead,
} from "@/web/api/notifications";
import {
  isBeingRead,
  readingNow,
  watchReading,
} from "@/web/components/chat/chat-live";

/** What one press of a button marks: only what was there then. */
type Marking = {
  /** By id; a row of chat up to the message it was shown with. */
  rows: ReadonlyMap<string, string | undefined>;
  /** How many more there were than the list has room for. */
  beyond: number;
};

const messageIdOf = (row: BellRow) =>
  isChatNotice(row) ? row.messageId : undefined;

const covers = ({ rows }: Marking, row: BellRow) =>
  rows.has(row.id) &&
  (!isChatNotice(row) || row.messageId <= (rows.get(row.id) ?? ""));

/**
 * What the bell shows, and marking it read. That shows at once and until the
 * bell was read anew, whatever is fetched meanwhile: a notification stays as a
 * read one, a row of team chat goes. So does one whose conversation is on
 * screen and about to be marked read there. Somebody acting as the person
 * (`impersonated`) cannot clear rows of chat.
 */
export function useBell(impersonated: boolean) {
  const client = useQueryClient();
  const bell = useSuspenseQuery(bellQuery()).data;
  const reading = React.useSyncExternalStore(
    React.useCallback((listener) => watchReading(client, listener), [client]),
    () => readingNow(client)
  );
  const [markings, setMarkings] = React.useState<readonly Marking[]>([]);

  const canClear = (row: BellRow) => !(impersonated && isChatNotice(row));
  const isMarked = (row: BellRow) => markings.some((m) => covers(m, row));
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
  // At least what is there: an answer with the marks done has no more of those.
  const beyond = markings.reduce((sum, marking) => sum + marking.beyond, 0);
  const unread = Math.max(
    left.length,
    bell.unread - beyond - (unreadRows.length - left.length)
  );

  async function mark(
    marked: readonly BellRow[],
    send: () => Promise<boolean>,
    beyond = 0
  ): Promise<boolean> {
    const marking: Marking = {
      rows: new Map(marked.map((row) => [row.id, messageIdOf(row)])),
      beyond,
    };
    const release = () =>
      setMarkings((now) => now.filter((other) => other !== marking));
    setMarkings((now) => [...now, marking]);
    let isStored = false;
    try {
      isStored = await send();
    } finally {
      // Of several some may be stored: the bell tells which.
      const read = client.invalidateQueries({ queryKey: bellQuery().queryKey });
      if (isStored) void read.finally(release);
      else release();
    }
    return isStored;
  }

  return {
    rows,
    unread,
    canClear,
    canClearAny: impersonated ? left.some(canClear) : unread > 0,
    /** Resolves, once it is stored, to whether it was; else they come back. */
    markRead: (ids: readonly string[]): Promise<boolean> => {
      const marked = rows.filter((row) => ids.includes(row.id));
      return mark(marked, async () => {
        const results = await Promise.all(
          marked.map((row) => markNotificationRead(row.id, messageIdOf(row)))
        );
        return results.every(({ success }) => success);
      });
    },
    markAllRead: (): Promise<boolean> =>
      mark(
        left.filter(canClear),
        async () => (await markAllNotificationsRead()).success,
        // Of somebody acting as the person it may be rows of chat.
        unread - left.length
      ),
  };
}

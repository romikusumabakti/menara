import { type DiskStatus, worstStatus } from "@/lib/disk/status";
import type { ServerDisk } from "@/lib/disk/types";

export type DiskTransition = {
  /** What to store as `disk.notifiedStatus`. */
  notifiedStatus: DiskStatus | undefined;
  /** low: the status got worse; recovered: back to ok from warning/critical. */
  notify: "low" | "recovered" | null;
};

/**
 * Whether a server's new disk status is news for admins/infra, compared with
 * the last known status they were told about. `unknown` (a failed probe)
 * never notifies and never replaces that status; a server never told about
 * counts as ok. Only a change notifies, so a status that holds is said once.
 */
export function diskTransition(
  notified: DiskStatus | undefined,
  status: ServerDisk["status"]
): DiskTransition {
  if (status === "unknown") return { notifiedStatus: notified, notify: null };
  const previous = notified ?? "ok";
  if (status === previous) return { notifiedStatus: status, notify: null };
  if (worstStatus([previous, status]) === status) {
    return { notifiedStatus: status, notify: "low" };
  }
  return {
    notifiedStatus: status,
    notify: status === "ok" ? "recovered" : null,
  };
}

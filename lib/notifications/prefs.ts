import type { NotificationPrefs, NotificationType } from "@/lib/db/schema";

/**
 * Whether a kind is pushed when the user stored no choice for it. Failures
 * and work handed to the user push; routine outcomes stay in the inbox.
 * The inbox itself is always on.
 */
export const PUSH_DEFAULTS: Record<NotificationType, boolean> = {
  issue_assigned: true,
  issue_mention: true,
  issue_commented: true,
  run_failed: true,
  jira_push_failed: true,
  server_disk_low: true,
  approval_requested: true,
  chat_shared: true,
  environment_down: true,
  environment_recovered: true,
  run_succeeded: false,
  issue_status_changed: false,
  server_disk_recovered: false,
};

/** The user's push choice for a kind; a kind they never set keeps the default. */
export function pushEnabled(
  prefs: NotificationPrefs | null | undefined,
  kind: NotificationType
): boolean {
  const stored = prefs?.[kind]?.push;
  return typeof stored === "boolean" ? stored : PUSH_DEFAULTS[kind];
}

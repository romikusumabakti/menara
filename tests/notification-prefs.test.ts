import { describe, expect, it } from "vitest";
import { NOTIFICATION_KINDS } from "@/lib/db/schema";
import { PUSH_DEFAULTS, pushEnabled } from "@/lib/notifications/prefs";

describe("pushEnabled", () => {
  it("uses the defaults when nothing is stored", () => {
    const on = NOTIFICATION_KINDS.filter((kind) => pushEnabled(null, kind));
    expect(on.sort()).toEqual(
      [
        "issue_assigned",
        "issue_mention",
        "issue_commented",
        "run_failed",
        "jira_push_failed",
        "server_disk_low",
        "approval_requested",
        "chat_shared",
        "environment_down",
        "environment_recovered",
        "chat_direct",
        "chat_mention",
        "chat_reply",
      ].sort()
    );
    for (const kind of [
      "run_succeeded",
      "issue_status_changed",
      "server_disk_recovered",
    ] as const) {
      expect(pushEnabled(undefined, kind)).toBe(false);
    }
  });

  it("covers every kind", () => {
    expect(Object.keys(PUSH_DEFAULTS).sort()).toEqual(
      [...NOTIFICATION_KINDS].sort()
    );
  });

  it("a stored choice wins over the default; missing kinds keep it", () => {
    const prefs = {
      run_failed: { push: false },
      run_succeeded: { push: true },
    };
    expect(pushEnabled(prefs, "run_failed")).toBe(false);
    expect(pushEnabled(prefs, "run_succeeded")).toBe(true);
    expect(pushEnabled(prefs, "issue_assigned")).toBe(true);
    expect(pushEnabled(prefs, "issue_status_changed")).toBe(false);
  });

  it("ignores a malformed stored value", () => {
    const prefs = { run_failed: { push: "no" } } as unknown as Parameters<
      typeof pushEnabled
    >[0];
    expect(pushEnabled(prefs, "run_failed")).toBe(true);
  });
});

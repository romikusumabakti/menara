import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { describe, expect, it } from "vitest";

describe("browser run notifications are gone", () => {
  it("deletes the hook and the toggle", () => {
    expect(existsSync("hooks/use-run-notifications.ts")).toBe(false);
    expect(existsSync("components/notifications-toggle.tsx")).toBe(false);
  });

  it("leaves no reference behind", () => {
    const out = spawnSync(
      "git",
      [
        "grep",
        "-lE",
        "use-run-notifications|notifications-toggle|NotificationsToggle|useRunCompletionNotifications",
        "--",
        ".",
        ":!tests/run-notifications-removed.test.ts",
        ":!.superpowers",
      ],
      { encoding: "utf8" }
    ).stdout.trim();
    expect(out).toBe("");
  });
});

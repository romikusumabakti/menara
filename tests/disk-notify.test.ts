import { describe, expect, it } from "vitest";
import { diskTransition } from "@/lib/disk/notify";
import type { ServerDisk } from "@/lib/disk/types";

// When a server's disk status is worth telling admins/infra about: only a
// change of the last known status, never `unknown`.

type Status = ServerDisk["status"];

/** Feeds statuses in order and lists the notifications they cause. */
function run(statuses: Status[], start?: ServerDisk["notifiedStatus"]) {
  let notified = start;
  const out: string[] = [];
  for (const status of statuses) {
    const t = diskTransition(notified, status);
    notified = t.notifiedStatus;
    if (t.notify) out.push(`${t.notify}:${status}`);
  }
  return { out, notified };
}

describe("diskTransition", () => {
  it("fires one low for ok → unknown → ok → warning → unknown → warning", () => {
    expect(
      run(["ok", "unknown", "ok", "warning", "unknown", "warning"]).out
    ).toEqual(["low:warning"]);
  });

  it("fires low when the status gets worse and recovered back at ok", () => {
    expect(run(["ok", "warning", "critical", "ok"]).out).toEqual([
      "low:warning",
      "low:critical",
      "recovered:ok",
    ]);
  });

  it("stays quiet while the status holds or eases without reaching ok", () => {
    expect(
      run(["critical", "critical", "warning", "warning"], "ok").out
    ).toEqual(["low:critical"]);
  });

  it("takes a server's first known status as the silent baseline (rollout)", () => {
    expect(run(["ok"])).toEqual({ out: [], notified: "ok" });
    expect(run(["warning"])).toEqual({ out: [], notified: "warning" });
    expect(run(["unknown", "critical", "ok"]).out).toEqual(["recovered:ok"]);
  });

  it("never lets unknown trigger or reset the stored status", () => {
    expect(run(["unknown"], undefined)).toEqual({
      out: [],
      notified: undefined,
    });
    expect(run(["unknown", "unknown"], "critical")).toEqual({
      out: [],
      notified: "critical",
    });
    expect(run(["unknown", "ok"], "warning").out).toEqual(["recovered:ok"]);
  });
});

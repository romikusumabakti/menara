import { describe, expect, it } from "vitest";
import type { Deployment } from "@/lib/db/schema";
import { targetStatus } from "@/lib/deploy/target-status";

const d = (status: Deployment["status"], tag: string, minute: number) => ({
  status,
  tag,
  createdAt: new Date(Date.UTC(2026, 0, 1, 0, minute)),
  finishedAt: new Date(Date.UTC(2026, 0, 1, 0, minute)),
});

describe("targetStatus", () => {
  it("is never without deployments", () => {
    expect(
      targetStatus({
        currentStatus: null,
        currentTag: null,
        recentDeployments: [],
      })
    ).toEqual({ kind: "never", liveTag: null });
  });

  it("is live with the current tag after a success", () => {
    expect(
      targetStatus({
        currentStatus: "success",
        currentTag: "v2",
        recentDeployments: [d("success", "v2", 2), d("success", "v1", 1)],
      })
    ).toEqual({ kind: "live", liveTag: "v2" });
  });

  it("is deploying when one is queued or running", () => {
    for (const s of ["queued", "running"] as const) {
      expect(
        targetStatus({
          currentStatus: "success",
          currentTag: "v1",
          recentDeployments: [d(s, "v2", 2), d("success", "v1", 1)],
        })
      ).toEqual({ kind: "deploying", liveTag: "v1" });
    }
  });

  it("is deploying with no live tag on a first deploy", () => {
    expect(
      targetStatus({
        currentStatus: null,
        currentTag: null,
        recentDeployments: [d("queued", "v1", 1)],
      })
    ).toEqual({ kind: "deploying", liveTag: null });
  });

  it("is failed and names the older live tag", () => {
    expect(
      targetStatus({
        currentStatus: "failed",
        currentTag: "v2",
        previousTag: "v1",
        recentDeployments: [d("failed", "v2", 2), d("success", "v1", 1)],
      })
    ).toEqual({ kind: "failed", liveTag: "v1" });
  });

  it("is failed with no live tag when nothing ever succeeded", () => {
    expect(
      targetStatus({
        currentStatus: "failed",
        currentTag: "v1",
        previousTag: null,
        recentDeployments: [d("failed", "v1", 1)],
      })
    ).toEqual({ kind: "failed", liveTag: null });
  });

  it("is live from the newest success when the latest is superseded or held", () => {
    expect(
      targetStatus({
        currentStatus: null,
        currentTag: null,
        recentDeployments: [
          d("held", "v3", 3),
          d("success", "v2", 2),
          d("success", "v1", 1),
        ],
      })
    ).toEqual({ kind: "live", liveTag: "v2" });
  });

  it("is failed when the newest deployment failed before its script started", () => {
    expect(
      targetStatus({
        currentStatus: "success",
        currentTag: "v1",
        previousTag: null,
        recentDeployments: [d("failed", "v2", 2), d("success", "v1", 1)],
      })
    ).toEqual({ kind: "failed", liveTag: "v1" });
  });

  it("ignores a newest superseded or held deployment", () => {
    for (const s of ["superseded", "held"] as const) {
      expect(
        targetStatus({
          currentStatus: "success",
          currentTag: "v1",
          recentDeployments: [
            d(s, "v3", 3),
            d("failed", "v2", 2),
            d("success", "v1", 1),
          ],
        })
      ).toEqual({ kind: "failed", liveTag: "v1" });
      expect(
        targetStatus({
          currentStatus: "success",
          currentTag: "v1",
          recentDeployments: [d(s, "v3", 3), d("success", "v1", 1)],
        })
      ).toEqual({ kind: "live", liveTag: "v1" });
    }
  });
});

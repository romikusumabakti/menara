import type { Deployment } from "@/lib/db/schema";

export type TargetStatusKind = "deploying" | "failed" | "live" | "never";

export type TargetStatusInput = {
  currentStatus: Deployment["status"] | null;
  currentTag: string | null;
  previousTag?: string | null;
  recentDeployments: ReadonlyArray<
    Pick<Deployment, "status" | "tag" | "createdAt" | "finishedAt">
  >;
};

export type TargetStatus = {
  kind: TargetStatusKind;
  /**
   * The tag known to have succeeded and to be live: the current tag when it
   * succeeded, else the newest successful one. Null when none ever succeeded.
   */
  liveTag: string | null;
};

const settledTime = (d: { createdAt: Date; finishedAt: Date | null }) =>
  (d.finishedAt ?? d.createdAt).getTime();

function liveTagOf(t: TargetStatusInput): string | null {
  if (t.currentStatus === "success" && t.currentTag) {
    return t.currentTag;
  }
  if (t.currentStatus === "failed" && t.previousTag) {
    return t.previousTag;
  }
  let newest: (typeof t.recentDeployments)[number] | null = null;
  for (const d of t.recentDeployments) {
    if (
      d.status === "success" &&
      (!newest || settledTime(d) > settledTime(newest))
    ) {
      newest = d;
    }
  }
  return newest?.tag ?? null;
}

/**
 * The status rule shared by every target view: Deploying when a deployment is
 * queued or running; else Failed when the latest deployment failed; else Live
 * when one succeeded; else Not deployed.
 */
export function targetStatus(t: TargetStatusInput): TargetStatus {
  const liveTag = liveTagOf(t);
  if (
    t.recentDeployments.some(
      (d) => d.status === "queued" || d.status === "running"
    )
  ) {
    return { kind: "deploying", liveTag };
  }
  if (t.currentStatus === "failed") {
    return { kind: "failed", liveTag };
  }
  if (liveTag) {
    return { kind: "live", liveTag };
  }
  return { kind: "never", liveTag: null };
}

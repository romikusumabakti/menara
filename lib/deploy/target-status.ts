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

type Entry = TargetStatusInput["recentDeployments"][number];

const byCreatedDesc = (a: Entry, b: Entry) =>
  b.createdAt.getTime() - a.createdAt.getTime();

/** The tag that is live: the current one when it succeeded, else the newest success. */
function liveTagOf(t: TargetStatusInput): string | null {
  if (t.currentStatus === "success" && t.currentTag) {
    return t.currentTag;
  }
  return (
    [...t.recentDeployments]
      .filter((d) => d.status === "success")
      .sort(byCreatedDesc)[0]?.tag ?? null
  );
}

/**
 * The status rule shared by every target view: Deploying when a deployment is
 * queued or running; else Failed when the newest deployment failed (including
 * one that failed before its script reached the server; superseded and held
 * entries are ignored); else Live when one succeeded; else Not deployed.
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
  const newest = [...t.recentDeployments]
    .filter((d) => d.status !== "superseded" && d.status !== "held")
    .sort(byCreatedDesc)[0];
  if (newest?.status === "failed") {
    return { kind: "failed", liveTag };
  }
  if (liveTag) {
    return { kind: "live", liveTag };
  }
  return { kind: "never", liveTag: null };
}

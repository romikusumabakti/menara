import * as React from "react";
import { useTranslations } from "use-intl";
import { formatBytes } from "@/lib/utils";

type RunErrorFields = {
  errorMessage: string | null;
  errorCode?: string | null;
  errorParams?: Record<string, unknown> | null;
};

const asString = (v: unknown) => (typeof v === "string" ? v : "");
const asBytes = (v: unknown) =>
  typeof v === "number" && Number.isFinite(v) ? v : null;

/**
 * The text of a failed run's error: the localized sentence for its stable
 * code (`runErrors.<code>`), else the stored message (old runs and codes this
 * client does not know). Empty when the run has no error.
 */
export function useRunErrorText(): (run: RunErrorFields) => string {
  const t = useTranslations("runErrors");
  return React.useCallback(
    (run) => {
      if (run.errorCode === "diskFull") {
        const p = run.errorParams ?? {};
        const path = asString(p.path);
        const free = asBytes(p.freeBytes);
        const needed = asBytes(p.neededBytes);
        const variant =
          path && free !== null && needed !== null
            ? "needed"
            : path && free !== null
              ? "free"
              : path
                ? "path"
                : "other";
        const text = t("diskFull", {
          variant,
          server: asString(p.server),
          host: asString(p.host),
          path,
          free: free === null ? "" : formatBytes(free),
          needed: needed === null ? "" : formatBytes(needed),
        });
        // Deleting the database's previous copy (a restore keeps one) frees
        // its size on the same disk.
        const previous = asBytes(p.previousCopyBytes);
        return previous === null
          ? text
          : `${text} ${t("diskFullPreviousCopy", { size: formatBytes(previous) })}`;
      }
      if (run.errorCode === "restoreSwapFailed") {
        return t("restoreSwapFailed", {
          state: asString(run.errorParams?.state),
        });
      }
      if (run.errorCode === "restoreNeedsReview") {
        const artifacts = run.errorParams?.artifacts;
        return t("restoreNeedsReview", {
          // Runs stored before the reason existed are the missing-D case.
          reason: asString(run.errorParams?.reason) || "missing",
          database: asString(run.errorParams?.database),
          artifacts: Array.isArray(artifacts)
            ? artifacts.map(asString).join(", ")
            : "",
        });
      }
      if (run.errorCode === "unsafeBackupFolder") {
        return t("unsafeBackupFolder");
      }
      if (run.errorCode === "restoreSwapBusy") {
        const attempts = run.errorParams?.attempts;
        return t("restoreSwapBusy", {
          database: asString(run.errorParams?.database),
          attempts: typeof attempts === "number" ? attempts : 0,
        });
      }
      if (run.errorCode === "restoreLocationLockLost") {
        return t("restoreLocationLockLost", {
          database: asString(run.errorParams?.database),
        });
      }
      if (run.errorCode === "restoreLocationBusy") {
        return t("restoreLocationBusy", {
          database: asString(run.errorParams?.database),
        });
      }
      if (run.errorCode === "restoreDumpUnsupported") {
        return t("restoreDumpUnsupported", {
          statement: asString(run.errorParams?.statement),
        });
      }
      if (run.errorCode === "restoreNameReserved") {
        return t("restoreNameReserved", {
          name: asString(run.errorParams?.name),
        });
      }
      return run.errorMessage ?? "";
    },
    [t]
  );
}

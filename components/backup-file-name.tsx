import { useTranslations } from "use-intl";
import { CopyButton } from "@/components/copy-button";

/**
 * The file a backup run made, with a copy button: QA paste it into their
 * notes to restore it later. Shown in the run's success toast and on its
 * page, whole (wrapping where it must) so it can be checked by eye.
 */
export function BackupFileName({ file }: { file: string }) {
  const t = useTranslations("history");
  return (
    <span className="flex min-w-0 items-center gap-1" data-backup-file>
      <span dir="ltr" className="min-w-0 font-mono text-xs wrap-anywhere">
        {file}
      </span>
      <CopyButton value={file} label={t("copyBackupFile")} size="icon-xs" />
    </span>
  );
}

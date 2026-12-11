import { useQueryClient } from "@tanstack/react-query";
import { Pencil } from "lucide-react";
import * as React from "react";
import { toast } from "sonner";
import { useTranslations } from "use-intl";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { BACKUP_NOTE_MAX } from "@/lib/validation";
import { setBackupNote } from "@/web/api/backups";

// Row tools appear on row hover or keyboard focus, so a column of them does not
// clutter the table at rest.
export const ROW_TOOL_CLASS =
  "shrink-0 opacity-0 group-hover/row:opacity-100 group-focus-within/row:opacity-100 focus-visible:opacity-100";

type ListData = {
  success: boolean;
  data?: { name: string; note: string | null }[];
};

// A backup's note: read-only text, or (for database:backup holders) a button
// that turns it into a small inline editor. Saving patches the cached list so
// the slow SSH probe is not repeated.
export function BackupNoteCell({
  environmentId,
  file,
  note,
  canEdit,
}: {
  environmentId: string;
  file: string;
  note: string | null;
  canEdit: boolean;
}) {
  const t = useTranslations("databases");
  const tCommon = useTranslations("common");
  const queryClient = useQueryClient();
  const [editing, setEditing] = React.useState(false);
  const [draft, setDraft] = React.useState(note ?? "");
  const [saving, startTransition] = React.useTransition();

  const save = () =>
    startTransition(async () => {
      try {
        await setBackupNote(environmentId, file, draft);
        const saved = draft.trim() === "" ? null : draft;
        queryClient.setQueriesData<ListData>(
          { queryKey: ["backups", "getBackupList", [environmentId]] },
          (old) =>
            old?.data
              ? {
                  ...old,
                  data: old.data.map((b) =>
                    b.name === file ? { ...b, note: saved } : b
                  ),
                }
              : old
        );
        setEditing(false);
        toast.success(t("noteSaved"));
      } catch (err) {
        toast.error(
          err instanceof Error ? err.message : tCommon("errorGeneric")
        );
      }
    });

  const cancel = () => {
    setDraft(note ?? "");
    setEditing(false);
  };

  if (editing) {
    return (
      <div className="flex flex-col gap-2">
        <Textarea
          aria-label={t("noteFor", { file })}
          value={draft}
          maxLength={BACKUP_NOTE_MAX}
          disabled={saving}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Escape") {
              e.stopPropagation();
              cancel();
            } else if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
              e.preventDefault();
              save();
            }
          }}
          autoFocus
        />
        <div className="flex gap-2">
          <Button size="sm" onClick={save} disabled={saving}>
            {t("noteSave")}
          </Button>
          <Button
            size="sm"
            variant="outline"
            disabled={saving}
            onClick={cancel}
          >
            {t("noteCancel")}
          </Button>
        </div>
      </div>
    );
  }

  // Centered: the text (or its dash) shares the row's vertical center with
  // the other cells instead of riding the taller edit button's top edge. The
  // text fills the column so the edit button sits at its end.
  return (
    <div className="flex items-center gap-1">
      {note ? (
        <Tooltip>
          <TooltipTrigger
            render={
              <span
                data-backup-note
                className="line-clamp-2 min-w-0 flex-1 whitespace-pre-wrap break-words text-sm"
              />
            }
          >
            {note}
          </TooltipTrigger>
          <TooltipContent className="max-w-sm whitespace-pre-wrap break-words">
            {note}
          </TooltipContent>
        </Tooltip>
      ) : (
        <span className="min-w-0 flex-1 text-sm text-muted-foreground">—</span>
      )}
      {canEdit ? (
        <Button
          size="icon-sm"
          variant="ghost"
          className={ROW_TOOL_CLASS}
          aria-label={t("noteEdit")}
          title={note ? t("noteEdit") : t("noteAdd")}
          onClick={() => {
            setDraft(note ?? "");
            setEditing(true);
          }}
        >
          <Pencil className="size-3.5" />
        </Button>
      ) : null}
    </div>
  );
}

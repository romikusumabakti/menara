import {
  Ellipsis,
  ExternalLink,
  Link as LinkIcon,
  Pencil,
  Trash,
} from "lucide-react";
import { toast } from "sonner";
import { useTranslations } from "use-intl";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";

/**
 * A comment's ⋯ menu: Copy link always; Edit and Delete when the viewer may
 * change it (its author, as the server's commentWriteAccess decides); Open in
 * Jira when the comment is in Jira. A tombstone gets Copy link only (the
 * caller passes no edit rights and no Jira URL). Delete comes last, apart.
 */
export function CommentMenu({
  permalink,
  jiraUrl,
  canEdit,
  onEdit,
  onDelete,
}: {
  /** The comment's absolute permalink (`…/issues/<n>?comment=<id>`). */
  permalink: string;
  /** The comment in Jira, when it is there. */
  jiraUrl: string | null;
  canEdit: boolean;
  onEdit: () => void;
  onDelete: () => void;
}) {
  const t = useTranslations("issues");
  const tCommon = useTranslations("common");

  async function copyLink() {
    try {
      await navigator.clipboard.writeText(permalink);
      toast.success(t("commentLinkCopied"));
    } catch {
      toast.error(tCommon("copyFailed"));
    }
  }

  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        render={
          <Button
            variant="ghost"
            size="icon-xs"
            aria-label={t("commentActions")}
            className="text-muted-foreground hover:text-foreground"
          />
        }
      >
        <Ellipsis className="size-4" />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end">
        <DropdownMenuItem onClick={copyLink}>
          <LinkIcon />
          {t("commentCopyLink")}
        </DropdownMenuItem>
        {canEdit ? (
          <DropdownMenuItem onClick={onEdit}>
            <Pencil />
            {t("commentEdit")}
          </DropdownMenuItem>
        ) : null}
        {jiraUrl ? (
          <DropdownMenuItem
            render={
              <a href={jiraUrl} target="_blank" rel="noreferrer noopener" />
            }
          >
            <ExternalLink />
            {t("commentOpenInJira")}
          </DropdownMenuItem>
        ) : null}
        {canEdit ? (
          <>
            <DropdownMenuSeparator />
            <DropdownMenuItem variant="destructive" onClick={onDelete}>
              <Trash />
              {t("commentDelete")}
            </DropdownMenuItem>
          </>
        ) : null}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

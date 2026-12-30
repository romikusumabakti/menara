import {
  Ellipsis,
  LinkHorizontal,
  Pencil,
  RotateCcwClock,
  Trash,
} from "lucide-react";
import { useState, useTransition } from "react";
import { toast } from "sonner";
import { useTranslations } from "use-intl";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { TooltipHint } from "@/components/ui/tooltip";
import { Link, useRouter } from "@/i18n/navigation";
import { deleteDocument } from "@/web/api/knowledge";
import { AskAboutThisItem } from "@/web/components/assistant/ask-about-this";
import type { PageSubject } from "@/web/components/assistant/page-subject";

export function DocumentActions({
  documentId,
  slug,
  canWrite,
  canDelete,
  subject,
}: {
  documentId: string;
  slug: string;
  canWrite: boolean;
  canDelete: boolean;
  /** The document, as the assistant names it. */
  subject: PageSubject;
}) {
  const t = useTranslations("knowledge");
  const tCommon = useTranslations("common");
  const router = useRouter();
  const [isPending, startTransition] = useTransition();
  const [confirmOpen, setConfirmOpen] = useState(false);

  async function copyLink() {
    try {
      await navigator.clipboard.writeText(window.location.href);
      toast.success(t("linkCopied"));
    } catch {
      toast.error(tCommon("errorGeneric"));
    }
  }

  function onDelete() {
    startTransition(async () => {
      const res = await deleteDocument(documentId);
      if (!res.success) {
        toast.error(res.message ?? tCommon("errorGeneric"));
        return;
      }
      toast.success(t("deleted"));
      router.push("/knowledge");
    });
  }

  return (
    <div className="flex items-center gap-2">
      {canWrite && (
        <>
          <Button
            nativeButton={false}
            render={<Link href={`/knowledge/${slug}/history`} />}
            variant="outline"
            size="sm"
          >
            <RotateCcwClock className="size-4" />
            {t("history")}
          </Button>
          <Button
            nativeButton={false}
            render={<Link href={`/knowledge/${slug}/edit`} />}
            size="sm"
          >
            <Pencil className="size-4" />
            {tCommon("edit")}
          </Button>
        </>
      )}

      <DropdownMenu>
        <TooltipHint label={tCommon("more")}>
          <DropdownMenuTrigger
            render={
              <Button
                variant="ghost"
                size="icon-sm"
                aria-label={tCommon("more")}
              />
            }
          >
            <Ellipsis className="size-4" />
          </DropdownMenuTrigger>
        </TooltipHint>
        <DropdownMenuContent align="end">
          <DropdownMenuItem onClick={copyLink}>
            <LinkHorizontal className="size-4" />
            {t("copyLink")}
          </DropdownMenuItem>
          <AskAboutThisItem subject={subject} />
          {canDelete && (
            <>
              <DropdownMenuSeparator />
              <DropdownMenuItem
                variant="destructive"
                onClick={() => setConfirmOpen(true)}
              >
                <Trash className="size-4" />
                {tCommon("delete")}
              </DropdownMenuItem>
            </>
          )}
        </DropdownMenuContent>
      </DropdownMenu>

      <AlertDialog open={confirmOpen} onOpenChange={setConfirmOpen}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{t("deleteConfirmTitle")}</AlertDialogTitle>
            <AlertDialogDescription>
              {t("deleteConfirmBody")}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={isPending}>
              {tCommon("cancel")}
            </AlertDialogCancel>
            <AlertDialogAction onClick={onDelete} disabled={isPending}>
              {tCommon("delete")}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}

import { useInfiniteQuery, useQuery } from "@tanstack/react-query";
import { RotateCcwClock } from "lucide-react";
import * as React from "react";
import { toast } from "sonner";
import { useFormatter, useTranslations } from "use-intl";
import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
} from "@/components/ui/sheet";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import {
  dbHistoryKey,
  deleteSavedQuery,
  listDbHistory,
  type SavedQuery,
  savedQueriesQuery,
  updateSavedQuery,
} from "@/web/api/db-client";
import { failureOf, useDbClientErrorText } from "./use-db-client-error-text";

// The SQL tab's side sheet: the caller's own runs on this database (newest
// first, private) to insert at the cursor, and the project's saved queries
// (the caller's own and the shared ones) to open in the editor. Only the
// author updates a saved query; the author or an org admin deletes one (the
// server decides and says so in `canEdit` / `canDelete`).

type Target = { environmentId: string; database: string };

export function SqlLibrary({
  open,
  onOpenChange,
  target,
  editorText,
  editorDirty,
  onInsert,
  onOpen,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  target: Target;
  editorText: string;
  // The editor holds text not run, opened or saved since: Open asks first.
  editorDirty: boolean;
  onInsert: (text: string) => void;
  onOpen: (text: string) => void;
}) {
  const t = useTranslations("databases.sql");
  const [tab, setTab] = React.useState<"history" | "saved">("history");
  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetContent className="w-full gap-0 sm:max-w-md">
        <SheetHeader className="pe-12">
          <SheetTitle>{t("library")}</SheetTitle>
          <SheetDescription>
            {t("libraryDescription", { database: target.database })}
          </SheetDescription>
        </SheetHeader>
        <Tabs
          value={tab}
          onValueChange={(next) => setTab(next as "history" | "saved")}
          className="flex min-h-0 flex-1 flex-col gap-3 px-4 pb-4"
        >
          <TabsList className="w-full shrink-0">
            <TabsTrigger value="history">{t("history")}</TabsTrigger>
            <TabsTrigger value="saved">{t("saved")}</TabsTrigger>
          </TabsList>
          <TabsContent
            value="history"
            className="flex min-h-0 flex-1 flex-col gap-2 overflow-y-auto"
          >
            {open ? <HistoryList target={target} onInsert={onInsert} /> : null}
          </TabsContent>
          <TabsContent
            value="saved"
            className="flex min-h-0 flex-1 flex-col gap-2 overflow-y-auto"
          >
            {open ? (
              <SavedList
                target={target}
                editorText={editorText}
                editorDirty={editorDirty}
                onOpen={onOpen}
              />
            ) : null}
          </TabsContent>
        </Tabs>
      </SheetContent>
    </Sheet>
  );
}

function HistoryList({
  target,
  onInsert,
}: {
  target: Target;
  onInsert: (text: string) => void;
}) {
  const t = useTranslations("databases.sql");
  const format = useFormatter();
  const errorText = useDbClientErrorText();
  // Under the run's history key: a run refreshes it (web/api/db-client).
  const history = useInfiniteQuery({
    queryKey: [...dbHistoryKey(target), "pages"],
    queryFn: ({ pageParam }) => listDbHistory(target, pageParam),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (last) => last.nextBefore ?? undefined,
  });
  if (history.isPending) {
    return <p className="text-sm text-muted-foreground">{t("loading")}</p>;
  }
  if (history.isError) {
    return (
      <p role="alert" className="text-sm text-destructive">
        {errorText(failureOf(history.error))}
      </p>
    );
  }
  const entries = history.data.pages.flatMap((page) => page.entries);
  if (entries.length === 0) {
    return (
      <p className="flex items-center gap-2 text-sm text-muted-foreground">
        <RotateCcwClock className="size-4" />
        {t("noHistory")}
      </p>
    );
  }
  return (
    <>
      <ul className="flex flex-col gap-2">
        {entries.map((entry) => (
          <li
            key={entry.id}
            className="flex flex-col gap-1.5 rounded-lg border p-2.5"
          >
            <pre className="line-clamp-4 font-mono text-xs whitespace-pre-wrap break-all">
              {entry.text}
            </pre>
            <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
              <Badge
                variant={entry.outcome === "ok" ? "secondary" : "destructive"}
              >
                {t("outcome", { outcome: entry.outcome })}
              </Badge>
              <span>
                {format.dateTime(new Date(entry.createdAt), {
                  dateStyle: "medium",
                  timeStyle: "short",
                })}
              </span>
              <span className="tabular-nums">
                {t("duration", { ms: entry.durationMs })}
              </span>
              {entry.textTruncated ? <span>{t("historyCut")}</span> : null}
              <Button
                type="button"
                variant="outline"
                size="xs"
                className="ms-auto"
                onClick={() => onInsert(entry.text)}
              >
                {t("insert")}
              </Button>
            </div>
          </li>
        ))}
      </ul>
      {history.hasNextPage ? (
        <Button
          type="button"
          variant="ghost"
          size="sm"
          disabled={history.isFetchingNextPage}
          onClick={() => void history.fetchNextPage()}
        >
          {t("loadOlder")}
        </Button>
      ) : null}
    </>
  );
}

function SavedList({
  target,
  editorText,
  editorDirty,
  onOpen,
}: {
  target: Target;
  editorText: string;
  editorDirty: boolean;
  onOpen: (text: string) => void;
}) {
  const t = useTranslations("databases.sql");
  const tCommon = useTranslations("common");
  const errorText = useDbClientErrorText();
  const saved = useQuery(savedQueriesQuery(target.environmentId));
  // An action waiting for the user's yes: deleting a query, opening one over
  // unsaved editor text, replacing a shared query's text.
  const [pending, setPending] = React.useState<{
    action: "delete" | "open" | "replace";
    query: SavedQuery;
  } | null>(null);

  if (saved.isPending) {
    return <p className="text-sm text-muted-foreground">{t("loading")}</p>;
  }
  if (saved.isError) {
    return (
      <p role="alert" className="text-sm text-destructive">
        {errorText(failureOf(saved.error))}
      </p>
    );
  }
  // Saved for this database, or for whichever database is open.
  const queries = saved.data.filter(
    (query) => query.database === null || query.database === target.database
  );
  if (queries.length === 0) {
    return <p className="text-sm text-muted-foreground">{t("noSaved")}</p>;
  }

  async function replaceText(query: SavedQuery) {
    try {
      await updateSavedQuery(query.id, { text: editorText });
      toast.success(t("savedUpdated", { name: query.name }));
    } catch (error) {
      toast.error(errorText(failureOf(error)));
    }
  }

  async function remove(query: SavedQuery) {
    try {
      await deleteSavedQuery(query.id);
      toast.success(t("savedDeleted", { name: query.name }));
    } catch (error) {
      toast.error(errorText(failureOf(error)));
    }
  }

  return (
    <>
      <ul className="flex flex-col gap-2">
        {queries.map((query) => (
          <li
            key={query.id}
            className="flex flex-col gap-1.5 rounded-lg border p-2.5"
          >
            <div className="flex items-center gap-2">
              <span className="min-w-0 truncate text-sm font-medium">
                {query.name}
              </span>
              {query.shared ? (
                <Badge variant="outline">{t("sharedBadge")}</Badge>
              ) : null}
            </div>
            <pre className="line-clamp-3 font-mono text-xs whitespace-pre-wrap break-all text-muted-foreground">
              {query.text}
            </pre>
            <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
              {!query.mine && query.authorName ? (
                <span>{t("savedBy", { name: query.authorName })}</span>
              ) : null}
              <span className="ms-auto flex gap-1">
                {query.canDelete ? (
                  <Button
                    type="button"
                    variant="ghost"
                    size="xs"
                    onClick={() => setPending({ action: "delete", query })}
                  >
                    {tCommon("delete")}
                  </Button>
                ) : null}
                {query.canEdit ? (
                  <Button
                    type="button"
                    variant="ghost"
                    size="xs"
                    disabled={editorText.trim() === ""}
                    onClick={() =>
                      query.shared
                        ? setPending({ action: "replace", query })
                        : void replaceText(query)
                    }
                  >
                    {t("savedReplace")}
                  </Button>
                ) : null}
                <Button
                  type="button"
                  variant="outline"
                  size="xs"
                  onClick={() =>
                    editorDirty
                      ? setPending({ action: "open", query })
                      : onOpen(query.text)
                  }
                >
                  {t("open")}
                </Button>
              </span>
            </div>
          </li>
        ))}
      </ul>
      <AlertDialog
        open={pending !== null}
        onOpenChange={(next) => {
          if (!next) setPending(null);
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>
              {pending?.action === "delete"
                ? t("savedDeleteTitle")
                : pending?.action === "open"
                  ? t("openOverTitle")
                  : t("replaceSharedTitle")}
            </AlertDialogTitle>
            <AlertDialogDescription>
              {pending?.action === "delete"
                ? t("savedDeleteDescription", { name: pending.query.name })
                : pending?.action === "open"
                  ? t("openOverDescription", { name: pending.query.name })
                  : t("replaceSharedDescription", {
                      name: pending?.query.name ?? "",
                    })}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>{tCommon("cancel")}</AlertDialogCancel>
            <Button
              type="button"
              variant={pending?.action === "delete" ? "destructive" : "default"}
              onClick={() => {
                const current = pending;
                setPending(null);
                if (!current) return;
                if (current.action === "delete") void remove(current.query);
                else if (current.action === "open") onOpen(current.query.text);
                else void replaceText(current.query);
              }}
            >
              {pending?.action === "delete" ? tCommon("delete") : t("replace")}
            </Button>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
}

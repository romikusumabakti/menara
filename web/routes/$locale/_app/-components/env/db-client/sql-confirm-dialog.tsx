import { useState } from "react";
import { useTranslations } from "use-intl";
import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { Field, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";

/**
 * The typed confirm (spec Goal 4): the statements a dbClientConfirmRequired
 * refusal listed (by number, with their text from the editor's script), and
 * the run goes again only once the input is exactly the database's name.
 * The server checks the name again.
 */
export function SqlConfirmDialog({
  database,
  statements,
  onConfirm,
  onCancel,
  returnFocusTo,
  description,
  confirmText,
}: {
  database: string;
  statements: { index: number; text: string }[] | null;
  onConfirm: (typed: string) => void;
  onCancel: () => void;
  // Where the focus goes when the dialog closes (the editor).
  returnFocusTo?: () => HTMLElement | null;
  // The Data tab's wording (applying grid edits instead of a script).
  description?: string;
  confirmText?: string;
}) {
  const t = useTranslations("databases.sql");
  const tCommon = useTranslations("common");
  const [typed, setTyped] = useState("");
  const open = statements !== null;
  const matches = typed === database;

  return (
    <AlertDialog
      open={open}
      onOpenChange={(next) => {
        if (!next) {
          setTyped("");
          onCancel();
        }
      }}
    >
      <AlertDialogContent
        className="sm:max-w-lg"
        finalFocus={() => returnFocusTo?.() ?? true}
      >
        <AlertDialogHeader>
          <AlertDialogTitle>{t("confirmTitle")}</AlertDialogTitle>
          <AlertDialogDescription>
            {description ??
              t("confirmDescription", {
                count: statements?.length ?? 0,
                database,
              })}
          </AlertDialogDescription>
        </AlertDialogHeader>
        <ol className="flex max-h-60 flex-col gap-2 overflow-y-auto text-sm">
          {(statements ?? []).map((statement) => (
            <li key={statement.index} className="flex flex-col gap-1">
              <span className="text-xs text-muted-foreground">
                {t("statementNumber", { number: statement.index + 1 })}
              </span>
              <pre className="max-h-24 overflow-auto rounded-md bg-muted px-2.5 py-1.5 font-mono text-xs whitespace-pre-wrap break-all">
                {statement.text}
              </pre>
            </li>
          ))}
        </ol>
        <form
          className="flex flex-col gap-6"
          onSubmit={(e) => {
            e.preventDefault();
            if (!matches) return;
            setTyped("");
            onConfirm(typed);
          }}
        >
          <Field>
            <FieldLabel htmlFor="db-client-confirm">
              {t("confirmLabel", { database })}
            </FieldLabel>
            <Input
              id="db-client-confirm"
              autoFocus
              autoComplete="off"
              autoCorrect="off"
              spellCheck={false}
              className="font-mono"
              value={typed}
              onChange={(e) => setTyped(e.target.value)}
              aria-invalid={typed.length > 0 && !matches}
            />
          </Field>
          <AlertDialogFooter>
            <AlertDialogCancel>{tCommon("cancel")}</AlertDialogCancel>
            <Button type="submit" variant="destructive" disabled={!matches}>
              {confirmText ?? t("confirmRun")}
            </Button>
          </AlertDialogFooter>
        </form>
      </AlertDialogContent>
    </AlertDialog>
  );
}

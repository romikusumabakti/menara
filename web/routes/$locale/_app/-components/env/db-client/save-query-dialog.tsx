import { useState } from "react";
import { toast } from "sonner";
import { useTranslations } from "use-intl";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Field, FieldGroup, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { createSavedQuery } from "@/web/api/db-client";
import { failureOf, useDbClientErrorText } from "./use-db-client-error-text";

/**
 * Saves the editor's text as a named query in the project: private by
 * default, shared with the project on request, and tied to the open
 * database unless the user unticks it (then it is offered on every one).
 */
export function SaveQueryDialog({
  open,
  onOpenChange,
  environmentId,
  database,
  text,
  onSaved,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  environmentId: string;
  database: string;
  text: string;
  onSaved?: () => void;
}) {
  const t = useTranslations("databases.sql");
  const tCommon = useTranslations("common");
  const errorText = useDbClientErrorText();
  const [name, setName] = useState("");
  const [shared, setShared] = useState(false);
  const [thisDatabase, setThisDatabase] = useState(true);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  function close(next: boolean) {
    onOpenChange(next);
    if (!next) {
      setName("");
      setShared(false);
      setThisDatabase(true);
      setError(null);
    }
  }

  async function save() {
    setPending(true);
    setError(null);
    try {
      await createSavedQuery({
        environmentId,
        database: thisDatabase ? database : null,
        name: name.trim(),
        text,
        shared,
      });
      toast.success(t("savedCreated", { name: name.trim() }));
      onSaved?.();
      close(false);
    } catch (failure) {
      setError(errorText(failureOf(failure)));
    } finally {
      setPending(false);
    }
  }

  return (
    <Dialog open={open} onOpenChange={close}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>{t("saveTitle")}</DialogTitle>
          <DialogDescription>{t("saveDescription")}</DialogDescription>
        </DialogHeader>
        <form
          className="flex flex-col gap-4"
          onSubmit={(e) => {
            e.preventDefault();
            if (name.trim()) void save();
          }}
        >
          <FieldGroup>
            <Field>
              <FieldLabel htmlFor="db-client-save-name">
                {t("saveName")}
              </FieldLabel>
              <Input
                id="db-client-save-name"
                autoFocus
                autoComplete="off"
                maxLength={200}
                value={name}
                onChange={(e) => setName(e.target.value)}
              />
            </Field>
            <Field orientation="horizontal">
              <Checkbox
                id="db-client-save-database"
                checked={thisDatabase}
                onCheckedChange={(checked) => setThisDatabase(checked === true)}
              />
              <FieldLabel
                htmlFor="db-client-save-database"
                className="font-normal"
              >
                {t("saveThisDatabase", { database })}
              </FieldLabel>
            </Field>
            <Field orientation="horizontal">
              <Checkbox
                id="db-client-save-shared"
                checked={shared}
                onCheckedChange={(checked) => setShared(checked === true)}
              />
              <FieldLabel
                htmlFor="db-client-save-shared"
                className="font-normal"
              >
                {t("saveShared")}
              </FieldLabel>
            </Field>
          </FieldGroup>
          {error ? (
            <p role="alert" className="text-sm text-destructive">
              {error}
            </p>
          ) : null}
          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              onClick={() => close(false)}
            >
              {tCommon("cancel")}
            </Button>
            <Button type="submit" disabled={pending || name.trim() === ""}>
              {t("save")}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

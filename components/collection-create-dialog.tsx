import { FolderPlus } from "lucide-react";
import { useState, useTransition } from "react";
import { toast } from "sonner";
import { useTranslations } from "use-intl";
import {
  type CollectionVisibility,
  CollectionVisibilityField,
  EVERYONE,
  isVisibilityValid,
  rolesPayload,
} from "@/components/collection-visibility-field";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog";
import { Field, FieldGroup, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { Spinner } from "@/components/ui/spinner";
import { TooltipHint } from "@/components/ui/tooltip";
import { createCollection } from "@/web/api/knowledge";

export function CollectionCreateDialog() {
  const t = useTranslations("knowledge");
  const tCommon = useTranslations("common");
  const [open, setOpen] = useState(false);
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [visibility, setVisibility] = useState<CollectionVisibility>(EVERYONE);
  const [isPending, startTransition] = useTransition();

  function onSubmit() {
    if (!name.trim() || !isVisibilityValid(visibility)) return;
    startTransition(async () => {
      const res = await createCollection({
        name,
        description: description || null,
        visibleToRoles: rolesPayload(visibility),
      });
      if (!res.success) {
        toast.error(res.message ?? tCommon("errorGeneric"));
        return;
      }
      toast.success(t("collectionCreated"));
      setName("");
      setDescription("");
      setVisibility(EVERYONE);
      setOpen(false);
    });
  }

  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <TooltipHint label={t("newCollection")}>
        <DialogTrigger
          render={
            <Button
              size="icon-sm"
              variant="ghost"
              aria-label={t("newCollection")}
            />
          }
        >
          <FolderPlus className="size-4" />
        </DialogTrigger>
      </TooltipHint>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{t("newCollection")}</DialogTitle>
          <DialogDescription>{t("newCollectionHint")}</DialogDescription>
        </DialogHeader>
        <FieldGroup>
          <Field>
            <FieldLabel htmlFor="collection-name">
              {t("collectionName")}
            </FieldLabel>
            <Input
              id="collection-name"
              value={name}
              onChange={(e) => setName(e.target.value)}
              autoFocus
              required
            />
          </Field>
          <Field>
            <FieldLabel htmlFor="collection-desc">
              {t("collectionDescription")}
            </FieldLabel>
            <Input
              id="collection-desc"
              value={description}
              onChange={(e) => setDescription(e.target.value)}
            />
          </Field>
          <CollectionVisibilityField
            idPrefix="collection-visibility"
            value={visibility}
            onChange={setVisibility}
          />
        </FieldGroup>
        <DialogFooter>
          <Button
            variant="ghost"
            onClick={() => setOpen(false)}
            disabled={isPending}
          >
            {tCommon("cancel")}
          </Button>
          <Button
            onClick={onSubmit}
            disabled={
              !name.trim() || !isVisibilityValid(visibility) || isPending
            }
          >
            {isPending && <Spinner aria-hidden />}
            {tCommon("save")}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

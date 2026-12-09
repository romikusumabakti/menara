import { LoaderCircle } from "lucide-react";
import { useState, useTransition } from "react";
import { toast } from "sonner";
import { useTranslations } from "use-intl";
import {
  CollectionVisibilityField,
  isVisibilityValid,
  rolesPayload,
  visibilityOf,
} from "@/components/collection-visibility-field";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Field, FieldGroup, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { updateCollection } from "@/web/api/knowledge";

// Edits a collection's name and visibility. Mount it per edit (`key` by
// collection id) so the fields start from the current values; `onClose` fires after a save or a dismiss.
export function CollectionRenameDialog({
  collection,
  onClose,
}: {
  collection: { id: string; name: string; visibleToRoles: string[] };
  onClose: () => void;
}) {
  const t = useTranslations("knowledge");
  const tCommon = useTranslations("common");
  const [name, setName] = useState(collection.name);
  const [visibility, setVisibility] = useState(
    visibilityOf(collection.visibleToRoles)
  );
  const [isPending, startTransition] = useTransition();
  const roles = rolesPayload(visibility);
  const changed =
    name !== collection.name ||
    roles.join() !==
      rolesPayload(visibilityOf(collection.visibleToRoles)).join();
  const canSave =
    name.trim().length > 0 && isVisibilityValid(visibility) && changed;

  function onSubmit() {
    if (!canSave) return;
    startTransition(async () => {
      const res = await updateCollection(collection.id, {
        name,
        visibleToRoles: roles,
      });
      if (!res.success) {
        toast.error(res.message ?? tCommon("errorGeneric"));
        return;
      }
      toast.success(t("collectionUpdated"));
      onClose();
    });
  }

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent>
        <form
          onSubmit={(e) => {
            e.preventDefault();
            onSubmit();
          }}
          className="flex flex-col gap-4"
        >
          <DialogHeader>
            <DialogTitle>{t("editCollection")}</DialogTitle>
          </DialogHeader>
          <FieldGroup>
            <Field>
              <FieldLabel htmlFor="collection-rename-name">
                {t("collectionName")}
              </FieldLabel>
              <Input
                id="collection-rename-name"
                value={name}
                onChange={(e) => setName(e.target.value)}
                autoFocus
                required
              />
            </Field>
            <CollectionVisibilityField
              idPrefix="collection-edit-visibility"
              value={visibility}
              onChange={setVisibility}
            />
          </FieldGroup>
          <DialogFooter>
            <Button
              type="button"
              variant="ghost"
              onClick={onClose}
              disabled={isPending}
            >
              {tCommon("cancel")}
            </Button>
            <Button type="submit" disabled={!canSave || isPending}>
              {isPending && <LoaderCircle className="size-4 animate-spin" />}
              {tCommon("save")}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

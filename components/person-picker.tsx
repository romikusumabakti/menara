import { Combobox as ComboboxPrimitive } from "@base-ui/react/combobox";
import { type ReactNode, useId, useMemo } from "react";
import { useTranslations } from "use-intl";
import {
  CELL_TRIGGER,
  COMPACT_TRIGGER,
  type PickerTrigger,
  type PickerVariant,
} from "@/components/compact-trigger";
import { Button } from "@/components/ui/button";
import {
  Combobox,
  ComboboxContent,
  ComboboxEmpty,
  ComboboxInput,
  ComboboxItem,
  ComboboxList,
  ComboboxTrigger,
} from "@/components/ui/combobox";
import { UserAvatar } from "@/components/user/user-avatar";
import { cn } from "@/lib/utils";

export type Person = {
  id: string;
  name: string;
  image: string | null;
  email?: string | null;
  status?: { emoji: string | null; text: string | null } | null;
  banned?: boolean;
  /** Listed but not to be picked, with this under the name (not the email). */
  disabledReason?: ReactNode;
};

// UserAvatar's optional email is `string | undefined`, not nullable.
const avatarUser = ({ id, name, image }: Person) => ({ id, name, image });

// The combobox value in action mode: matches no item, so every pick (the same
// person twice included) is a change that reaches `onChange`.
const NO_SELECTION = "";

/**
 * Searchable single-person picker (name or email). `null` means "nobody"; it
 * is only offered, as the first item, when `noneLabel` is set.
 *
 * With `actionLabel` instead of `value` it is an action menu (e.g. bulk "Set
 * assignee"): the trigger always shows the label and nothing stays selected.
 */
export function PersonPicker({
  people,
  value,
  actionLabel,
  onChange,
  noneLabel,
  placeholder,
  variant = "default",
  id,
  "aria-label": ariaLabel,
  "aria-invalid": ariaInvalid,
  disabled,
  className,
  trigger,
  firstNameOnly = false,
  searchPlaceholder,
}: (
  | { value: string | null; actionLabel?: undefined }
  | { actionLabel: string; value?: undefined }
) & {
  people: readonly Person[];
  onChange: (id: string | null) => void;
  noneLabel?: string;
  placeholder?: string;
  variant?: PickerVariant;
  id?: string;
  "aria-label"?: string;
  "aria-invalid"?: boolean;
  disabled?: boolean;
  className?: string;
  /** A caller-drawn trigger (issue property chips); replaces the button. */
  trigger?: PickerTrigger;
  /**
   * The trigger shows the avatar and first name only, no status emoji, with
   * the full name as its title (narrow table cells).
   */
  firstNameOnly?: boolean;
  /** Where people come without their email, which cannot be searched then. */
  searchPlaceholder?: string;
}) {
  const t = useTranslations("personPicker");
  const tp = useTranslations("people");
  const listId = useId();
  const byId = useMemo(() => new Map(people.map((p) => [p.id, p])), [people]);
  const items = useMemo<(string | null)[]>(
    () => [
      ...(noneLabel === undefined ? [] : [null]),
      ...people.map((p) => p.id),
    ],
    [people, noneLabel]
  );
  // Both inline looks: ghost button, wide popup.
  const compact = variant !== "default";

  // Full name (and the deactivated marker) for the first-name-only trigger.
  const titleFor = (p: Person) =>
    `${p.name}${p.banned ? ` (${tp("deactivated")})` : ""}`;

  function triggerContent() {
    if (actionLabel !== undefined) return actionLabel;
    if (value === null || value === undefined) {
      return noneLabel !== undefined ? (
        <span className="truncate">{noneLabel}</span>
      ) : (
        <span className="truncate text-muted-foreground">{placeholder}</span>
      );
    }
    const person = byId.get(value);
    // A value outside the list (e.g. a user since removed from the project).
    if (!person) return <span className="truncate">—</span>;
    if (firstNameOnly) {
      return (
        <span className="flex min-w-0 items-center gap-1.5">
          <UserAvatar user={avatarUser(person)} size="xs" />
          <span className="truncate">
            {person.name.trim().split(/\s+/)[0] || person.name.trim() || "—"}
            {person.banned ? ` (${tp("deactivated")})` : ""}
          </span>
        </span>
      );
    }
    return (
      <span className="flex min-w-0 items-center gap-1.5">
        <UserAvatar user={avatarUser(person)} size="xs" />
        <span className="truncate">
          {person.name}
          {person.banned ? ` (${tp("deactivated")})` : ""}
        </span>
        {person.status?.emoji ? (
          <span title={person.status.text ?? undefined}>
            {person.status.emoji}
          </span>
        ) : null}
      </span>
    );
  }

  return (
    <Combobox
      autoHighlight
      items={items}
      value={actionLabel === undefined ? value : NO_SELECTION}
      onValueChange={(next) => onChange(next)}
      itemToStringLabel={(item: string | null) => {
        if (item === null) return noneLabel ?? "";
        const p = byId.get(item);
        return p ? `${p.name} ${p.email ?? ""}` : "";
      }}
    >
      {trigger ? (
        <ComboboxPrimitive.Trigger render={trigger.render} disabled={disabled}>
          {trigger.content}
        </ComboboxPrimitive.Trigger>
      ) : (
        <ComboboxTrigger
          render={
            <Button
              variant={compact ? "ghost" : "outline"}
              size={actionLabel !== undefined ? "sm" : undefined}
              className={
                actionLabel !== undefined
                  ? className
                  : compact
                    ? cn(
                        variant === "cell" ? CELL_TRIGGER : COMPACT_TRIGGER,
                        className
                      )
                    : cn("w-full justify-between font-normal", className)
              }
              id={id}
              aria-label={ariaLabel}
              aria-invalid={ariaInvalid}
              disabled={disabled}
              title={
                firstNameOnly && value != null && byId.has(value)
                  ? titleFor(byId.get(value) as Person)
                  : undefined
              }
            />
          }
        >
          {triggerContent()}
        </ComboboxTrigger>
      )}
      <ComboboxContent
        className={
          compact || trigger || actionLabel !== undefined ? "w-72" : undefined
        }
      >
        <ComboboxInput
          showTrigger={false}
          placeholder={searchPlaceholder ?? t("search")}
        />
        <ComboboxEmpty>{t("empty")}</ComboboxEmpty>
        <ComboboxList>
          {(item: string | null) => {
            if (item === null) {
              return (
                <ComboboxItem key="none" value={null}>
                  {noneLabel}
                </ComboboxItem>
              );
            }
            const p = byId.get(item);
            if (!p) return null;
            if (p.disabledReason) {
              const nameId = `${listId}-${p.id}-name`;
              const reasonId = `${listId}-${p.id}-reason`;
              return (
                <ComboboxItem
                  key={p.id}
                  value={p.id}
                  disabled
                  aria-labelledby={nameId}
                  aria-describedby={reasonId}
                  // Only the person is dimmed: the reason is there to be read.
                  className="data-disabled:opacity-100"
                >
                  <UserAvatar
                    user={avatarUser(p)}
                    size="xs"
                    className="opacity-50"
                  />
                  <span className="flex min-w-0 flex-col">
                    <span id={nameId} className="truncate opacity-50">
                      {p.name}
                    </span>
                    <span
                      id={reasonId}
                      className="text-xs text-muted-foreground"
                    >
                      {p.disabledReason}
                    </span>
                  </span>
                </ComboboxItem>
              );
            }
            return (
              <ComboboxItem key={p.id} value={p.id}>
                <UserAvatar user={avatarUser(p)} size="xs" />
                <span className="flex min-w-0 flex-col">
                  <span className="truncate">
                    {p.name}
                    {p.status?.emoji ? ` ${p.status.emoji}` : ""}
                    {p.banned ? ` (${tp("deactivated")})` : ""}
                  </span>
                  {p.email ? (
                    <span className="truncate text-xs text-muted-foreground">
                      {p.email}
                    </span>
                  ) : null}
                </span>
              </ComboboxItem>
            );
          }}
        </ComboboxList>
      </ComboboxContent>
    </Combobox>
  );
}

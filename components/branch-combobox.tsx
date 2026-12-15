import { useQuery } from "@tanstack/react-query";
import { TriangleExclamationPoint } from "lucide-react";
import { type ReactNode, useEffect, useId, useRef, useState } from "react";
import { useTranslations } from "use-intl";
import { Button } from "@/components/ui/button";
import {
  Combobox,
  ComboboxChip,
  ComboboxChips,
  ComboboxChipsInput,
  ComboboxContent,
  ComboboxEmpty,
  ComboboxInput,
  ComboboxItem,
  ComboboxList,
  ComboboxTrigger,
  ComboboxValue,
  useComboboxAnchor,
} from "@/components/ui/combobox";
import { Input } from "@/components/ui/input";
import { Spinner } from "@/components/ui/spinner";
import { cn } from "@/lib/utils";
import { repoBranchesQuery } from "@/web/api/ci-connections";

export type BranchSource = {
  connectionId: string;
  repoFullName: string;
  projectId?: string;
} | null;

type Common = {
  /** The repository to list; `null` while none is known yet. */
  source: BranchSource;
  id?: string;
  invalid?: boolean;
  disabled?: boolean;
  placeholder?: string;
  "aria-label"?: string;
  className?: string;
};

/**
 * The repository's branches, fetched only once the picker was opened or
 * focused for this source (a change of repository waits for the next open).
 */
function useBranches(source: BranchSource) {
  const key = source
    ? `${source.connectionId}\n${source.repoFullName}\n${source.projectId ?? ""}`
    : null;
  const [wantedFor, setWantedFor] = useState<string | null>(null);
  const query = useQuery(
    repoBranchesQuery(source, key !== null && wantedFor === key)
  );
  const branches = query.data?.branches ?? [];

  // Focus moves to the fallback input only in the field whose own open or
  // focus started the request that failed: not on mount with a cached error,
  // and not in other fields that share the query.
  const fallbackRef = useRef<HTMLInputElement>(null);
  const asked = useRef(false);
  const settled = query.fetchStatus === "idle";
  useEffect(() => {
    if (!settled || wantedFor === null) return;
    if (asked.current && query.isError) fallbackRef.current?.focus();
    asked.current = false;
  }, [settled, query.isError, wantedFor]);

  return {
    want: () => {
      if (key === null || wantedFor === key) return;
      asked.current = true;
      setWantedFor(key);
    },
    fallbackRef,
    branches,
    loading: query.isPending,
    failed: query.isError,
    /** A loaded list that does not hold `branch` (deleted or renamed). */
    missing: (branch: string) => query.isSuccess && !branches.includes(branch),
  };
}

/**
 * Picks one branch of a repository. Only a listed branch can be picked; a
 * saved value outside the list stays, marked "not found". When the list
 * cannot be loaded (or no repository is known but a value is), it falls back
 * to a plain text input. `""` means nothing is picked.
 */
export function BranchCombobox({
  source,
  value,
  onChange,
  id,
  invalid,
  disabled,
  placeholder,
  "aria-label": ariaLabel,
  className,
}: Common & { value: string; onChange: (branch: string) => void }) {
  const t = useTranslations("branchCombobox");
  const hintId = useId();
  const list = useBranches(source);

  if (list.failed || (source === null && value !== "")) {
    return (
      <div className={cn("grid gap-1", className)}>
        <Input
          ref={list.fallbackRef}
          id={id}
          className="font-mono"
          value={value}
          onChange={(e) => onChange(e.target.value.trim())}
          placeholder={placeholder}
          aria-label={ariaLabel}
          aria-invalid={invalid}
          aria-describedby={hintId}
          disabled={disabled}
        />
        <Warning id={hintId}>{t("unavailable")}</Warning>
      </div>
    );
  }

  const noRepo = source === null;
  const notFound = value !== "" && list.missing(value);
  return (
    <div className={cn("grid gap-1", className)}>
      <Combobox
        autoHighlight
        items={list.branches}
        value={value === "" ? null : value}
        onValueChange={(next: string | null) => {
          if (next !== null && next !== value) onChange(next);
        }}
        onOpenChange={(open) => {
          if (open) list.want();
        }}
        disabled={disabled || noRepo}
      >
        <ComboboxTrigger
          render={
            <Button
              variant="outline"
              className="h-8 w-full justify-between font-normal"
              id={id}
              aria-label={ariaLabel}
              aria-invalid={invalid}
              aria-describedby={noRepo || notFound ? hintId : undefined}
              disabled={disabled || noRepo}
              onFocus={list.want}
            />
          }
        >
          {value === "" ? (
            <span className="truncate text-muted-foreground">
              {placeholder ?? t("placeholder")}
            </span>
          ) : (
            <span className="flex min-w-0 items-center gap-1.5">
              {notFound ? <WarningIcon /> : null}
              <span className="truncate font-mono">{value}</span>
            </span>
          )}
        </ComboboxTrigger>
        <ComboboxContent>
          <ComboboxInput showTrigger={false} placeholder={t("search")} />
          <BranchListBody loading={list.loading} />
        </ComboboxContent>
      </Combobox>
      {noRepo ? (
        <p id={hintId} className="text-xs text-muted-foreground">
          {t("noRepo")}
        </p>
      ) : notFound ? (
        <Warning id={hintId}>{t("notFound")}</Warning>
      ) : null}
    </div>
  );
}

/**
 * Picks several branches as removable chips, in the order they were picked.
 * Same rules as `BranchCombobox`; the fallback is a comma-separated input.
 */
export function BranchMultiCombobox({
  source,
  value,
  onChange,
  id,
  invalid,
  disabled,
  placeholder,
  "aria-label": ariaLabel,
  className,
}: Common & { value: string[]; onChange: (branches: string[]) => void }) {
  const t = useTranslations("branchCombobox");
  const hintId = useId();
  const anchor = useComboboxAnchor();
  const list = useBranches(source);

  if (list.failed || (source === null && value.length > 0)) {
    return (
      <div className={cn("grid gap-1", className)}>
        <CommaInput
          inputRef={list.fallbackRef}
          id={id}
          value={value}
          onChange={onChange}
          placeholder={placeholder}
          aria-label={ariaLabel}
          aria-invalid={invalid}
          aria-describedby={hintId}
          disabled={disabled}
        />
        <Warning id={hintId}>{t("unavailable")}</Warning>
      </div>
    );
  }

  const noRepo = source === null;
  const anyMissing = value.some(list.missing);
  return (
    <div className={cn("grid gap-1", className)}>
      <Combobox
        multiple
        autoHighlight
        items={list.branches}
        value={value}
        onValueChange={(next: string[]) => onChange(next)}
        onOpenChange={(open) => {
          if (open) list.want();
        }}
        disabled={disabled || noRepo}
      >
        <ComboboxChips
          ref={anchor}
          className="min-h-8 w-full py-1 has-[input:disabled]:cursor-not-allowed has-[input:disabled]:opacity-50"
        >
          <ComboboxValue>
            {(picked: string[]) => (
              <>
                {picked.map((branch) => (
                  <ComboboxChip key={branch} className="font-mono">
                    {list.missing(branch) ? <WarningIcon /> : null}
                    {branch}
                  </ComboboxChip>
                ))}
                <ComboboxChipsInput
                  id={id}
                  placeholder={
                    picked.length > 0
                      ? undefined
                      : (placeholder ?? t("placeholderMultiple"))
                  }
                  aria-label={ariaLabel}
                  aria-invalid={invalid}
                  aria-describedby={noRepo || anyMissing ? hintId : undefined}
                  disabled={disabled || noRepo}
                  onFocus={list.want}
                />
              </>
            )}
          </ComboboxValue>
        </ComboboxChips>
        <ComboboxContent anchor={anchor}>
          <BranchListBody loading={list.loading} />
        </ComboboxContent>
      </Combobox>
      {noRepo ? (
        <p id={hintId} className="text-xs text-muted-foreground">
          {t("noRepo")}
        </p>
      ) : anyMissing ? (
        <Warning id={hintId}>{t("notFound")}</Warning>
      ) : null}
    </div>
  );
}

function BranchListBody({ loading }: { loading: boolean }) {
  const t = useTranslations("branchCombobox");
  return (
    <>
      {loading ? (
        <div className="flex justify-center py-2 text-muted-foreground">
          <Spinner />
        </div>
      ) : (
        <ComboboxEmpty>{t("noMatch")}</ComboboxEmpty>
      )}
      <ComboboxList>
        {(branch: string) => (
          <ComboboxItem key={branch} value={branch} className="font-mono">
            {branch}
          </ComboboxItem>
        )}
      </ComboboxList>
    </>
  );
}

/**
 * The fallback for several branches: one comma-separated input. The typed
 * text is kept while it still parses to `value`, so commas and spaces can be
 * typed; a `value` changed from outside replaces it.
 */
function CommaInput({
  value,
  onChange,
  inputRef,
  ...props
}: Omit<React.ComponentProps<typeof Input>, "value" | "onChange"> & {
  value: string[];
  onChange: (branches: string[]) => void;
  inputRef: React.Ref<HTMLInputElement>;
}) {
  const [draft, setDraft] = useState(() => value.join(", "));
  const shown = sameList(parseBranches(draft), value)
    ? draft
    : value.join(", ");
  return (
    <Input
      {...props}
      ref={inputRef}
      className="font-mono"
      value={shown}
      onChange={(e) => {
        setDraft(e.target.value);
        onChange(parseBranches(e.target.value));
      }}
    />
  );
}

function parseBranches(text: string): string[] {
  return [
    ...new Set(
      text
        .split(",")
        .map((part) => part.trim())
        .filter(Boolean)
    ),
  ];
}

function sameList(a: readonly string[], b: readonly string[]) {
  return a.length === b.length && a.every((item, i) => item === b[i]);
}

function WarningIcon() {
  return (
    <TriangleExclamationPoint
      aria-hidden
      className="size-3.5 shrink-0 text-amber-600 dark:text-amber-500"
    />
  );
}

function Warning({ id, children }: { id: string; children: ReactNode }) {
  return (
    <p
      id={id}
      className="flex items-center gap-1 text-xs text-amber-600 dark:text-amber-500"
    >
      <WarningIcon />
      {children}
    </p>
  );
}

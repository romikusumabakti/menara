import type * as React from "react";

import { cn } from "@/lib/utils";

// A pasted line break becomes one space: a title is a single line.
const flattenLines = (value: string) => value.replace(/\s*[\r\n]+\s*/g, " ");

/**
 * The issue title: a one-row textarea that grows with its content
 * (`field-sizing-content`, Baseline 2026-06-16). Without support it stays one
 * row, like the input it replaces. Newlines are never stored: Enter calls
 * `onEnter`, a pasted line break becomes a space. `[tab-size:1]` only
 * shortens how an imported TAB renders; the stored value is untouched.
 */
export function IssueTitleField({
  value,
  onChange,
  onEnter,
  onBlur,
  placeholder,
  className,
  ref,
  "aria-label": ariaLabel,
}: {
  value: string;
  onChange: (value: string) => void;
  onEnter: () => void;
  onBlur?: (e: React.FocusEvent<HTMLTextAreaElement>) => void;
  placeholder: string;
  "aria-label": string;
  className?: string;
  ref?: React.Ref<HTMLTextAreaElement>;
}) {
  return (
    <textarea
      ref={ref}
      rows={1}
      maxLength={300}
      aria-label={ariaLabel}
      value={value}
      placeholder={placeholder}
      onChange={(e) => onChange(flattenLines(e.target.value))}
      onBlur={onBlur}
      onKeyDown={(e) => {
        if (e.key !== "Enter" || e.nativeEvent.isComposing) return;
        e.preventDefault();
        onEnter();
      }}
      className={cn(
        "block w-full min-w-0 resize-none overflow-hidden rounded-sm bg-transparent break-words outline-none field-sizing-content [tab-size:1] placeholder:text-muted-foreground/70 focus-visible:ring-3 focus-visible:ring-ring/50",
        className
      )}
    />
  );
}

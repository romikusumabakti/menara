import { TriangleExclamationPoint } from "lucide-react";
import type * as React from "react";

/** A refusal or a failed statement in the SQL tab, shown inline. */
export function DbClientAlert({ children }: { children: React.ReactNode }) {
  return (
    <div
      role="alert"
      className="flex items-start gap-2 rounded-md border border-destructive/30 bg-destructive/5 p-3 text-sm text-destructive"
    >
      <TriangleExclamationPoint className="mt-0.5 size-4 shrink-0" />
      <div className="flex min-w-0 flex-col gap-1 break-words">{children}</div>
    </div>
  );
}

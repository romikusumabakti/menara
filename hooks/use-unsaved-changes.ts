import { useEffect } from "react";
import { useNavigationGuard } from "@/components/navigation-guard";
import { warnBeforeUnload } from "@/lib/warn-before-unload";

/**
 * Warn the user before discarding unsaved changes. Covers two exit paths:
 *
 * - Tab close / reload / external links — via `beforeunload`
 *   ({@link warnBeforeUnload}).
 * - In-app navigation (clicking a TanStack Router `<Link>`) — via the app-wide
 *   {@link useNavigationGuard}, which intercepts internal anchor clicks and
 *   asks for confirmation before leaving.
 */
export function useUnsavedChanges(enabled: boolean): void {
  useNavigationGuard(enabled);

  useEffect(() => (enabled ? warnBeforeUnload() : undefined), [enabled]);
}

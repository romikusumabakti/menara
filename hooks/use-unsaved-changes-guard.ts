import { useBlocker } from "@tanstack/react-router";
import { useCallback, useRef } from "react";
import { useTranslations } from "use-intl";
import { useDialog } from "@/components/dialog-provider";

/**
 * Guards a dirty editor against in-app navigation (links, programmatic pushes,
 * browser back/forward) with a "Discard changes?" confirmation, and against
 * closing or reloading the tab with the browser's own prompt.
 *
 * Both exits go through one router blocker, so a back navigation asks once;
 * the blocker owns `beforeunload` (`enableBeforeUnload`), so the page needs no
 * listener of its own. Don't also register the app-wide `useNavigationGuard`.
 *
 * Returns `release`: call it right after a successful save, before navigating
 * on, so the app's own redirect isn't treated as leaving. A failed save never
 * calls it, so the guard stays up.
 */
export function useUnsavedChangesGuard(dirty: boolean): {
  release: () => void;
} {
  const t = useTranslations("knowledge");
  const dialog = useDialog();
  // The dialog context value changes every render; read it (and the other
  // moving parts) through refs so the blocker keeps one stable identity.
  const confirmRef = useRef(dialog.confirm);
  confirmRef.current = dialog.confirm;
  const labels = {
    title: t("discardTitle"),
    description: t("discardBody"),
    confirmText: t("discard"),
    cancelText: t("keepEditing"),
  };
  const labelsRef = useRef(labels);
  labelsRef.current = labels;
  const dirtyRef = useRef(dirty);
  dirtyRef.current = dirty;
  const releasedRef = useRef(false);

  const shouldBlockFn = useCallback(async () => {
    if (releasedRef.current || !dirtyRef.current) return false;
    const discard = await confirmRef.current({
      ...labelsRef.current,
      destructive: true,
    });
    return !discard;
  }, []);
  const enableBeforeUnload = useCallback(
    () => dirtyRef.current && !releasedRef.current,
    []
  );

  useBlocker({ shouldBlockFn, enableBeforeUnload });

  const release = useCallback(() => {
    releasedRef.current = true;
  }, []);
  return { release };
}

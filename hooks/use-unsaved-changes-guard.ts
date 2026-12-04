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
 * While `saving` (a save or delete is in flight) navigation is blocked without
 * a dialog.
 *
 * `readDirty` (optional) recomputes dirtiness at the moment of asking, for
 * forms whose latest edits sit in a debounce (it flushes them first); without
 * it the `dirty` argument decides.
 *
 * After "Stay", focus returns to the element that had it before the dialog.
 *
 * Returns `release`: call it right after a successful save, before navigating
 * on, so the app's own redirect isn't treated as leaving. A failed save never
 * calls it, so the guard stays up.
 */
export function useUnsavedChangesGuard(
  dirty: boolean,
  saving = false,
  readDirty?: () => boolean
): {
  release: () => void;
} {
  const t = useTranslations("unsavedChanges");
  const dialog = useDialog();
  // The dialog context value changes every render; read it (and the other
  // moving parts) through refs so the blocker keeps one stable identity.
  const confirmRef = useRef(dialog.confirm);
  confirmRef.current = dialog.confirm;
  const labels = {
    title: t("title"),
    description: t("description"),
    confirmText: t("leave"),
    cancelText: t("stay"),
  };
  const labelsRef = useRef(labels);
  labelsRef.current = labels;
  const dirtyRef = useRef(dirty);
  dirtyRef.current = dirty;
  const readDirtyRef = useRef(readDirty);
  readDirtyRef.current = readDirty;
  const isDirty = useCallback(
    () => (readDirtyRef.current ? readDirtyRef.current() : dirtyRef.current),
    []
  );
  const savingRef = useRef(saving);
  savingRef.current = saving;
  const releasedRef = useRef(false);
  // Two quick navigations (back pressed twice) share one dialog.
  const askingRef = useRef<Promise<boolean> | null>(null);

  const shouldBlockFn = useCallback(() => {
    if (releasedRef.current || !isDirty()) return Promise.resolve(false);
    // A save or delete in flight decides the exit itself: on success it
    // releases the guard and redirects, on failure the user stays and may
    // navigate again. Asking now would race that redirect.
    if (savingRef.current) return Promise.resolve(true);
    if (askingRef.current) return askingRef.current;
    const before = document.activeElement;
    const asking = confirmRef
      .current({ ...labelsRef.current, destructive: true })
      .then((leave) => {
        if (!leave && before instanceof HTMLElement && before.isConnected) {
          before.focus();
        }
        return !leave;
      })
      .finally(() => {
        askingRef.current = null;
      });
    askingRef.current = asking;
    return asking;
  }, [isDirty]);
  const enableBeforeUnload = useCallback(
    () => !releasedRef.current && isDirty(),
    [isDirty]
  );

  useBlocker({ shouldBlockFn, enableBeforeUnload });

  const release = useCallback(() => {
    releasedRef.current = true;
  }, []);
  return { release };
}

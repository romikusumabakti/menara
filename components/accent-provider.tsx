import * as React from "react";
import { useTranslations } from "use-intl";
import { useTheme } from "@/components/theme-provider";
import { useOptimisticPreference } from "@/hooks/use-optimistic-preference";
import type { AccentColor, BootstrapIcon } from "@/lib/accents";
import { setAccentColor } from "@/web/api/profile";
import { applyDocumentAccent } from "@/web/document-locale";

type AccentContextValue = {
  accent: AccentColor;
  setAccent: (next: AccentColor) => void;
};

const AccentContext = React.createContext<AccentContextValue | null>(null);

/**
 * The signed-in user's accent. `initial` is the stored choice (or the
 * instance accent); changes repaint at once and save in the background. Saves are queued and latest-wins (see
 * hooks/use-optimistic-preference.ts).
 */
export function AccentProvider({
  initial,
  icon,
  children,
}: {
  initial: AccentColor;
  /** The instance favicon (bootstrap `icon`), repainted with the accent. */
  icon: BootstrapIcon;
  children: React.ReactNode;
}) {
  const t = useTranslations("accentSwitcher");
  const [accent, setAccent] = useOptimisticPreference({
    initial,
    save: setAccentColor,
    failedMessage: t("saveFailed"),
  });
  const { resolvedTheme } = useTheme();
  // Paints the shown accent and the favicon for the app theme (not only the
  // OS's): on mount, on a pick, on a rollback, and on a theme change.
  React.useEffect(() => {
    applyDocumentAccent(accent, icon, resolvedTheme);
  }, [accent, icon, resolvedTheme]);
  const value = React.useMemo(
    () => ({ accent, setAccent }),
    [accent, setAccent]
  );
  return (
    <AccentContext.Provider value={value}>{children}</AccentContext.Provider>
  );
}

export function useAccent(): AccentContextValue {
  const ctx = React.useContext(AccentContext);
  if (!ctx) throw new Error("useAccent must be used inside AccentProvider");
  return ctx;
}

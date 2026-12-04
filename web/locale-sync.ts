import { useQueryClient } from "@tanstack/react-query";
import * as React from "react";
import type { Locale } from "@/i18n/locales";
import { setMyLocale } from "@/web/api/profile";
import { ME_QUERY_KEY } from "@/web/query-client";

/**
 * Keeps the user's stored UI language (`users.locale`, which the server
 * writes their pushes in) equal to the app's. Every way of switching the
 * language changes the URL's locale, and the shell remounts under it, so one
 * check in the shell covers both the first load and every switch: when the
 * locale differs from the stored one, send it once. A failed save is not
 * retried until the next load or switch. Never in an impersonation session:
 * the admin's language is not the user's (the server refuses it too).
 */
export function useStoredLocaleSync(
  locale: Locale,
  stored: string | null | undefined,
  impersonated: boolean
): void {
  const queryClient = useQueryClient();
  const sent = React.useRef<string | null>(null);

  React.useEffect(() => {
    if (impersonated || locale === stored || sent.current === locale) return;
    sent.current = locale;
    void setMyLocale(locale)
      .then((result) => {
        if (!result.success) return;
        queryClient.setQueryData(ME_QUERY_KEY, (me: unknown) =>
          me && typeof me === "object" && "user" in me && me.user
            ? { ...me, user: { ...me.user, locale } }
            : me
        );
      })
      .catch(() => {});
  }, [locale, stored, impersonated, queryClient]);
}

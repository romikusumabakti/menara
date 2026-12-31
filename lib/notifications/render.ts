import { hasLocale } from "use-intl/core";
import { failingChecksText } from "@/components/health-check-label";
import { defaultLocale, type Locale, locales } from "@/i18n/locales";
import type { Notification } from "@/lib/db/schema";
import type { HealthCheck } from "@/lib/health/types";
import { getTranslatorFor } from "@/server/i18n";

/**
 * The locale a push is written in: the recipient's stored UI language, else
 * the instance default.
 */
export function pushLocale(stored: string | null | undefined): Locale {
  return hasLocale(locales, stored) ? stored : defaultLocale;
}

/**
 * A row's push text in `locale`, from the same `notifications.*` messages
 * the bell renders: a finished run that carries its kind gets the short
 * title and its description as the body, a shared chat has its title there;
 * every other row is one sentence. A kind the catalog has no sentence for yet
 * gets the generic "Notifications".
 */
export async function renderPush(
  n: Pick<Notification, "type" | "data">,
  locale: string | null | undefined
): Promise<{ title: string; body: string }> {
  const { t, has } = await getTranslatorFor(
    pushLocale(locale),
    "notifications"
  );
  // The sentences interpolate scalars only; `failing` is worded separately.
  const data = n.data as Record<string, string | number>;
  if (
    (n.type === "run_failed" || n.type === "run_succeeded") &&
    data.kind !== undefined
  ) {
    return {
      title: t(`${n.type}_title`, data),
      body: String(data.description ?? ""),
    };
  }
  if (n.type === "environment_down") {
    const { t: tAll } = await getTranslatorFor(pushLocale(locale));
    return {
      title: t(n.type, data),
      body: failingChecksText(
        (n.data as { failing?: HealthCheck[] }).failing ?? [],
        tAll
      ),
    };
  }
  if (n.type === "chat_shared") {
    const { t: tAll } = await getTranslatorFor(pushLocale(locale));
    return {
      title: t(n.type, data),
      body: String(data.title || tAll("assistant.untitled")),
    };
  }
  return { title: has(n.type) ? t(n.type, data) : t("title"), body: "" };
}

/**
 * The push that stands for several rows of one bulk issue action, in
 * `locale`: "3 issues assigned to you", "12 issues changed status".
 */
export async function renderSummaryPush(
  type: "issue_assigned" | "issue_status_changed",
  count: number,
  locale: string | null | undefined
): Promise<{ title: string; body: string }> {
  const { t } = await getTranslatorFor(pushLocale(locale), "notifications");
  return { title: t(`push_summary_${type}`, { count }), body: "" };
}

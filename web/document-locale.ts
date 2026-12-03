import { isRtlLocale, type Locale } from "@/i18n/locales";
import {
  type AccentColor,
  type BootstrapIcon,
  brandIconSrc,
  type IconScheme,
} from "@/lib/accents";

/**
 * Point <html> at the locale being read: `lang` for screen readers and
 * hyphenation, `dir` for the layout direction (and, via styles.css, the
 * Arabic font). Under Next the server rendered both into the document; the SPA
 * sets them whenever the locale changes, so a switch needs no reload.
 */
export function applyDocumentLocale(locale: Locale): void {
  document.documentElement.lang = locale;
  document.documentElement.dir = isRtlLocale(locale) ? "rtl" : "ltr";
}

/**
 * Paint the page and the favicon in `accent`: `data-accent` on <html> selects
 * the palette in web/styles.css. `icon` is the instance favicon from
 * /api/bootstrap: the built-in mark is rendered per accent by
 * server/routes/brand.ts for the app theme `scheme`; an uploaded logo is shown
 * as uploaded (its dark variant under a dark theme).
 */
export function applyDocumentAccent(
  accent: AccentColor,
  icon: BootstrapIcon,
  scheme: IconScheme
): void {
  document.documentElement.dataset.accent = accent;
  for (const link of document.querySelectorAll<HTMLLinkElement>(
    'link[rel="icon"]'
  )) {
    link.href = brandIconSrc(icon, accent, scheme);
    link.type = icon.type;
  }
}

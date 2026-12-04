import { ApiError } from "@/web/api/client";

type ErrorsTranslator = ((
  key: string,
  values?: Record<string, string | number>
) => string) & { has: (key: string) => boolean };

/**
 * The words for a Proxmox refusal or stored sync error, from its code. The
 * server's message is only an English fallback for a code the catalog lacks.
 */
export function proxmoxErrorText(
  t: ErrorsTranslator,
  code: string | null | undefined,
  params?: Record<string, string | number> | null,
  fallback?: string
): string {
  if (code && t.has(code)) return t(code, params ?? undefined);
  return fallback ?? code ?? "";
}

export function apiErrorText(t: ErrorsTranslator, error: unknown): string {
  if (error instanceof ApiError) {
    return proxmoxErrorText(t, error.code, error.params, error.message);
  }
  return error instanceof Error ? error.message : String(error);
}

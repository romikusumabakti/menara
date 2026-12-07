import * as React from "react";
import { useTranslations } from "use-intl";
import { ApiError } from "@/web/api/client";
import { useTeardownErrorText } from "../use-teardown-error-text";

// The DB client's refusals and statement failures arrive coded (`code` +
// `params`, the error contract); this words them from the catalog. A code
// the catalog doesn't know falls back to the server's message, else a
// generic line.

export type DbClientFailure = {
  code?: string;
  params?: Record<string, string | number>;
  message?: string;
};

/** The codes the environment's Database settings fix (turning a login on). */
export const SETTINGS_FIXABLE = new Set([
  "dbClientDisabled",
  "dbClientReadOnlyLoginMissing",
  "dbClientDataLoginMissing",
  "dbClientLoginMissing",
]);

export function failureOf(error: unknown): DbClientFailure {
  if (error instanceof ApiError) {
    return { code: error.code, params: error.params, message: error.message };
  }
  return { message: error instanceof Error ? error.message : undefined };
}

export function useDbClientErrorText() {
  const t = useTranslations("actionErrors");
  const tSql = useTranslations("databases.sql");
  const teardownText = useTeardownErrorText();
  return React.useCallback(
    (failure: DbClientFailure): string => {
      const { code } = failure;
      if (code === "teardownRunning") return teardownText(code);
      if (code && t.has(code as never)) {
        return t(code as never, failure.params as never);
      }
      return failure.message || tSql("failed");
    },
    [t, tSql, teardownText]
  );
}

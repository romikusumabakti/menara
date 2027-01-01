import type * as React from "react";
import { ApiError } from "@/web/api/client";

/** The server's limit for a message (server/services/chat.ts). */
export const MAX_CHARS = 20_000;

/** Nothing but blank lines, which the editor writes as `&nbsp;`. */
export const isBlank = (text: string) =>
  text.replace(/&nbsp;|\\$/gm, "").trim() === "";

/**
 * What the server says for the reader when it refuses. It names those by a
 * code; anything else ("Internal Server Error", "Not Found", a proxy's page)
 * is null, for a sentence of our own.
 */
export const refusalText = (error: unknown): string | null =>
  error instanceof ApiError && error.code ? error.message : null;

/**
 * The server answered that it did not do it. After any other failure it may
 * have: the answer got lost, or came from a proxy.
 */
export const isRefused = (error: unknown): boolean =>
  error instanceof ApiError && error.status < 500;

/**
 * A key of an input method at work, not for us. Safari sends the one that
 * ends a composition after it, told only by its code.
 */
export const isComposing = (event: React.KeyboardEvent) =>
  event.nativeEvent.isComposing || event.keyCode === 229;

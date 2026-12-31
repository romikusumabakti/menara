/** The server's limit for a message (server/services/chat.ts). */
export const MAX_CHARS = 20_000;

/** Nothing but blank lines, which the editor writes as `&nbsp;`. */
export const isBlank = (text: string) =>
  text.replace(/&nbsp;|\\$/gm, "").trim() === "";

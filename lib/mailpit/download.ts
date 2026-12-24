import { MailpitError } from "./client";

// Email parts are attacker-controlled: forced octet-stream, and always sent as
// an attachment (lib/content-disposition.ts), so the browser never sniffs or
// renders one as HTML/SVG on our origin.
export const DOWNLOAD_HEADERS = {
  "Content-Type": "application/octet-stream",
  "Cache-Control": "private, no-store",
} as const;

export function mailpitErrorResponse(err: unknown): Response {
  if (err instanceof MailpitError) {
    return new Response(err.message, {
      status: err.status === 404 ? 404 : 502,
    });
  }
  console.error("Mailpit download failed:", err);
  return new Response("Download failed", { status: 500 });
}

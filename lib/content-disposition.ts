/**
 * A Content-Disposition that saves the response under any file name. Always
 * `attachment`: what is downloaded was written by others, so it must never
 * render on our origin.
 */
export function attachmentDisposition(filename: string): string {
  return `attachment; ${extendedFilename(filename)}`;
}

/** The same with a plain ASCII name too, for clients without `filename*`. */
export function attachmentDispositionWithFallback(filename: string): string {
  const plain = filename.toWellFormed().replace(/[^\x20-\x7e]|["\\]/gu, "_");
  return `attachment; filename="${plain}"; ${extendedFilename(filename)}`;
}

/**
 * The `filename*` parameter (RFC 8187). Half a surrogate pair makes
 * encodeURIComponent throw, and it leaves some characters that the grammar
 * does not take.
 */
function extendedFilename(filename: string): string {
  const encoded = encodeURIComponent(filename.toWellFormed()).replace(
    /['()*]/g,
    (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`
  );
  return `filename*=UTF-8''${encoded}`;
}

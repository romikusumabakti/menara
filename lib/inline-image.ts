/** The media type without parameters or case: `Image/PNG; x=y` -> `image/png`. */
export function mimeEssence(mime: string): string {
  return (mime.split(";")[0] ?? "").trim().toLowerCase();
}

// An RFC 9110 media type essence: `type/subtype`, token characters only.
const MEDIA_TYPE = /^[!#$%&'*+.^_`|~0-9a-z-]+\/[!#$%&'*+.^_`|~0-9a-z-]+$/;

/**
 * The essence of a mime someone else supplied (Jira), or
 * application/octet-stream when it is no valid media type: such a value makes
 * the HTTP header that carries it throw.
 */
export function safeMediaType(mime: string): string {
  const essence = mimeEssence(mime);
  return MEDIA_TYPE.test(essence) ? essence : "application/octet-stream";
}

// Raster formats only. SVG (and anything else a browser could run) is never
// rendered inline from user-supplied content.
const INLINE_IMAGE_TYPES = new Set([
  "image/png",
  "image/jpeg",
  "image/gif",
  "image/webp",
  "image/avif",
  "image/bmp",
]);

/** Whether stored, uploader-controlled `mime` may be shown inline as an image. */
export function isInlineImageMime(mime: string): boolean {
  return INLINE_IMAGE_TYPES.has(mimeEssence(mime));
}

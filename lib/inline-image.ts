/** The media type without parameters or case: `Image/PNG; x=y` -> `image/png`. */
export function mimeEssence(mime: string): string {
  return (mime.split(";")[0] ?? "").trim().toLowerCase();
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

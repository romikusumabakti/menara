import { describe, expect, it } from "vitest";
import { isInlineImageMime, mimeEssence } from "@/lib/inline-image";

describe("isInlineImageMime", () => {
  it("allows raster images, ignoring case and parameters", () => {
    for (const m of [
      "image/png",
      "Image/JPEG",
      "image/webp; q=1",
      " image/gif ",
    ]) {
      expect(isInlineImageMime(m)).toBe(true);
    }
  });
  it("refuses svg variants and non-images", () => {
    for (const m of [
      "image/svg+xml",
      "image/svg+xml; charset=utf-8",
      "Image/SVG+XML",
      "image/svg+xml ",
      "text/html",
      "image/",
      "image/x-icon",
      "",
    ]) {
      expect(isInlineImageMime(m)).toBe(false);
    }
  });
  it("normalizes the essence", () => {
    expect(mimeEssence("Image/PNG; a=b")).toBe("image/png");
  });
});

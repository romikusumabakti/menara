// A minimal PNG writer for the demo fixture images: an RGB canvas with filled
// rectangles and arrowheads, encoded as one truecolour IDAT. Generated in code
// so the CLI bundle carries the images without shipping any asset files.
import { deflateSync } from "node:zlib";

export type Rgb = readonly [number, number, number];

/** A hex colour (`#rrggbb`) as RGB. */
export const hex = (value: string): Rgb => [
  Number.parseInt(value.slice(1, 3), 16),
  Number.parseInt(value.slice(3, 5), 16),
  Number.parseInt(value.slice(5, 7), 16),
];

export class Canvas {
  readonly pixels: Uint8Array;

  constructor(
    readonly width: number,
    readonly height: number,
    background: Rgb
  ) {
    this.pixels = new Uint8Array(width * height * 3);
    this.rect(0, 0, width, height, background);
  }

  /** Fill a rectangle, clipped to the canvas. */
  rect(x: number, y: number, w: number, h: number, color: Rgb): this {
    const x0 = Math.max(0, Math.round(x));
    const y0 = Math.max(0, Math.round(y));
    const x1 = Math.min(this.width, Math.round(x + w));
    const y1 = Math.min(this.height, Math.round(y + h));
    for (let row = y0; row < y1; row++) {
      for (let col = x0; col < x1; col++) {
        const i = (row * this.width + col) * 3;
        this.pixels[i] = color[0];
        this.pixels[i + 1] = color[1];
        this.pixels[i + 2] = color[2];
      }
    }
    return this;
  }

  /** A rectangle with a border of `stroke` pixels. */
  box(
    x: number,
    y: number,
    w: number,
    h: number,
    fill: Rgb,
    border: Rgb,
    stroke = 1
  ): this {
    return this.rect(x, y, w, h, border).rect(
      x + stroke,
      y + stroke,
      w - 2 * stroke,
      h - 2 * stroke,
      fill
    );
  }

  /** A right-pointing arrowhead whose tip is at (x, y). */
  arrowhead(x: number, y: number, size: number, color: Rgb): this {
    for (let d = 0; d < size; d++) {
      this.rect(x - size + d, y - (size - d), 1, 2 * (size - d) + 1, color);
    }
    return this;
  }
}

const CRC_TABLE = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});

export function crc32(bytes: Uint8Array): number {
  let c = 0xffffffff;
  for (const b of bytes) c = (CRC_TABLE[(c ^ b) & 0xff] ?? 0) ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type: string, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(12 + data.length);
  const view = new DataView(out.buffer);
  view.setUint32(0, data.length);
  out.set(new TextEncoder().encode(type), 4);
  out.set(data, 8);
  view.setUint32(8 + data.length, crc32(out.subarray(4, 8 + data.length)));
  return out;
}

/** The canvas as a PNG file (8-bit RGB, no interlace, filter 0 per row). */
export function encodePng(canvas: Canvas): Uint8Array {
  const { width, height, pixels } = canvas;
  const header = new Uint8Array(13);
  const view = new DataView(header.buffer);
  view.setUint32(0, width);
  view.setUint32(4, height);
  header.set([8, 2, 0, 0, 0], 8);
  const stride = width * 3;
  const raw = new Uint8Array(height * (stride + 1));
  for (let row = 0; row < height; row++) {
    raw.set(
      pixels.subarray(row * stride, (row + 1) * stride),
      row * (stride + 1) + 1
    );
  }
  const parts = [
    new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", header),
    chunk("IDAT", new Uint8Array(deflateSync(raw, { level: 9 }))),
    chunk("IEND", new Uint8Array()),
  ];
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}

import { sql } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import {
  decodeCursor,
  decodeKeysetCursor,
  encodeCursor,
  InvalidCursorError,
  type KeysetKey,
  keysetAfter,
} from "@/lib/keyset";

const b64 = (v: unknown) =>
  Buffer.from(JSON.stringify(v), "utf8").toString("base64url");

describe("keyset cursor", () => {
  it("round-trips strings and nulls", () => {
    const values = ["2026-12-03T10:00:00.123456", null, "a b/c+d"];
    expect(decodeCursor(encodeCursor(values), 3)).toEqual(values);
  });

  it("produces url-safe output", () => {
    expect(encodeCursor(["???>>>", null])).toMatch(/^[A-Za-z0-9_-]+$/);
  });

  it("rejects garbage", () => {
    expect(decodeCursor("%%%not-base64%%%", 2)).toBeNull();
    expect(
      decodeCursor(Buffer.from("nope").toString("base64url"), 1)
    ).toBeNull();
    expect(decodeCursor("", 1)).toBeNull();
  });

  it("rejects the wrong arity", () => {
    expect(decodeCursor(encodeCursor(["a", "b"]), 3)).toBeNull();
    expect(decodeCursor(encodeCursor(["a", "b"]), 1)).toBeNull();
  });

  it("rejects non-array and non-string members", () => {
    expect(decodeCursor(b64({ a: 1 }), 1)).toBeNull();
    expect(decodeCursor(b64(["a", 1]), 2)).toBeNull();
    expect(decodeCursor(b64(["a", {}]), 2)).toBeNull();
    expect(decodeCursor(b64([["a"]]), 1)).toBeNull();
  });
});

const UUID = "00000000-0000-7000-8000-000000000001";
const keys: KeysetKey[] = [
  { expr: sql`a`, cast: "timestamp" },
  { expr: sql`b`, cast: "text", nullsLast: true },
  { expr: sql`c`, cast: "uuid" },
];
const good = ["2026-12-03T10:00:00.123456", null, UUID];

describe("decodeKeysetCursor", () => {
  it("accepts a well-formed cursor", () => {
    expect(decodeKeysetCursor(encodeCursor(good), keys)).toEqual(good);
  });

  it("throws InvalidCursorError for each rejection", () => {
    const bad: (string | null)[][] = [
      ["2026-12-03", null, UUID], // timestamp shape
      ["2026-13-03T10:00:00.123456", null, UUID], // month out of range
      ["2026-12-03T10:00:00.123456", null, "abc"], // uuid
      [null, null, UUID], // null on a non-nullsLast key
      ["2026-12-03T10:00:00.123456", null], // arity
    ];
    for (const values of bad) {
      expect(() => decodeKeysetCursor(encodeCursor(values), keys)).toThrow(
        InvalidCursorError
      );
    }
    expect(() => decodeKeysetCursor("%%%", keys)).toThrow(InvalidCursorError);
  });

  it("validates timestamptz offsets, int and enum values", () => {
    const typed: KeysetKey[] = [
      { expr: sql`a`, cast: "timestamptz" },
      { expr: sql`b`, cast: "int" },
      { expr: sql`c`, cast: "issue_status", values: ["open", "done"] },
    ];
    const ok = ["2026-12-03T10:00:00.123456+00", "-4", "open"];
    expect(decodeKeysetCursor(encodeCursor(ok), typed)).toEqual(ok);
    const okHalf = ["2026-12-03T10:00:00.123456+05:30", "4", "done"];
    expect(decodeKeysetCursor(encodeCursor(okHalf), typed)).toEqual(okHalf);
    for (const values of [
      ["2026-12-03T10:00:00.123456", "4", "open"],
      ["2026-12-03T10:00:00.123456+00", "4.5", "open"],
      ["2026-12-03T10:00:00.123456+00", "99999999999", "open"],
      ["2026-12-03T10:00:00.123456+00", "4", "nope"],
    ]) {
      expect(() => decodeKeysetCursor(encodeCursor(values), typed)).toThrow(
        InvalidCursorError
      );
    }
  });
});

describe("keysetAfter guards", () => {
  it("throws on an arity mismatch", () => {
    expect(() => keysetAfter(keys, "asc", ["x"])).toThrow();
  });
});

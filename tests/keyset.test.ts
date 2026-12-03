import { describe, expect, it } from "vitest";
import { decodeCursor, encodeCursor } from "@/lib/keyset";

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

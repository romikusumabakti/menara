import { describe, expect, it } from "vitest";
import { restoreArgOf } from "@/lib/instance-backup/restore";

const KEY = "menara-backups/menara/2026-12-15T193000.076Z-5a4e08-0.17.0/";
const s3Run = { status: "succeeded", location: "s3", objectKey: KEY };

describe("restoreArgOf", () => {
  it("puts the destination's key prefix in front of an s3 key", () => {
    expect(restoreArgOf(s3Run, { keyPrefix: "menara/" })).toBe(
      `s3://menara/${KEY}`
    );
  });

  it("uses the bare key when the destination has no prefix", () => {
    expect(restoreArgOf(s3Run, { keyPrefix: null })).toBe(`s3://${KEY}`);
  });

  it("is null for an s3 run once no destination is set (prefix unknown)", () => {
    expect(restoreArgOf(s3Run, null)).toBeNull();
  });

  it("answers local:<key> for a backup kept on this server", () => {
    const run = {
      status: "succeeded",
      location: "local",
      objectKey: "menara/N/",
    };
    expect(restoreArgOf(run, { keyPrefix: "menara/" })).toBe("local:menara/N/");
    expect(restoreArgOf(run, null)).toBe("local:menara/N/");
  });

  it("is null for a run that did not succeed or has no key", () => {
    expect(
      restoreArgOf({ ...s3Run, status: "failed" }, { keyPrefix: null })
    ).toBeNull();
    expect(
      restoreArgOf({ ...s3Run, status: "running" }, { keyPrefix: null })
    ).toBeNull();
    expect(
      restoreArgOf({ ...s3Run, objectKey: null }, { keyPrefix: null })
    ).toBeNull();
  });
});

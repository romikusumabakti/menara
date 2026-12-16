import { describe, expect, it } from "vitest";
import { restoreArgOf } from "@/lib/instance-backup/restore";

const KEY = "menara-backups/menara/2026-12-15T193000.076Z-5a4e08-0.17.0/";
const s3Run = {
  status: "succeeded",
  location: "s3",
  objectKey: KEY,
  s3Bucket: "fictional-menara-backups",
  s3KeyPrefix: "menara/",
};

describe("restoreArgOf", () => {
  it("puts the prefix the run was written under in front of its key", () => {
    expect(restoreArgOf(s3Run)).toBe(`s3://menara/${KEY}`);
  });

  it("uses the bare key for a run written to the bucket root", () => {
    expect(restoreArgOf({ ...s3Run, s3KeyPrefix: null })).toBe(`s3://${KEY}`);
  });

  it("is null for an s3 run whose location was never recorded", () => {
    expect(
      restoreArgOf({ ...s3Run, s3Bucket: null, s3KeyPrefix: null })
    ).toBeNull();
  });

  it("answers local:<key> for a backup kept on this server", () => {
    const run = {
      status: "succeeded",
      location: "local",
      objectKey: "menara/N/",
      s3Bucket: null,
      s3KeyPrefix: null,
    };
    expect(restoreArgOf(run)).toBe("local:menara/N/");
  });

  it("is null for a run that did not succeed or has no key", () => {
    expect(restoreArgOf({ ...s3Run, status: "failed" })).toBeNull();
    expect(restoreArgOf({ ...s3Run, status: "running" })).toBeNull();
    expect(restoreArgOf({ ...s3Run, objectKey: null })).toBeNull();
  });
});

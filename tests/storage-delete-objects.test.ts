import { S3Client } from "@aws-sdk/client-s3";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { deleteStoredObjects } from "@/lib/storage";

beforeEach(() => {
  vi.stubEnv("S3_ENDPOINT", "http://storage.example.com");
  vi.stubEnv("S3_ACCESS_KEY", "key");
  vi.stubEnv("S3_SECRET_KEY", "secret");
  vi.stubEnv("S3_BUCKET", "bucket");
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

it("deletes every object, past one that storage refuses", async () => {
  const deleted: unknown[] = [];
  vi.spyOn(S3Client.prototype, "send").mockImplementation(
    async (command: { input: object }) => {
      deleted.push(command.input);
      if (deleted.length === 1) throw new Error("storage is down");
    }
  );
  const logged = vi.spyOn(console, "error").mockImplementation(() => {});
  await deleteStoredObjects(["issues/one", "issues/two"]);
  expect(deleted).toEqual([
    { Bucket: "bucket", Key: "issues/one" },
    { Bucket: "bucket", Key: "issues/two" },
  ]);
  expect(logged).toHaveBeenCalledTimes(1);
});

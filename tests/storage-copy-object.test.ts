import { CopyObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { copyObject } from "@/lib/storage";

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

it("copies inside the bucket, with the source key encoded", async () => {
  const send = vi
    .spyOn(S3Client.prototype, "send")
    .mockImplementation(async () => ({}));
  await copyObject("assistant/a b/fées+1", "assistant-shares/two");
  expect(send).toHaveBeenCalledTimes(1);
  const command = send.mock.calls[0]?.[0];
  expect(command).toBeInstanceOf(CopyObjectCommand);
  expect(command?.input).toEqual({
    Bucket: "bucket",
    Key: "assistant-shares/two",
    CopySource: "bucket/assistant/a%20b/f%C3%A9es%2B1",
  });
});

it("rejects when the source is missing", async () => {
  vi.spyOn(S3Client.prototype, "send").mockImplementation(async () => {
    throw Object.assign(new Error("not found"), { name: "NoSuchKey" });
  });
  await expect(
    copyObject("assistant/gone", "assistant-shares/two")
  ).rejects.toMatchObject({ name: "NoSuchKey" });
});

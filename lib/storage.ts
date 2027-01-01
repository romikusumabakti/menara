import {
  CopyObjectCommand,
  DeleteObjectCommand,
  GetObjectCommand,
  PutObjectCommand,
  S3Client,
} from "@aws-sdk/client-s3";
import { requireEnv } from "@/lib/env";

// Object storage for knowledge-base attachments. Coded against the S3 API so
// the backing store is swappable — the project ships Garage (self-hosted,
// S3-compatible) in compose, but real S3 / SeaweedFS / Ceph work unchanged.
//
// Garage needs path-style addressing (no per-bucket virtual-host DNS), so
// `forcePathStyle: true` is mandatory here.

let s3Client: S3Client | undefined;

function getClient(): S3Client {
  if (s3Client) return s3Client;
  const client = new S3Client({
    endpoint: requireEnv("S3_ENDPOINT"),
    region: process.env.S3_REGION ?? "garage",
    forcePathStyle: true,
    credentials: {
      accessKeyId: requireEnv("S3_ACCESS_KEY"),
      secretAccessKey: requireEnv("S3_SECRET_KEY"),
    },
  });
  s3Client = client;
  return client;
}

const bucket = () => requireEnv("S3_BUCKET");

/**
 * Store an object. `key` is caller-generated (a uuid path) — never user input.
 * Given up through `signal`, the object may still be stored.
 */
export async function putObject(
  key: string,
  body: Buffer,
  contentType: string,
  signal?: AbortSignal
): Promise<void> {
  await getClient().send(
    new PutObjectCommand({
      Bucket: bucket(),
      Key: key,
      Body: body,
      ContentType: contentType,
    }),
    { abortSignal: signal }
  );
}

/** Copies an object inside the bucket, server side; rejects if it is missing. */
export async function copyObject(from: string, to: string): Promise<void> {
  const source = from.split("/").map(encodeURIComponent).join("/");
  await getClient().send(
    new CopyObjectCommand({
      Bucket: bucket(),
      Key: to,
      CopySource: `${bucket()}/${source}`,
    })
  );
}

export async function deleteObject(key: string): Promise<void> {
  await getClient().send(
    new DeleteObjectCommand({ Bucket: bucket(), Key: key })
  );
}

/** Remove objects whose rows are gone, best-effort. */
export async function deleteStoredObjects(
  storageKeys: readonly string[]
): Promise<void> {
  for (const key of storageKeys) {
    try {
      await deleteObject(key);
    } catch (error) {
      // The row is gone either way; an orphaned object can be swept later.
      console.error(
        `Failed to delete stored object ${key}:`,
        error instanceof Error ? error.name : "unknown error"
      );
    }
  }
}

/**
 * An object's bytes in memory, refused (throws) past `maxBytes` so a stored
 * object larger than expected never fills the heap.
 */
export async function getObjectBytes(
  key: string,
  maxBytes: number
): Promise<Uint8Array> {
  const res = await getClient().send(
    new GetObjectCommand({ Bucket: bucket(), Key: key })
  );
  if (!res.Body) throw new Error("empty object body");
  if ((res.ContentLength ?? 0) > maxBytes) {
    throw new Error(`object ${key} exceeds ${maxBytes} bytes`);
  }
  const bytes = await (
    res.Body as { transformToByteArray(): Promise<Uint8Array> }
  ).transformToByteArray();
  if (bytes.byteLength > maxBytes) {
    throw new Error(`object ${key} exceeds ${maxBytes} bytes`);
  }
  return bytes;
}

/**
 * Fetch an object's raw bytes as a web stream, for the app to proxy back to the
 * client (issue attachments are served as-is — no imgproxy transform, since they
 * can be any file type, not just images).
 */
export async function getObject(key: string): Promise<{
  body: ReadableStream;
  contentType?: string;
  contentLength?: number;
}> {
  const res = await getClient().send(
    new GetObjectCommand({ Bucket: bucket(), Key: key })
  );
  if (!res.Body) throw new Error("empty object body");
  return {
    body: (
      res.Body as { transformToWebStream(): ReadableStream }
    ).transformToWebStream(),
    contentType: res.ContentType,
    contentLength: res.ContentLength,
  };
}

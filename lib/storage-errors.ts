/** An S3 GetObject refusal for a key that does not exist. */
export function isObjectMissing(error: unknown): boolean {
  const e = error as
    | { name?: unknown; $metadata?: { httpStatusCode?: number } }
    | null
    | undefined;
  return e?.name === "NoSuchKey" || e?.$metadata?.httpStatusCode === 404;
}

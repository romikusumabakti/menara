import { createServer } from "node:http";

/**
 * An object storage for the run: path-style S3 that stores, reads and deletes
 * one object at a time and keeps all in memory. playwright.config.ts points
 * the app at this port, unless the run names a real storage (E2E_S3_*); then
 * there is nothing to start. Only specs that start it can store files.
 */
export const STORAGE_STUB_PORT = Number(process.env.E2E_PORT ?? 3000) + 1;

export async function startStorageStub(): Promise<() => Promise<void>> {
  if (process.env.E2E_S3_ENDPOINT) return async () => {};
  const objects = new Map<string, { body: Buffer; type: string }>();
  const server = createServer(async (request, response) => {
    const key = new URL(request.url ?? "/", "http://stub").pathname;
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk as Buffer);
    if (request.method === "PUT") {
      const type = request.headers["content-type"] ?? "";
      objects.set(key, { body: Buffer.concat(chunks), type });
      response.writeHead(200, { ETag: '"1"' }).end();
      return;
    }
    if (request.method === "DELETE") {
      objects.delete(key);
      response.writeHead(204).end();
      return;
    }
    const found = objects.get(key);
    if (found) {
      response.writeHead(200, {
        "Content-Type": found.type,
        "Content-Length": found.body.byteLength,
      });
      response.end(found.body);
    } else {
      response.writeHead(404, { "Content-Type": "application/xml" });
      response.end("<Error><Code>NoSuchKey</Code></Error>");
    }
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(STORAGE_STUB_PORT, "127.0.0.1", () => resolve());
  });
  return () =>
    new Promise((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections();
    });
}

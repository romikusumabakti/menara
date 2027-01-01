/**
 * Object storage and imgproxy for tests: an S3 endpoint (path style: store,
 * read, delete one object) that keeps objects in memory, and under /imgproxy
 * an image service that answers with what `image` returns. Sets the S3_* and
 * IMGPROXY_* variables until `stop`. Loads nothing of the app.
 */
export function startFakeStorage() {
  const objects = new Map<string, { bytes: Uint8Array; type: string }>();
  const calls: string[] = [];
  const state = {
    objects,
    /** "<METHOD> <key>" of every storage request, in order. */
    calls,
    /** Runs before each storage request; a Response is the answer instead. */
    before: async (
      _method: string,
      _key: string
    ): Promise<Response | undefined> => undefined,
    image: async (_source: string): Promise<Response> =>
      new Response("drawn", { headers: { "Content-Type": "image/webp" } }),
  };
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(request) {
      const { pathname } = new URL(request.url);
      if (pathname.startsWith("/imgproxy/")) {
        const source = pathname.split("/").at(-1) ?? "";
        return state.image(Buffer.from(source, "base64url").toString());
      }
      // /<bucket>/<key>; listing the bucket has no key.
      const key = pathname.split("/").slice(2).join("/");
      calls.push(`${request.method} ${key}`);
      const bytes = new Uint8Array(await request.arrayBuffer());
      const instead = await state.before(request.method, key);
      if (instead) return instead;
      if (request.method === "PUT") {
        const type = request.headers.get("content-type") ?? "";
        objects.set(key, { bytes, type });
        return new Response(null, { headers: { ETag: '"1"' } });
      }
      if (request.method === "DELETE") {
        objects.delete(key);
        return new Response(null, { status: 204 });
      }
      const found = objects.get(key);
      if (!found) {
        return new Response("<Error><Code>NoSuchKey</Code></Error>", {
          status: 404,
          headers: { "Content-Type": "application/xml" },
        });
      }
      return new Response(found.bytes.slice(), {
        headers: { "Content-Type": found.type },
      });
    },
  });
  const url = `http://127.0.0.1:${server.port}`;
  const env = {
    S3_ENDPOINT: url,
    S3_BUCKET: "scratch",
    S3_ACCESS_KEY: "scratch",
    S3_SECRET_KEY: "scratch",
    IMGPROXY_URL: `${url}/imgproxy`,
    IMGPROXY_KEY: "00",
    IMGPROXY_SALT: "00",
  };
  const previous = Object.keys(env).map(
    (name) => [name, process.env[name]] as const
  );
  Object.assign(process.env, env);
  return Object.assign(state, {
    async stop() {
      for (const [name, value] of previous) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
      await server.stop(true);
    },
  });
}

export type FakeStorage = ReturnType<typeof startFakeStorage>;

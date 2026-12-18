import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { normalizeProbeUrl, probeUrl } from "@/lib/health/probe";

describe("normalizeProbeUrl", () => {
  it("trims and parses http(s) URLs", () => {
    expect(normalizeProbeUrl(" http://example.com ")?.href).toBe(
      "http://example.com/"
    );
    expect(normalizeProbeUrl("https://example.com/app")?.protocol).toBe(
      "https:"
    );
  });

  it("returns null for unusable input", () => {
    expect(normalizeProbeUrl("192.168.1.10:81")).toBeNull();
    expect(normalizeProbeUrl("ftp://example.com")).toBeNull();
    expect(normalizeProbeUrl("")).toBeNull();
    expect(normalizeProbeUrl("   ")).toBeNull();
    expect(normalizeProbeUrl(null)).toBeNull();
  });
});

describe("probeUrl against a local server", () => {
  let hits = 0;
  let server: ReturnType<typeof Bun.serve>;
  const at = (path: string) =>
    new URL(`http://127.0.0.1:${server.port}${path}`);

  beforeAll(() => {
    server = Bun.serve({
      port: 0,
      fetch(req) {
        hits++;
        const path = new URL(req.url).pathname;
        if (path === "/redirect") {
          return new Response(null, {
            status: 302,
            headers: { Location: "https://login.example.com/" },
          });
        }
        const status = Number(path.slice(1)) || 200;
        return new Response("body", { status });
      },
    });
  });
  afterAll(() => server.stop(true));

  it("treats 200 as reachable", async () => {
    expect(await probeUrl(at("/200"))).toEqual({
      kind: "url",
      ok: true,
      httpStatus: 200,
    });
  });

  it("does not follow redirects", async () => {
    hits = 0;
    expect(await probeUrl(at("/redirect"))).toEqual({
      kind: "url",
      ok: true,
      httpStatus: 302,
    });
    expect(hits).toBe(1);
  });

  it("treats 404 as reachable", async () => {
    expect(await probeUrl(at("/404"))).toEqual({
      kind: "url",
      ok: true,
      httpStatus: 404,
    });
  });

  it.each([503, 530])("treats %i as httpError", async (status) => {
    expect(await probeUrl(at(`/${status}`))).toEqual({
      kind: "url",
      ok: false,
      code: "httpError",
      httpStatus: status,
    });
  });

  it("reports a closed port as refused (observed Bun code ECONNREFUSED)", async () => {
    const tmp = Bun.serve({ port: 0, fetch: () => new Response("x") });
    const port = tmp.port;
    tmp.stop(true);
    expect(await probeUrl(new URL(`http://127.0.0.1:${port}/`))).toEqual({
      kind: "url",
      ok: false,
      code: "refused",
    });
  });

  it("reports an unresolvable host as dnsFailed (observed Bun code ENOTFOUND)", async () => {
    expect(await probeUrl(new URL("http://nohost.invalid/"))).toEqual({
      kind: "url",
      ok: false,
      code: "dnsFailed",
    });
  });
});

describe("probeUrl error classification", () => {
  const failing = (err: unknown) =>
    (async () => {
      throw err;
    }) as unknown as typeof fetch;
  const withCode = (code: string | number, name = "TypeError") =>
    Object.assign(new Error("boom"), { name, code });
  const codeOf = async (err: unknown) =>
    (await probeUrl(new URL("http://example.com/"), failing(err))).code;

  it.each(["ENOTFOUND", "EAI_AGAIN", "FailedToResolve"])(
    "maps %s to dnsFailed",
    async (c) => {
      expect(await codeOf(withCode(c))).toBe("dnsFailed");
    }
  );

  it("maps ECONNREFUSED to refused", async () => {
    expect(await codeOf(withCode("ECONNREFUSED"))).toBe("refused");
  });

  it.each(["EHOSTUNREACH", "ENETUNREACH"])(
    "maps %s to unreachable",
    async (c) => {
      expect(await codeOf(withCode(c))).toBe("unreachable");
    }
  );

  it("maps TimeoutError to timeout (observed code 23)", async () => {
    expect(await codeOf(withCode(23, "TimeoutError"))).toBe("timeout");
  });

  it.each([
    "EPROTO",
    "ERR_TLS_CERT_ALTNAME_INVALID",
    "CERT_HAS_EXPIRED",
    "DEPTH_ZERO_SELF_SIGNED_CERT",
  ])("maps %s to tls", async (c) => {
    expect(await codeOf(withCode(c))).toBe("tls");
  });

  it("maps anything else to unreachable and never throws", async () => {
    expect(await codeOf(withCode("EWHATEVER"))).toBe("unreachable");
    expect(await codeOf("a string")).toBe("unreachable");
    expect(await codeOf(undefined)).toBe("unreachable");
  });
});

describe("probeUrl request shape", () => {
  it("cancels the body without reading it and sends the expected options", async () => {
    const cancel = vi.fn(async () => {});
    const text = vi.fn();
    const res = { status: 200, body: { cancel }, text } as unknown as Response;
    const fetchImpl = vi.fn(async () => res) as unknown as typeof fetch;
    const out = await probeUrl(new URL("https://example.com/"), fetchImpl);
    expect(out).toEqual({ kind: "url", ok: true, httpStatus: 200 });
    expect(cancel).toHaveBeenCalledOnce();
    expect(text).not.toHaveBeenCalled();
    const init = vi.mocked(fetchImpl).mock.calls[0]?.[1] as RequestInit & {
      tls?: unknown;
    };
    expect(init.method).toBe("GET");
    expect(init.redirect).toBe("manual");
    expect(init.signal).toBeInstanceOf(AbortSignal);
    expect(init.tls).toEqual({ rejectUnauthorized: false });
  });
});

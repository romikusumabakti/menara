import { APICallError } from "ai";
import { MockLanguageModelV4 } from "ai/test";
import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  role: "admin" as string,
  row: null as Record<string, unknown> | null,
  lastSet: null as Record<string, unknown> | null,
}));

vi.mock("@/lib/auth-session", () => ({
  requireSession: vi.fn(async () => ({ user: { id: "user-1" } })),
}));

// The cores take the session's scope (…For variants): a strong sign-in.
vi.mock("@/lib/access-scope", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/access-scope")>()),
  accessScopeFromSession: vi.fn(async () => ({
    userId: "user-1",
    orgRole: state.role,
    projectRoles: {},
    seesAllProjects: state.role === "admin",
    strongSignIn: true,
  })),
}));

// Mirrors the database: an update merges into the stored row.
vi.mock("@/lib/db", () => ({
  db: {
    select: () => ({
      from: () => ({
        where: () => ({ limit: async () => (state.row ? [state.row] : []) }),
      }),
    }),
    update: () => ({
      set: (values: Record<string, unknown>) => {
        state.lastSet = values;
        return {
          where: async () => {
            state.row = { ...state.row, ...values };
          },
        };
      },
    }),
  },
}));

const activity = vi.hoisted(() => ({ record: vi.fn() }));
vi.mock("@/lib/activity", () => ({ recordActivity: activity.record }));

const ratings = vi.hoisted(() => ({ list: vi.fn() }));
vi.mock("@/lib/assistant/rating-store", () => ({
  listRatings: ratings.list,
}));

const llm = vi.hoisted(() => ({
  // The model the route's test connection gets; set per test.
  model: null as unknown,
  configs: [] as unknown[],
}));
vi.mock("@/lib/assistant/providers", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/assistant/providers")>()),
  createLanguageModel: (config: unknown) => {
    llm.configs.push(config);
    return llm.model;
  },
}));

process.env.SECRETS_KEY ??= Buffer.alloc(32, 7).toString("base64");
const { app } = await import("@/server/app");
const { testAssistantConnection } = await import(
  "@/server/services/assistant-settings"
);
const { probeOptionsFor } = await import("@/lib/assistant/providers");

const BASE = "/api/assistant-settings";
const KEY = "sk-test-secret-value";
const PRICES = { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5 };

function send(method: string, path: string, body?: unknown) {
  return app.request(path, {
    method,
    headers: { "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

const USAGE = {
  inputTokens: {
    total: 5,
    noCache: 5,
    cacheRead: undefined,
    cacheWrite: undefined,
  },
  outputTokens: { total: 3, text: 3, reasoning: undefined },
};
const STOP = { unified: "stop", raw: undefined } as const;

/** A model that answers both probes: the forced tool call and the JSON. */
function workingModel() {
  return new MockLanguageModelV4({
    doGenerate: async (options) => ({
      content: options.tools?.length
        ? [
            {
              type: "tool-call" as const,
              toolCallId: "call-1",
              toolName: "ping",
              input: '{"ok":true}',
            },
          ]
        : [{ type: "text" as const, text: '{"ok":true}' }],
      finishReason: options.tools?.length
        ? ({ unified: "tool-calls", raw: undefined } as const)
        : STOP,
      usage: USAGE,
      warnings: [],
    }),
  });
}

function failingModel(error: unknown) {
  return new MockLanguageModelV4({
    doGenerate: async () => {
      throw error;
    },
  });
}

function apiError(statusCode: number | undefined, body = "") {
  return new APICallError({
    message: `request failed for key ${KEY}`,
    url: "https://llm.example.invalid/v1/chat",
    requestBodyValues: { apiKey: KEY },
    statusCode,
    responseBody: `${body} ${KEY}`,
  });
}

/** A complete, enabled-ready configuration. */
const complete = {
  provider: "google",
  apiKey: KEY,
  model: "gemini-4-hydrogen",
  prices: PRICES,
};

beforeEach(() => {
  vi.clearAllMocks();
  state.role = "admin";
  state.lastSet = null;
  llm.model = workingModel();
  llm.configs = [];
  state.row = {
    id: 1,
    assistantEnabled: false,
    legacyApiKey: null,
    assistantProvider: null,
    assistantApiKey: null,
    assistantBaseUrl: null,
    assistantModel: null,
    assistantEffort: "medium",
    assistantPriceInput: null,
    assistantPriceOutput: null,
    assistantPriceCacheRead: null,
    assistantPriceCacheWrite: null,
    assistantDailyCapUsd: "1.50",
    assistantOrgContext: null,
  };
});

describe("permissions", () => {
  it("answers 403 on every route without assistant:manage", async () => {
    state.role = "engineer";
    expect((await send("GET", BASE)).status).toBe(403);
    expect((await send("PUT", BASE, { enabled: true })).status).toBe(403);
    expect((await send("POST", `${BASE}/test`)).status).toBe(403);
    expect((await send("GET", `${BASE}/ratings`)).status).toBe(403);
    expect(ratings.list).not.toHaveBeenCalled();
    expect(state.lastSet).toBeNull();
    expect(llm.configs).toEqual([]);
  });
});

describe("settings", () => {
  it("returns the defaults before anything is saved", async () => {
    const res = await send("GET", BASE);
    expect(await res.json()).toEqual({
      enabled: false,
      provider: null,
      hasApiKey: false,
      baseUrl: null,
      model: null,
      effort: "medium",
      prices: null,
      dailyCapUsd: 1.5,
      orgContext: null,
    });
  });

  it("stores provider, model, prices and the key encrypted, never returning it", async () => {
    const save = await send("PUT", BASE, {
      ...complete,
      enabled: true,
      dailyCapUsd: 3,
    });
    expect(await save.json()).toMatchObject({ success: true });
    expect(String(state.lastSet?.assistantApiKey)).toMatch(/^enc:v1:/);
    expect(state.lastSet?.assistantDailyCapUsd).toBe("3.00");
    expect(state.lastSet?.assistantPriceCacheRead).toBe("0.100000");

    const res = await send("GET", BASE);
    const text = await res.text();
    expect(text).not.toContain(KEY);
    expect(text).not.toContain("enc:v1:");
    expect(JSON.parse(text)).toEqual({
      enabled: true,
      provider: "google",
      hasApiKey: true,
      baseUrl: null,
      model: "gemini-4-hydrogen",
      effort: "medium",
      prices: PRICES,
      dailyCapUsd: 3,
      orgContext: null,
    });
  });

  it("accepts any model id up to 200 characters", async () => {
    const ok = await send("PUT", BASE, { model: "acme-coder-9b" });
    expect(await ok.json()).toMatchObject({ success: true });
    expect(state.row?.assistantModel).toBe("acme-coder-9b");
    for (const model of ["", "   ", "x".repeat(201)]) {
      state.lastSet = null;
      expect((await send("PUT", BASE, { model })).status).toBe(400);
      expect(state.lastSet).toBeNull();
    }
  });

  it("rejects prices outside 0..1000 and an unknown provider", async () => {
    for (const body of [
      { prices: { ...PRICES, input: -1 } },
      { prices: { ...PRICES, output: 1001 } },
      { prices: { input: 1, output: 1 } },
      { provider: "acme" },
      { baseUrl: "not a url" },
      { baseUrl: "ftp://llm.example.invalid" },
    ]) {
      expect((await send("PUT", BASE, body)).status).toBe(400);
    }
    expect(state.lastSet).toBeNull();
    const zero = await send("PUT", BASE, {
      prices: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    });
    expect(await zero.json()).toMatchObject({ success: true });
  });

  it("requires a base URL for an OpenAI-compatible provider", async () => {
    const res = await send("PUT", BASE, {
      provider: "openai-compatible",
      model: "acme-coder-9b",
    });
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({
      code: "assistant.incomplete_settings",
    });
    expect(state.lastSet).toBeNull();

    const ok = await send("PUT", BASE, {
      provider: "openai-compatible",
      baseUrl: "https://llm.example.invalid/v1",
    });
    expect(await ok.json()).toMatchObject({ success: true });
    expect(state.row?.assistantBaseUrl).toBe("https://llm.example.invalid/v1");
    // Clearing it while the provider stays OpenAI-compatible is refused too.
    expect((await send("PUT", BASE, { baseUrl: null })).status).toBe(400);
  });

  it("clears the base URL when the provider changes, unless a new one comes along", async () => {
    await send("PUT", BASE, {
      provider: "openai",
      baseUrl: "https://proxy.example.invalid/v1",
    });
    expect(state.row?.assistantBaseUrl).toBe(
      "https://proxy.example.invalid/v1"
    );
    await send("PUT", BASE, { provider: "openai", model: "gpt-6-luna" });
    expect(state.row?.assistantBaseUrl).toBe(
      "https://proxy.example.invalid/v1"
    );
    await send("PUT", BASE, { provider: "google" });
    expect(state.row?.assistantBaseUrl).toBeNull();
    await send("PUT", BASE, {
      provider: "openai-compatible",
      baseUrl: "https://gateway.example.invalid",
    });
    expect(state.row?.assistantBaseUrl).toBe("https://gateway.example.invalid");
  });

  it("drops the key when the provider changes, unless a new key comes along", async () => {
    // A key saved before any provider is kept when the first one is chosen.
    await send("PUT", BASE, { apiKey: KEY });
    await send("PUT", BASE, { provider: "google" });
    expect(state.row?.assistantApiKey).toMatch(/^enc:v1:/);
    await send("PUT", BASE, {
      provider: "google",
      model: "gemini-4-carbon",
    });
    expect(state.row?.assistantApiKey).toMatch(/^enc:v1:/);
    await send("PUT", BASE, { provider: "openai", apiKey: "  " });
    expect(state.row?.assistantApiKey).toBeNull();
    await send("PUT", BASE, { provider: "google", apiKey: "g-key" });
    const stored = String(state.row?.assistantApiKey);
    expect(stored).toMatch(/^enc:v1:/);
    const { decryptSecret } = await import("@/lib/secrets");
    expect(decryptSecret(stored)).toBe("g-key");
  });

  it("clears the legacy key column whenever the key changes, and only then", async () => {
    const legacy = "enc:v1:legacy-copy";
    state.row = { ...state.row, legacyApiKey: legacy };
    await send("PUT", BASE, { effort: "high" });
    await send("PUT", BASE, { apiKey: "  " });
    expect(state.row?.legacyApiKey).toBe(legacy);
    // Saved, cleared, or dropped by a provider switch or a base URL change.
    const changes = [
      { apiKey: KEY },
      { apiKey: null },
      { provider: "google", apiKey: KEY },
      { provider: "openai" },
      { apiKey: KEY },
      { baseUrl: "https://proxy.example.invalid/v1" },
    ];
    for (const body of changes) {
      state.row = { ...state.row, legacyApiKey: legacy };
      expect(await (await send("PUT", BASE, body)).json()).toMatchObject({
        success: true,
      });
      expect(state.lastSet, JSON.stringify(body)).toHaveProperty(
        "legacyApiKey",
        null
      );
      expect(state.row?.legacyApiKey).toBeNull();
    }
  });

  it("drops the key when the base URL changes, unless a new key comes along", async () => {
    await send("PUT", BASE, {
      provider: "openai",
      apiKey: KEY,
      baseUrl: "https://proxy.example.invalid/v1",
    });
    expect(state.row?.assistantApiKey).toMatch(/^enc:v1:/);
    // The same URL again keeps the key.
    await send("PUT", BASE, {
      provider: "openai",
      baseUrl: "https://proxy.example.invalid/v1",
    });
    expect(state.row?.assistantApiKey).toMatch(/^enc:v1:/);
    await send("PUT", BASE, { baseUrl: "https://other.example.invalid/v1" });
    expect(state.row?.assistantApiKey).toBeNull();
    await send("PUT", BASE, { apiKey: KEY });
    await send("PUT", BASE, { baseUrl: null });
    expect(state.row?.assistantApiKey).toBeNull();
    await send("PUT", BASE, {
      baseUrl: "https://proxy.example.invalid/v1",
      apiKey: "o-key",
    });
    const { decryptSecret } = await import("@/lib/secrets");
    expect(decryptSecret(String(state.row?.assistantApiKey))).toBe("o-key");
  });

  it("refuses a base URL change of an enabled assistant without a new key", async () => {
    await send("PUT", BASE, { ...complete, enabled: true });
    const res = await send("PUT", BASE, {
      baseUrl: "https://proxy.example.invalid/v1",
    });
    expect(res.status).toBe(400);
    expect(state.row?.assistantBaseUrl).toBeNull();
    expect(state.row?.assistantApiKey).toMatch(/^enc:v1:/);
  });

  it("refuses to switch the provider of an enabled assistant without a new key", async () => {
    await send("PUT", BASE, { ...complete, enabled: true });
    const res = await send("PUT", BASE, { provider: "openai" });
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({
      code: "assistant.incomplete_settings",
    });
    expect(state.row?.assistantProvider).toBe("google");
    expect(state.row?.assistantApiKey).toMatch(/^enc:v1:/);
    const ok = await send("PUT", BASE, { provider: "openai", apiKey: "o-key" });
    expect(await ok.json()).toMatchObject({ success: true });
  });

  it("refuses to enable without provider, key, model and prices", async () => {
    const res = await send("PUT", BASE, {
      provider: "google",
      apiKey: KEY,
      model: "gemini-4-hydrogen",
      enabled: true,
    });
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({
      code: "assistant.incomplete_settings",
    });
    expect(state.lastSet).toBeNull();
    for (const missing of ["provider", "apiKey", "model"] as const) {
      const { [missing]: _, ...rest } = complete;
      const r = await send("PUT", BASE, { ...rest, enabled: true });
      expect(r.status).toBe(400);
    }
    expect(state.lastSet).toBeNull();
    const ok = await send("PUT", BASE, { ...complete, enabled: true });
    expect(await ok.json()).toMatchObject({ success: true });
    // Removing the key of an enabled assistant is refused as well.
    expect((await send("PUT", BASE, { apiKey: null })).status).toBe(400);
    expect(state.row?.assistantApiKey).toMatch(/^enc:v1:/);
  });

  it("drops the old default model when the first provider comes without a model", async () => {
    const stale = {
      assistantModel: "legacy-default-model",
      assistantPriceInput: "5.000000",
      assistantPriceOutput: "25.000000",
      assistantPriceCacheRead: "0.500000",
      assistantPriceCacheWrite: "6.250000",
    };
    Object.assign(state.row ?? {}, stale);
    await send("PUT", BASE, { provider: "google" });
    expect(state.row).toMatchObject({
      assistantProvider: "google",
      assistantModel: null,
      assistantPriceInput: null,
    });

    // An enabled save cannot carry the stale model to the new provider.
    Object.assign(state.row ?? {}, stale, { assistantProvider: null });
    state.lastSet = null;
    const res = await send("PUT", BASE, {
      provider: "google",
      apiKey: KEY,
      enabled: true,
    });
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({
      code: "assistant.incomplete_settings",
    });
    expect(state.lastSet).toBeNull();

    // A model and prices sent along are kept.
    Object.assign(state.row ?? {}, stale, { assistantProvider: null });
    await send("PUT", BASE, {
      provider: "google",
      model: "gemini-4-carbon",
      prices: PRICES,
    });
    expect(state.row).toMatchObject({
      assistantModel: "gemini-4-carbon",
      assistantPriceInput: "2.000000",
    });
  });

  it("keeps the key when it is omitted or blank, clears it on null", async () => {
    await send("PUT", BASE, { apiKey: KEY });
    await send("PUT", BASE, { apiKey: "  ", enabled: false });
    await send("PUT", BASE, { effort: "high" });
    expect((await (await send("GET", BASE)).json()).hasApiKey).toBe(true);
    await send("PUT", BASE, { apiKey: null });
    expect(state.row?.assistantApiKey).toBeNull();
    expect((await (await send("GET", BASE)).json()).hasApiKey).toBe(false);
  });

  it("stores the organization context trimmed and clears it when blank", async () => {
    await send("PUT", BASE, { orgContext: "  Example Org runs funds.  " });
    expect(state.row?.assistantOrgContext).toBe("Example Org runs funds.");
    expect((await (await send("GET", BASE)).json()).orgContext).toBe(
      "Example Org runs funds."
    );
    await send("PUT", BASE, { effort: "low" });
    expect(state.row?.assistantOrgContext).toBe("Example Org runs funds.");
    await send("PUT", BASE, { orgContext: "   " });
    expect(state.row?.assistantOrgContext).toBeNull();
    await send("PUT", BASE, { orgContext: "Again." });
    await send("PUT", BASE, { orgContext: null });
    expect(state.row?.assistantOrgContext).toBeNull();
  });

  it("rejects an organization context over 4000 characters", async () => {
    const res = await send("PUT", BASE, { orgContext: "x".repeat(4001) });
    expect(res.status).toBe(400);
    expect(state.lastSet).toBeNull();
    const ok = await send("PUT", BASE, { orgContext: "x".repeat(4000) });
    expect(await ok.json()).toMatchObject({ success: true });
  });
});

describe("GET /ratings", () => {
  const page = {
    ratings: [
      {
        id: "rating-1",
        rating: "down",
        comment: "Wrong rounding",
        answeredAt: "2026-12-01T03:00:42.000Z",
        errorCode: null,
        person: { id: "user-2", name: "Wulan" },
      },
    ],
    nextCursor: "next",
  };

  it("answers a page, 20 by default, with the filter and cursor passed on", async () => {
    ratings.list.mockResolvedValue(page);
    const res = await send("GET", `${BASE}/ratings`);
    expect(await res.json()).toEqual(page);
    await send("GET", `${BASE}/ratings?rating=down&cursor=next&limit=50`);
    expect(ratings.list.mock.calls).toEqual([
      [{ limit: 20 }],
      [{ rating: "down", cursor: "next", limit: 50 }],
    ]);
  });

  it("rejects a limit outside 1..50 and an unknown rating", async () => {
    for (const q of ["limit=0", "limit=51", "limit=a", "rating=bad"]) {
      expect((await send("GET", `${BASE}/ratings?${q}`)).status, q).toBe(400);
    }
    expect(ratings.list).not.toHaveBeenCalled();
  });

  it("answers 400 invalid_cursor to a cursor that does not decode", async () => {
    const { InvalidCursorError } = await import("@/lib/keyset");
    ratings.list.mockRejectedValue(new InvalidCursorError());
    const res = await send("GET", `${BASE}/ratings?cursor=junk`);
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ code: "invalid_cursor" });
  });
});

describe("activity log", () => {
  it("records which fields changed, never the key or the prices", async () => {
    await send("PUT", BASE, { ...complete, enabled: true });
    await send("PUT", BASE, { dailyCapUsd: 2 });
    await send("PUT", BASE, {
      model: "gemini-4-carbon",
      prices: { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 },
    });
    await send("PUT", BASE, {
      prices: { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 },
    });
    await send("PUT", BASE, { apiKey: "  ", enabled: false });
    await send("PUT", BASE, { apiKey: null, provider: "openai" });
    await send("PUT", BASE, { baseUrl: "https://proxy.example.invalid/v1" });
    const calls = activity.record.mock.calls.map(([arg]) => arg);
    const flags = (name: string) => calls.map((c) => c.data[name]);
    // Saves: enable, cap, model+prices, same prices, blank key, provider
    // switch (drops the key), base URL.
    expect(flags("keyChanged")).toEqual([
      "true",
      "false",
      "false",
      "false",
      "false",
      "true",
      "false",
    ]);
    expect(flags("providerChanged")).toEqual([
      "true",
      "false",
      "false",
      "false",
      "false",
      "true",
      "false",
    ]);
    expect(flags("modelChanged")).toEqual([
      "true",
      "false",
      "true",
      "false",
      "false",
      "false",
      "false",
    ]);
    expect(flags("pricesChanged")).toEqual([
      "true",
      "false",
      "true",
      "false",
      "false",
      "false",
      "false",
    ]);
    expect(flags("baseUrlChanged")).toEqual([
      "false",
      "false",
      "false",
      "false",
      "false",
      "false",
      "true",
    ]);
    expect(calls[0]).toMatchObject({
      actorId: "user-1",
      action: "assistant.configured",
      data: {
        enabled: "true",
        model: "gemini-4-hydrogen",
        effort: "medium",
        dailyCapUsd: 1.5,
      },
    });
    expect(calls[1].data.dailyCapUsd).toBe(2);
    for (const call of calls) {
      expect(Object.keys(call.data).sort()).toEqual(
        [
          "baseUrlChanged",
          "dailyCapUsd",
          "effort",
          "enabled",
          "keyChanged",
          "model",
          "modelChanged",
          "orgContextChanged",
          "pricesChanged",
          "providerChanged",
        ].sort()
      );
    }
    const text = JSON.stringify(calls);
    expect(text).not.toContain(KEY);
    expect(text).not.toContain("enc:v1:");
    // Nor the provider value.
    expect(text).not.toContain("google");
    expect(text).not.toContain("example.invalid");
    expect(text).not.toMatch(/"(2\.5|0\.1|0\.2|20|10|4)"/);
  });

  it("records orgContextChanged only when the context changes, never the text", async () => {
    await send("PUT", BASE, { orgContext: "Example Org runs funds." });
    await send("PUT", BASE, { orgContext: "Example Org runs funds." });
    await send("PUT", BASE, { effort: "high" });
    await send("PUT", BASE, { orgContext: "" });
    await send("PUT", BASE, { orgContext: null });
    const calls = activity.record.mock.calls.map(([arg]) => arg);
    expect(calls.map((c) => c.data.orgContextChanged)).toEqual([
      "true",
      "false",
      "false",
      "true",
      "false",
    ]);
    expect(JSON.stringify(calls)).not.toContain("Example Org");
  });

  it("records nothing for a rejected or forbidden save", async () => {
    await send("PUT", BASE, { model: "" });
    await send("PUT", BASE, { enabled: true });
    state.role = "engineer";
    await send("PUT", BASE, { effort: "low" });
    expect(activity.record).not.toHaveBeenCalled();
  });
});

describe("POST /test", () => {
  it("asks for provider, key and model first", async () => {
    const res = await send("POST", `${BASE}/test`);
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({
      code: "assistant.incomplete_settings",
    });
    expect(llm.configs).toEqual([]);
  });

  it("probes tools and structured output with the decrypted key, 512 tokens each", async () => {
    await send("PUT", BASE, complete);
    const model = workingModel();
    llm.model = model;
    const res = await send("POST", `${BASE}/test`);
    expect(await res.json()).toEqual({
      ok: true,
      tools: true,
      structuredOutput: true,
    });
    expect(llm.configs).toEqual([
      {
        provider: "google",
        apiKey: KEY,
        baseUrl: null,
        model: "gemini-4-hydrogen",
      },
    ]);
    expect(model.doGenerateCalls).toHaveLength(2);
    const [toolCall, objectCall] = model.doGenerateCalls;
    expect(toolCall?.toolChoice).toEqual({ type: "tool", toolName: "ping" });
    expect(toolCall?.tools?.map((t) => t.name)).toEqual(["ping"]);
    expect(objectCall?.responseFormat?.type).toBe("json");
    for (const call of model.doGenerateCalls) {
      expect(call.maxOutputTokens).toBe(512);
      expect(call.providerOptions).toEqual(probeOptionsFor("google"));
    }
  });

  it.each([
    [
      "openai",
      "gpt-6-luna",
      { openai: { reasoningEffort: "low", store: false } },
    ],
    [
      "google",
      "gemini-4-hydrogen",
      { google: { thinkingConfig: { thinkingLevel: "low" } } },
    ],
  ])(
    "asks %s for the lowest reasoning in both probes",
    async (provider, model, options) => {
      await send("PUT", BASE, { ...complete, provider, apiKey: KEY, model });
      const mock = workingModel();
      llm.model = mock;
      expect(await (await send("POST", `${BASE}/test`)).json()).toMatchObject({
        ok: true,
      });
      expect(mock.doGenerateCalls).toHaveLength(2);
      for (const call of mock.doGenerateCalls) {
        expect(call.providerOptions).toMatchObject(options);
      }
    }
  );

  it("sends no provider options to an OpenAI-compatible endpoint", async () => {
    await send("PUT", BASE, {
      provider: "openai-compatible",
      apiKey: KEY,
      baseUrl: "https://llm.example.invalid/v1",
      model: "acme-coder-9b",
    });
    const mock = workingModel();
    llm.model = mock;
    await send("POST", `${BASE}/test`);
    for (const call of mock.doGenerateCalls) {
      expect(call.providerOptions ?? {}).toEqual({});
    }
  });

  it("reports an auth failure without the key or the provider's message", async () => {
    await send("PUT", BASE, complete);
    llm.model = failingModel(apiError(401, "invalid x-api-key"));
    const res = await send("POST", `${BASE}/test`);
    const text = await res.text();
    expect(JSON.parse(text)).toEqual({
      ok: false,
      tools: false,
      structuredOutput: false,
      error: "auth",
    });
    expect(text).not.toContain(KEY);
    expect(text).not.toContain("invalid x-api-key");
  });

  it("maps quota, missing model, unreachable and other failures", async () => {
    await send("PUT", BASE, complete);
    const cases: [unknown, string][] = [
      [apiError(403), "auth"],
      [apiError(402), "quota"],
      [apiError(429), "quota"],
      [apiError(400, "Your credit balance is too low"), "quota"],
      [
        apiError(400, "API key not valid. Please pass a valid API key."),
        "auth",
      ],
      [apiError(400, "invalid api_key"), "auth"],
      [apiError(404), "model_not_found"],
      [apiError(undefined), "unreachable"],
      [apiError(500), "failed"],
      [new Error(`boom ${KEY}`), "failed"],
    ];
    for (const [error, expected] of cases) {
      const result = await testAssistantConnection({
        createModel: () => failingModel(error),
      });
      expect(result).toEqual({
        ok: false,
        tools: false,
        structuredOutput: false,
        error: expected,
      });
    }
  });

  it("reports tools working while structured output fails", async () => {
    await send("PUT", BASE, complete);
    const model = new MockLanguageModelV4({
      doGenerate: async (options) => {
        if (!options.tools?.length) {
          return {
            content: [{ type: "text" as const, text: "Sure, here you go" }],
            finishReason: STOP,
            usage: USAGE,
            warnings: [],
          };
        }
        return {
          content: [
            {
              type: "tool-call" as const,
              toolCallId: "call-1",
              toolName: "ping",
              input: '{"ok":true}',
            },
          ],
          finishReason: { unified: "tool-calls", raw: undefined } as const,
          usage: USAGE,
          warnings: [],
        };
      },
    });
    const result = await testAssistantConnection({ createModel: () => model });
    expect(result).toEqual({ ok: true, tools: true, structuredOutput: false });
  });

  it("reports structured output working on a model that rejects tools", async () => {
    await send("PUT", BASE, complete);
    const model = new MockLanguageModelV4({
      doGenerate: async (options) => {
        if (options.tools?.length)
          throw apiError(400, "tools are not supported");
        return {
          content: [{ type: "text" as const, text: '{"ok":true}' }],
          finishReason: STOP,
          usage: USAGE,
          warnings: [],
        };
      },
    });
    const result = await testAssistantConnection({ createModel: () => model });
    expect(result).toEqual({ ok: true, tools: false, structuredOutput: true });
  });

  it("passes the base URL of an OpenAI-compatible endpoint", async () => {
    await send("PUT", BASE, {
      provider: "openai-compatible",
      apiKey: KEY,
      baseUrl: "https://llm.example.invalid/v1",
      model: "acme-coder-9b",
    });
    await send("POST", `${BASE}/test`);
    expect(llm.configs).toEqual([
      {
        provider: "openai-compatible",
        apiKey: KEY,
        baseUrl: "https://llm.example.invalid/v1",
        model: "acme-coder-9b",
      },
    ]);
  });
});

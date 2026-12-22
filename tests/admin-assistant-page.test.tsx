// @vitest-environment happy-dom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { IntlProvider } from "use-intl";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PROVIDER_LABEL_KEYS, PROVIDERS } from "@/lib/assistant/providers";
import messages from "../messages/en.json";

const api = vi.hoisted(() => ({
  save: vi.fn(),
  test: vi.fn(),
  ratings: vi.fn(),
}));

vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock("@/web/api/assistant-settings", () => ({
  getAssistantSettingsQuery: () => ({
    queryKey: ["assistant-settings", "getAssistantSettings"],
    queryFn: () => null,
  }),
  getAssistantUsageQuery: () => ({
    queryKey: ["assistant-settings", "getAssistantUsage"],
    queryFn: () => null,
  }),
  listAssistantRatingsInfiniteQuery: (rating?: "down") => ({
    queryKey: ["assistant-settings", "listAssistantRatings", rating ?? "all"],
    queryFn: ({ pageParam }: { pageParam: string | null }) =>
      api.ratings(rating, pageParam),
    initialPageParam: null as string | null,
    getNextPageParam: (page: { nextCursor: string | null }) => page.nextCursor,
  }),
  saveAssistantSettings: api.save,
  testAssistantConnection: api.test,
}));

const { Route } = await import("../web/routes/$locale/_app/admin.assistant");

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const t = messages.assistantSettings;

type Settings = {
  enabled: boolean;
  provider: string | null;
  hasApiKey: boolean;
  baseUrl: string | null;
  model: string | null;
  effort: string;
  prices: {
    input: number;
    output: number;
    cacheRead: number;
    cacheWrite: number;
  } | null;
  dailyCapUsd: number;
  orgContext: string | null;
};

const SETTINGS: Settings = {
  enabled: false,
  provider: "openai",
  hasApiKey: true,
  baseUrl: null,
  model: "gpt-6.1-sol",
  effort: "medium",
  prices: { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5 },
  dailyCapUsd: 1.5,
  orgContext: null,
};

const USAGE = { rows: [], totalUsd: 0, monthToDateUsd: 0, estimatedRows: 0 };

const RATING = {
  id: "rating-1",
  rating: "down",
  comment: "Wrong rounding\n<b>not bold</b> **not bold**",
  answeredAt: "2026-12-01T03:00:42.000Z",
  errorCode: null as string | null,
  person: { id: "user-2", name: "Wulan" },
};

type Page = { ratings: (typeof RATING)[]; nextCursor: string | null };

const pages = (
  ratings: (typeof RATING)[],
  nextCursor: string | null = null
) => ({ pages: [{ ratings, nextCursor }] as Page[], pageParams: [null] });

let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;

async function render(
  settings: Partial<Settings> = {},
  usage: Partial<typeof USAGE> = {},
  /** Null: not in the cache, so the page asks for them. */
  all: ReturnType<typeof pages> | null = pages([]),
  bad = pages([])
) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity } },
  });
  queryClient.setQueryData(["assistant-settings", "getAssistantSettings"], {
    ...SETTINGS,
    ...settings,
  });
  queryClient.setQueryData(["assistant-settings", "getAssistantUsage"], {
    ...USAGE,
    ...usage,
  });
  const key = ["assistant-settings", "listAssistantRatings"];
  if (all) queryClient.setQueryData([...key, "all"], all);
  queryClient.setQueryData([...key, "down"], bad);
  const Page = Route.options.component as React.ComponentType;
  await act(async () => {
    root.render(
      <QueryClientProvider client={queryClient}>
        <IntlProvider locale="en" messages={messages}>
          <Page />
        </IntlProvider>
      </QueryClientProvider>
    );
  });
}

const byId = (id: string) =>
  container.querySelector<HTMLInputElement>(`#${id}`);

const button = (label: string) =>
  [...container.querySelectorAll("button")].find(
    (b) => b.textContent === label
  );

async function type(el: HTMLInputElement | null, value: string) {
  if (!el) throw new Error("input missing");
  const setter = Object.getOwnPropertyDescriptor(
    HTMLInputElement.prototype,
    "value"
  )?.set;
  await act(async () => {
    setter?.call(el, value);
    el.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

// Dispatched on the form: happy-dom's constraint validation wrongly flags the
// daily cap as a step mismatch of step="0.01", so a click would not submit.
async function submit() {
  await act(async () => {
    container
      .querySelector("form")
      ?.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
  });
}

async function pickProvider(label: string) {
  await act(async () => byId("assistant-provider")?.click());
  const option = [...document.querySelectorAll("[role='option']")].find(
    (o) => o.textContent === label
  ) as HTMLElement | undefined;
  if (!option) throw new Error(`provider option ${label} missing`);
  await act(async () => option.click());
}

async function openAdvanced() {
  await act(async () => button(messages.setup.advancedOptions)?.click());
}

const prices = () =>
  [
    "assistant-price-input",
    "assistant-price-output",
    "assistant-price-cache-read",
    "assistant-price-cache-write",
  ].map((id) => byId(id)?.value);

beforeEach(() => {
  api.save.mockReset();
  api.save.mockResolvedValue({ success: true, message: "Saved" });
  api.test.mockReset();
  api.ratings.mockReset();
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

describe("/admin/assistant", () => {
  it("suggests the provider's models and prefills a known model's prices", async () => {
    await render();
    const model = byId("assistant-model");
    const list = model?.getAttribute("list");
    expect(list).toBeTruthy();
    const options = [
      ...container.querySelectorAll(`datalist#${list} option`),
    ].map((o) => o.getAttribute("value"));
    expect(options).toEqual(["gpt-6.1-sol", "gpt-6-luna"]);

    await openAdvanced();
    expect(prices()).toEqual(["2", "10", "0.1", "2.5"]);
    await type(model, "gpt-6-luna");
    expect(prices()).toEqual(["0.1", "0.5", "0.01", "0.125"]);
    // A free-text model keeps whatever prices are there, editable.
    await type(model, "acme-fine-tune");
    expect(prices()).toEqual(["0.1", "0.5", "0.01", "0.125"]);
    await type(byId("assistant-price-output"), "18");

    await submit();
    expect(api.save).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        provider: "openai",
        model: "acme-fine-tune",
        baseUrl: null,
        prices: { input: 0.1, output: 18, cacheRead: 0.01, cacheWrite: 0.125 },
      })
    );
    expect(api.save.mock.calls[0]?.[0]).not.toHaveProperty("apiKey");
  });

  it("shows the base URL outside Advanced for an OpenAI-compatible endpoint", async () => {
    await render({
      provider: "openai-compatible",
      baseUrl: "https://llm.example.invalid/v1",
      model: "acme-coder-9b",
      prices: null,
    });
    expect(byId("assistant-base-url")?.value).toBe(
      "https://llm.example.invalid/v1"
    );
    expect(byId("assistant-price-input")).toBeNull();
    expect(container.querySelectorAll("datalist option").length).toBe(0);
  });

  it("keeps the base URL under Advanced for the other providers", async () => {
    await render({ provider: "openai", model: "gpt-6-luna" });
    expect(byId("assistant-base-url")).toBeNull();
    await openAdvanced();
    expect(byId("assistant-base-url")?.value).toBe("");
  });

  it("refuses to save with some prices missing and opens Advanced", async () => {
    await render({ prices: null });
    await openAdvanced();
    await type(byId("assistant-price-input"), "1");
    await submit();
    expect(api.save).not.toHaveBeenCalled();
  });

  it("shows each capability the connection test found", async () => {
    api.test.mockResolvedValue({
      ok: true,
      tools: true,
      structuredOutput: false,
    });
    await render();
    await act(async () => button(t.test)?.click());
    const status = container.querySelector("[role='status']")?.textContent;
    expect(status).toContain(`${t.testTools}${t.testSupported}`);
    expect(status).toContain(`${t.testDrafts}${t.testUnsupported}`);
  });

  it("drops a connection test result once the settings it tested change", async () => {
    api.test.mockResolvedValue({
      ok: true,
      tools: true,
      structuredOutput: true,
    });
    await render();
    await act(async () => button(t.test)?.click());
    const status = () =>
      container.querySelector("[role='status']")?.textContent ?? "";
    expect(status()).toContain(t.testTools);
    // Unsaved: the result described the stored settings, not these.
    await pickProvider(t.providerGoogle);
    expect(status()).not.toContain(t.testTools);
    // Saved: still not tested.
    await type(byId("assistant-api-key"), "new-key");
    await type(byId("assistant-model"), "gemini-4-carbon");
    await submit();
    expect(api.save).toHaveBeenCalled();
    await pickProvider(t.providerOpenai);
    await type(byId("assistant-model"), "gpt-6.1-sol");
    expect(status()).not.toContain(t.testTools);
  });

  it("words a failed connection test by its class", async () => {
    api.test.mockResolvedValue({
      ok: false,
      tools: false,
      structuredOutput: false,
      error: "auth",
    });
    await render();
    await act(async () => button(t.test)?.click());
    expect(container.querySelector("[role='status']")?.textContent).toContain(
      t.testErrorAuth
    );
  });

  it("notes estimated costs only when there are some", async () => {
    await render();
    expect(container.textContent).not.toContain(t.estimatedNotice);
    act(() => root.unmount());
    root = createRoot(container);
    await render({}, { estimatedRows: 2 });
    expect(container.textContent).toContain(t.estimatedNotice);
  });

  it("switching provider drops the key, base URL, and a model the new provider doesn't list", async () => {
    await render({
      provider: "openai",
      model: "gpt-6-luna",
      baseUrl: "https://proxy.example.invalid/v1",
      prices: { input: 0.1, output: 0.5, cacheRead: 0.01, cacheWrite: 0.125 },
    });
    expect(container.textContent).toContain(t.set);
    await pickProvider(t.providerGoogle);
    expect(byId("assistant-model")?.value).toBe("");
    const keyBadge = container.querySelector(
      "label[for='assistant-api-key'] + [data-slot='badge']"
    );
    expect(keyBadge?.textContent).toBe(t.notSet);
    expect(container.textContent).toContain(t.apiKeyRequired);
    await openAdvanced();
    expect(byId("assistant-base-url")?.value).toBe("");
    expect(prices()).toEqual(["", "", "", ""]);
    const options = [
      ...container.querySelectorAll(
        "datalist#assistant-model-suggestions option"
      ),
    ].map((o) => o.getAttribute("value"));
    expect(options).toEqual(["gemini-4-carbon", "gemini-4-hydrogen"]);
  });

  it("editing the base URL drops the stored key and asks for a new one", async () => {
    await render({ provider: "openai", baseUrl: null });
    const keyBadge = () =>
      container.querySelector(
        "label[for='assistant-api-key'] + [data-slot='badge']"
      )?.textContent;
    expect(keyBadge()).toBe(t.set);
    await openAdvanced();
    await type(byId("assistant-base-url"), "https://proxy.example.invalid/v1");
    expect(keyBadge()).toBe(t.notSet);
    expect(container.textContent).toContain(t.apiKeyRequired);
    expect(button(t.removeKey)).toBeUndefined();
    await type(byId("assistant-base-url"), "");
    expect(keyBadge()).toBe(t.set);
    expect(container.textContent).not.toContain(t.apiKeyRequired);
  });

  it("sends a key typed after removing the old one and switching provider", async () => {
    await render({ provider: "openai", hasApiKey: true });
    await act(async () => button(t.removeKey)?.click());
    await pickProvider(t.providerGoogle);
    expect(button(t.keepKey)).toBeUndefined();
    await type(byId("assistant-api-key"), "g-typed-key");
    await type(byId("assistant-model"), "gemini-4-carbon");
    await submit();
    expect(api.save).toHaveBeenCalledTimes(1);
    expect(api.save.mock.calls[0]?.[0]).toMatchObject({
      provider: "google",
      apiKey: "g-typed-key",
    });
  });

  it("shows no leftover model before a provider is chosen", async () => {
    await render({
      provider: null,
      hasApiKey: true,
      model: "leftover-model-1",
      prices: null,
    });
    expect(byId("assistant-model")?.value).toBe("");
    // The empty field is not an unsaved change.
    expect(container.textContent).not.toContain(t.testSaveFirst);
    await submit();
    expect(api.save.mock.calls[0]?.[0]).not.toHaveProperty("model");
  });

  it("prefills the prices of a typed model once its provider is picked", async () => {
    await render({
      provider: null,
      hasApiKey: false,
      model: null,
      prices: null,
    });
    await type(byId("assistant-model"), "gpt-6-luna");
    await openAdvanced();
    expect(prices()).toEqual(["", "", "", ""]);
    await pickProvider(t.providerOpenai);
    expect(byId("assistant-model")?.value).toBe("gpt-6-luna");
    expect(prices()).toEqual(["0.1", "0.5", "0.01", "0.125"]);
  });

  it("disables Test connection until the changes are saved", async () => {
    await render();
    expect(button(t.test)?.disabled).toBe(false);
    expect(container.textContent).not.toContain(t.testSaveFirst);
    await type(byId("assistant-model"), "gpt-6-luna");
    expect(button(t.test)?.disabled).toBe(true);
    expect(container.textContent).toContain(t.testSaveFirst);
    await type(byId("assistant-model"), "gpt-6.1-sol");
    expect(button(t.test)?.disabled).toBe(false);
  });

  it("names no other vendor outside the provider choice", async () => {
    await render({ provider: "openai", model: "gpt-6-luna" });
    // The words of the other vendors' labels, e.g. a vendor and its model.
    const others = PROVIDERS.filter((p) => !p.startsWith("openai"));
    for (const label of others.map((p) => t[PROVIDER_LABEL_KEYS[p]])) {
      const words = label
        .split(/[\s()]+/)
        .filter(Boolean)
        .join("|");
      expect(container.innerHTML).not.toMatch(new RegExp(words, "i"));
    }
  });

  const tab = (label: string) =>
    [...container.querySelectorAll<HTMLElement>("[role='tab']")].find(
      (el) => el.textContent === label
    );

  it("says when there are no ratings, for either filter", async () => {
    await render();
    expect(container.textContent).toContain(t.ratingsTitle);
    expect(container.textContent).toContain(t.ratingsEmpty);
    await act(async () => tab(t.ratingsBad)?.click());
    expect(container.textContent).toContain(t.ratingsEmptyBad);
    expect(api.ratings).not.toHaveBeenCalled();
  });

  it("lists rating, comment as plain text, person and date, and filters bad answers", async () => {
    const good = {
      ...RATING,
      id: "rating-2",
      rating: "up",
      comment: null as unknown as string,
      person: { id: "user-3", name: "Bagus" },
    };
    await render({}, {}, pages([good, RATING]), pages([RATING]));
    expect(container.textContent).toContain("Bagus");
    expect(container.textContent).toContain(t.ratingsUp);
    expect(container.textContent).toContain(RATING.comment);
    expect(container.querySelector("td b")).toBeNull();
    expect(container.textContent).toContain("2026");
    expect(container.textContent).not.toContain(t.ratingsFailedAnswer);
    expect(container.querySelector("td a")).toBeNull();

    await act(async () => tab(t.ratingsBad)?.click());
    expect(container.textContent).not.toContain("Bagus");
    expect(container.textContent).toContain("Wulan");
  });

  it("marks a rating of a failed answer", async () => {
    await render(
      {},
      {},
      pages([
        { ...RATING, errorCode: "assistant.failed" },
        { ...RATING, id: "rating-2" },
      ])
    );
    const rows = [...container.querySelectorAll("tbody tr")].map(
      (row) => row.textContent
    );
    expect(rows[0]).toContain(t.ratingsFailedAnswer);
    expect(rows[1]).not.toContain(t.ratingsFailedAnswer);
  });

  it("names the filter for assistive technology", async () => {
    await render();
    expect(
      container.querySelector("[role='tablist']")?.getAttribute("aria-label")
    ).toBe(t.ratingsTitle);
  });

  it("opens without the ratings when they fail to load, and announces it", async () => {
    api.ratings.mockRejectedValue(new Error("offline"));
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: Infinity } },
    });
    const loader = Route.options.loader as unknown as (args: {
      context: { queryClient: QueryClient };
    }) => Promise<unknown>;
    await expect(loader({ context: { queryClient } })).resolves.toBeDefined();
    expect(api.ratings).toHaveBeenCalledOnce();

    await render({}, {}, null);
    await act(() => new Promise((resolve) => setTimeout(resolve)));
    expect(container.querySelector("[role='alert']")?.textContent).toBe(
      t.ratingsLoadFailed
    );
    expect(button(messages.dataTable.retry)).toBeDefined();
    expect(byId("assistant-model")).not.toBeNull();
  });

  it("loads the next page on demand", async () => {
    api.ratings.mockResolvedValue({
      ratings: [
        { ...RATING, id: "rating-9", person: { id: "u9", name: "Sekar" } },
      ],
      nextCursor: null,
    });
    await render({}, {}, pages([RATING], "next-page"));
    await act(async () => button(t.ratingsLoadMore)?.click());
    await act(() => new Promise((resolve) => setTimeout(resolve)));
    expect(api.ratings).toHaveBeenCalledExactlyOnceWith(undefined, "next-page");
    expect(container.textContent).toContain("Sekar");
    expect(button(t.ratingsLoadMore)).toBeUndefined();
  });
});

// @vitest-environment happy-dom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Locale } from "@/i18n/locales";
import { ME_QUERY_KEY } from "@/web/query-client";

// The UI language the server writes pushes in follows the app: sent on load
// when it differs from the stored one, and again after a switch.

const sent = vi.hoisted(() => ({ calls: [] as string[], ok: true }));
vi.mock("@/web/api/profile", () => ({
  setMyLocale: async (locale: string) => {
    sent.calls.push(locale);
    return { success: sent.ok };
  },
}));

const { useStoredLocaleSync } = await import("@/web/locale-sync");

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

function Probe({
  locale,
  stored,
  impersonated,
}: {
  locale: Locale;
  stored: string | null;
  impersonated: boolean;
}) {
  useStoredLocaleSync(locale, stored, impersonated);
  return null;
}

let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
let client: QueryClient;

async function render(
  locale: Locale,
  stored: string | null,
  impersonated = false
) {
  await act(async () => {
    root.render(
      <QueryClientProvider client={client}>
        <Probe locale={locale} stored={stored} impersonated={impersonated} />
      </QueryClientProvider>
    );
  });
  await act(async () => {
    await new Promise((r) => setTimeout(r, 0));
  });
}

beforeEach(() => {
  sent.calls = [];
  sent.ok = true;
  client = new QueryClient();
  client.setQueryData(ME_QUERY_KEY, { user: { id: "u1", locale: "en" } });
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

describe("useStoredLocaleSync", () => {
  it("sends nothing when the stored locale already matches", async () => {
    await render("en", "en");
    expect(sent.calls).toEqual([]);
  });

  it("sends the current locale once when it differs, and updates the cached user", async () => {
    await render("id", "en");
    await render("id", "en");
    await render("id", "en");
    expect(sent.calls).toEqual(["id"]);
    expect(
      (client.getQueryData(ME_QUERY_KEY) as { user: { locale: string } }).user
        .locale
    ).toBe("id");
  });

  it("sends a never-stored locale and a later switch", async () => {
    await render("en", null);
    await render("es", "en");
    expect(sent.calls).toEqual(["en", "es"]);
  });

  it("never writes the user's language from an impersonation session", async () => {
    // The admin's UI language is not the user's.
    await render("id", "en", true);
    await render("zh", "en", true);
    expect(sent.calls).toEqual([]);
  });

  it("does not retry a failed save in a loop", async () => {
    sent.ok = false;
    await render("zh", "en");
    await render("zh", "en");
    expect(sent.calls).toEqual(["zh"]);
  });
});

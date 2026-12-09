// @vitest-environment happy-dom

import { readFileSync } from "node:fs";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { IntlProvider } from "use-intl";
import { afterEach, describe, expect, it, vi } from "vitest";
import messages from "../messages/en.json";

// The mock-time page on an environment without a backend service (a supported
// state): it explains that mock time needs one instead of crashing, and links
// to Settings for people who can edit the environment.

const ENV = "0197f3a0-1b2c-7def-8000-0123456789e1";

const state = vi.hoisted(() => ({
  role: "engineer" as string,
  services: [] as object[],
}));

// Stand in for the route object so the page component reads its params and
// context without a router.
vi.mock("@tanstack/react-router", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  createFileRoute: () => (options: object) => ({
    options,
    useParams: () => ({ projectKey: "ACME", envSlug: "sandbox" }),
    useRouteContext: () => ({ environmentId: ENV, role: state.role }),
  }),
}));
vi.mock("@/i18n/navigation", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  Link: ({ href, children }: { href: string; children?: React.ReactNode }) => (
    <a href={href}>{children}</a>
  ),
}));
vi.mock("@/hooks/use-project-name", () => ({ useProjectName: () => "ACME" }));
vi.mock("@/web/api/environments", () => ({
  getEnvironmentByIdQuery: (id: string) => ({
    queryKey: ["environment", id],
    queryFn: async () => ({
      id,
      name: "ACME Sandbox",
      projectId: "p1",
      services: state.services,
    }),
  }),
}));
// The clock forms are not under test here.
vi.mock(
  "../web/routes/$locale/_app/-components/env/mock-time/mock-time",
  () => ({
    MockTime: () => <p>clock-form</p>,
  })
);

const { Route } = await import(
  "../web/routes/$locale/_app/$projectKey.$envSlug.mock-time"
);
const MockTimePage = (Route as unknown as { options: { component: React.FC } })
  .options.component;

let root: Root | null = null;
let container: HTMLDivElement | null = null;

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  root = null;
  container = null;
});

async function renderPage() {
  const queryClient = new QueryClient();
  await queryClient.prefetchQuery({
    queryKey: ["environment", ENV],
    queryFn: async () => ({
      id: ENV,
      name: "ACME Sandbox",
      projectId: "p1",
      services: state.services,
    }),
  });
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => {
    root?.render(
      <QueryClientProvider client={queryClient}>
        <IntlProvider locale="en" messages={messages} timeZone="UTC">
          <MockTimePage />
        </IntlProvider>
      </QueryClientProvider>
    );
  });
  return container;
}

describe("mock-time page", () => {
  it("mock-time page without a backend explains instead of crashing", async () => {
    state.role = "engineer";
    state.services = [];
    const el = await renderPage();
    expect(el.textContent).toContain(messages.mockTime.noBackend);
    expect(el.textContent).not.toContain("clock-form");
    const link = el.querySelector(
      'a[href="/ACME/sandbox/settings?tab=source"]'
    );
    expect(link).not.toBeNull();
    expect(link?.textContent).toMatch(/\S/);
  });

  it("offers no Settings link to someone who cannot edit the environment", async () => {
    state.role = "qa";
    state.services = [];
    const el = await renderPage();
    expect(el.textContent).toContain(messages.mockTime.noBackend);
    expect(el.querySelector("a")).toBeNull();
  });

  it("shows the clock form when the environment has a backend", async () => {
    state.role = "engineer";
    state.services = [{ role: "backend", serviceName: "acme-api" }];
    const el = await renderPage();
    expect(el.textContent).toContain("clock-form");
    expect(el.textContent).not.toContain(messages.mockTime.noBackend);
  });

  it("words the no-backend messages in every locale", () => {
    for (const locale of ["ar", "en", "es", "id", "zh"]) {
      const own = JSON.parse(
        readFileSync(`messages/${locale}.json`, "utf8")
      ) as Record<string, Record<string, string>>;
      for (const [section, key] of [
        ["mockTime", "noBackend"],
        ["mockTime", "noBackendDescription"],
        ["mockTime", "openSettings"],
        ["actionErrors", "noBackendService"],
        ["runErrors", "noBackendService"],
      ] as const) {
        expect(own[section]?.[key], `${locale} ${section}.${key}`).toMatch(
          /\S/
        );
      }
    }
  });
});

// @vitest-environment happy-dom

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type * as React from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { IntlProvider } from "use-intl";
import { afterEach, describe, expect, it, vi } from "vitest";
import { applyBranding } from "@/i18n/branding";
import enMessages from "../messages/en.json";

const messages = applyBranding(enMessages, {
  appName: "Menara",
  companyName: null,
  allowedEmailDomain: "example.com",
});

const nav = vi.hoisted(() => ({ pathname: "/" }));

vi.mock("@/i18n/navigation", () => ({
  usePathname: () => nav.pathname,
  useSearchParams: () => new URLSearchParams(),
  useRouter: () => ({ push: () => undefined }),
  Link: ({
    href,
    children,
    ...rest
  }: {
    href: string;
    children?: React.ReactNode;
  }) => (
    <a href={href} {...rest}>
      {children}
    </a>
  ),
}));

import {
  getTrailingSegments,
  HeaderBreadcrumb,
} from "@/components/header-breadcrumb";
import { parseNavPath } from "@/lib/nav-path";

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

describe("getTrailingSegments on project pages", () => {
  it.each([
    ["/HMEM/issues", [{ labelKey: "breadcrumbs.issues" }]],
    ["/HMEM/milestones", []],
    ["/HMEM/releases", [{ labelKey: "breadcrumbs.releases" }]],
    ["/HMEM/settings", [{ labelKey: "breadcrumbs.settings" }]],
    ["/HMEM/environments/new", [{ labelKey: "breadcrumbs.newEnvironment" }]],
    ["/HMEM", []],
  ])("%s trails with %j", (path, expected) => {
    const got = getTrailingSegments(parseNavPath(path), null);
    expect(got).toHaveLength(expected.length);
    expect(got).toMatchObject(expected);
  });

  it("links Issues and names the issue on a detail page", () => {
    expect(
      getTrailingSegments(parseNavPath("/HMEM/issues/42"), null)
    ).toMatchObject([
      { href: "/HMEM/issues", labelKey: "breadcrumbs.issues" },
      { label: "HMEM-42" },
    ]);
  });
});

describe("getTrailingSegments on an issue page", () => {
  it("names the issue by its shown key when one is known", () => {
    expect(
      getTrailingSegments(parseNavPath("/ACME/issues/7"), null, "BETA-7")
    ).toMatchObject([{}, { label: "BETA-7" }]);
    expect(
      getTrailingSegments(parseNavPath("/ACME/issues/12"), null, null)
    ).toMatchObject([{}, { label: "ACME-12" }]);
  });
});

describe("getTrailingSegments on a logs page", () => {
  it("a logs page trails with Logs alone", () => {
    expect(
      getTrailingSegments(parseNavPath("/HMEM/dev/services/db/logs"), {
        key: "HMEM",
        slug: "dev",
      } as never)
    ).toEqual([{ kind: "static", labelKey: "breadcrumbs.logs" }]);
  });
});

describe("getTrailingSegments on a run page", () => {
  const env = { key: "HMEM", slug: "dev" } as never;

  it("links History and names the run by its description", () => {
    expect(
      getTrailingSegments(
        parseNavPath("/HMEM/dev/history/r1"),
        env,
        null,
        "Backup database app"
      )
    ).toEqual([
      {
        kind: "static",
        href: "/HMEM/dev/history",
        labelKey: "breadcrumbs.history",
      },
      { kind: "static", label: "Backup database app" },
    ]);
  });

  it("falls back to a generic run label until the run is known", () => {
    expect(
      getTrailingSegments(parseNavPath("/HMEM/dev/history/r1"), env)
    ).toEqual([
      {
        kind: "static",
        href: "/HMEM/dev/history",
        labelKey: "breadcrumbs.history",
      },
      { kind: "static", labelKey: "history.runFallbackTitle" },
    ]);
  });

  it("History itself stays a single crumb", () => {
    expect(getTrailingSegments(parseNavPath("/HMEM/dev/history"), env)).toEqual(
      [{ kind: "static", labelKey: "breadcrumbs.history" }]
    );
  });
});

describe("HeaderBreadcrumb", () => {
  let container: HTMLDivElement;
  let root: ReturnType<typeof createRoot>;

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
  });

  it("shows no environment switcher on a project page", async () => {
    nav.pathname = "/HMEM/releases";
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    await act(async () => {
      root.render(
        <QueryClientProvider client={new QueryClient()}>
          <IntlProvider locale="en" messages={messages}>
            <HeaderBreadcrumb
              environments={[]}
              projects={[{ id: "p1", key: "HMEM", name: "CRM Banking" }]}
              orgRole={"admin" as never}
              projectRoles={{ p1: "engineer" }}
            />
          </IntlProvider>
        </QueryClientProvider>
      );
    });
    const text = container.textContent ?? "";
    expect(text).not.toContain("Select environment");
    expect(text).toContain("CRM Banking");
    expect(text).toContain("Releases");
  });

  it("shows the environment switcher inside an environment", async () => {
    nav.pathname = "/HMEM/dev/deploys";
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    await act(async () => {
      root.render(
        <QueryClientProvider client={new QueryClient()}>
          <IntlProvider locale="en" messages={messages}>
            <HeaderBreadcrumb
              environments={[
                {
                  id: "e1",
                  projectId: "p1",
                  key: "HMEM",
                  slug: "dev",
                  name: "Dev",
                  kind: "dev",
                  hasMailpit: false,
                  serviceRoles: [],
                  projectReleasable: true,
                } as never,
              ]}
              projects={[{ id: "p1", key: "HMEM", name: "CRM Banking" }]}
              orgRole={"admin" as never}
              projectRoles={{ p1: "engineer" }}
            />
          </IntlProvider>
        </QueryClientProvider>
      );
    });
    const text = container.textContent ?? "";
    expect(text).toContain("Dev");
    expect(text).toContain("Deploys");
  });

  it.each([
    ["/servers/019e/terminal", "Terminal"],
    ["/servers/019e/files", "Files"],
    ["/servers/019e", "Edit"],
  ])("names the server sub-page on %s", async (path, label) => {
    nav.pathname = path;
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    await act(async () => {
      root.render(
        <QueryClientProvider client={new QueryClient()}>
          <IntlProvider locale="en" messages={messages}>
            <HeaderBreadcrumb
              environments={[]}
              projects={[]}
              orgRole={"admin" as never}
              projectRoles={{}}
            />
          </IntlProvider>
        </QueryClientProvider>
      );
    });
    const text = container.textContent ?? "";
    expect(text).toContain("Servers");
    expect(text).toContain(label);
    if (label !== "Edit") expect(text).not.toContain("Edit");
  });
});

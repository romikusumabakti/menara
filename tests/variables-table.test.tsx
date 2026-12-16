// @vitest-environment happy-dom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { IntlProvider } from "use-intl";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { applyBranding } from "@/i18n/branding";
import enMessages from "../messages/en.json";
import { stubTableLayout } from "./support/table-layout";

const messages = applyBranding(enMessages, {
  appName: "Menara",
  companyName: null,
  allowedEmailDomain: "example.com",
});

// The variables list: the shared data table, all rows on one page, search by
// name, a Kind filter, and row actions pinned to the end so they never sit
// off-screen behind a horizontal scroll.

vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock("@/web/api/session", () => ({
  useMe: () => ({ orgRole: "engineer" }),
}));
vi.mock("@/i18n/navigation", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), back: vi.fn() }),
  usePathname: () => "/ACME/dev/settings",
  useSearchParams: () => new URLSearchParams(),
  Link: ({ href, children }: { href: string; children?: React.ReactNode }) => (
    <a href={href}>{children}</a>
  ),
}));

import { DialogProvider } from "@/components/dialog-provider";
import { ProjectRoleProvider } from "@/components/project-role";
import { VariablesClient } from "../web/routes/$locale/_app/-components/env/variables/variables-client";

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const ENGINEER = "engineer" as const;
const t = messages.variables;
const variable = (i: number) => ({
  name: `${i % 2 ? "API" : "DB"}_SETTING_${String(i).padStart(2, "0")}`,
  kind: i % 3 === 0 ? ("secret" as const) : ("plain" as const),
  value: i % 3 === 0 ? null : "x".repeat(120),
  escrow: false,
  updatedAt: new Date("2026-12-01T00:00:00Z").toISOString(),
  updatedByName: "Ana Example",
});

let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;

async function render(count: number) {
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => {
    root.render(
      <QueryClientProvider client={new QueryClient()}>
        <IntlProvider locale="en" messages={messages} timeZone="UTC">
          <DialogProvider>
            <ProjectRoleProvider role={ENGINEER}>
              <VariablesClient
                environmentId="0197f3a0-1b2c-7def-8000-0123456789e1"
                listing={
                  {
                    envFileManaged: false,
                    hasServices: true,
                    variables: Array.from({ length: count }, (_, i) =>
                      variable(i + 1)
                    ),
                  } as never
                }
              />
            </ProjectRoleProvider>
          </DialogProvider>
        </IntlProvider>
      </QueryClientProvider>
    );
  });
}

// The table is virtualized in a bounded region; happy-dom has no layout, so
// give the region room for every row (60 rows x 48px).
let restoreLayout: () => void;
beforeEach(() => {
  restoreLayout = stubTableLayout({ regionHeight: () => 4000 });
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  restoreLayout();
});

const bodyRows = () => [...container.querySelectorAll("tbody tr")];

it("shows every variable, without a pager, and counts them", async () => {
  await render(60);
  expect(bodyRows()).toHaveLength(60);
  expect(container.textContent).not.toMatch(/Rows per page|Page \d+ of/);
  expect(container.textContent).toContain("60 variables");
});

it("uses a fixed layout with the row actions pinned to the end", async () => {
  await render(3);
  const table = container.querySelector("table")?.className ?? "";
  expect(table).toContain("table-fixed");
  // A floor width: below it the wrapper scrolls (actions stay pinned)
  // instead of squeezing the Value column to nothing.
  expect(table).toMatch(/min-w-\[\d+px\]/);
  for (const row of bodyRows()) {
    const last = row.querySelector("td:last-child");
    expect(last?.className).toContain("sticky");
    expect(last?.querySelector("button")).not.toBeNull();
  }
});

it("filters by name from the search box", async () => {
  await render(10);
  const input = container.querySelector<HTMLInputElement>(
    `input[placeholder="${t.searchPlaceholder}"]`
  );
  expect(input).not.toBeNull();
  await act(async () => {
    const set = Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      "value"
    )?.set;
    set?.call(input, "API");
    input?.dispatchEvent(new Event("input", { bubbles: true }));
  });
  expect(bodyRows()).toHaveLength(5);
});

it("offers a Kind filter", async () => {
  await render(3);
  const kind = [...container.querySelectorAll("button")].find(
    (b) => b.textContent?.trim() === t.colKind
  );
  expect(kind).toBeTruthy();
});

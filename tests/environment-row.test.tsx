// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { IntlProvider } from "use-intl";
import { afterEach, describe, expect, it, vi } from "vitest";
import messages from "../messages/en.json";

vi.mock("@/i18n/navigation", async (importOriginal) => ({
  ...(await importOriginal<object>()),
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

// Render the tooltip label inline so the test can read it without a hover.
vi.mock("@/components/ui/tooltip", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  TooltipHint: ({
    label,
    children,
  }: {
    label: React.ReactNode;
    children: React.ReactNode;
  }) => (
    <>
      <span data-testid="hint">{label}</span>
      {children}
    </>
  ),
}));

import { EnvironmentRow } from "@/components/environment-row";

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const env = {
  id: "e1",
  slug: "dev",
  name: "ACME Dev",
  kind: "dev",
  url: null,
  dbType: null,
  dbName: null,
  owner: null,
};

let root: Root | null = null;
let container: HTMLDivElement | null = null;

function render(activity: unknown) {
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  act(() => {
    root?.render(
      <IntlProvider locale="en" timeZone="UTC" messages={messages}>
        <EnvironmentRow
          env={env as never}
          projectKey="ACME"
          activity={activity as never}
        />
      </IntlProvider>
    );
  });
  return container;
}

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  root = null;
  container = null;
});

describe("EnvironmentRow activity", () => {
  it("shows the relative time as a <time> with the absolute time as title", () => {
    const c = render({
      runAt: "2026-12-01T10:00:00.000Z",
      status: "success",
    });
    const time = c.querySelector("a time");
    expect(time).not.toBeNull();
    expect(time?.getAttribute("datetime")).toBe("2026-12-01T10:00:00.000Z");
    expect(time?.getAttribute("title")).toContain("Dec 1, 2026");
    // the tooltip carries the absolute time, not the visible relative text
    const hint = c.querySelector("[data-testid=hint]")?.textContent ?? "";
    expect(hint).toMatch(/^Last run Dec 1, 2026/);
  });

  it("shows the no-runs text when there is no activity", () => {
    const c = render(null);
    const link = [...c.querySelectorAll("a")].find(
      (a) => a.textContent === messages.home.noRuns
    );
    expect(link).toBeDefined();
    expect(c.querySelector("time")).toBeNull();
    expect(c.querySelector("[data-testid=hint]")?.textContent).toBe(
      messages.home.noRuns
    );
  });
});

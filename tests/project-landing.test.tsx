// @vitest-environment happy-dom
import { readFileSync } from "node:fs";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { IntlProvider } from "use-intl";
import { afterEach, describe, expect, it } from "vitest";
import { EnvironmentStatusDot } from "@/components/nav/environment-status-dot";
import { PageHeader } from "@/components/page-header";
import messages from "../messages/en.json";

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement | undefined;
let root: ReturnType<typeof createRoot>;

async function render(ui: React.ReactNode) {
  const el = document.createElement("div");
  container = el;
  document.body.append(el);
  root = createRoot(el);
  await act(async () => {
    root.render(
      <IntlProvider locale="en" messages={messages} timeZone="UTC">
        {ui}
      </IntlProvider>
    );
  });
  return el;
}

afterEach(() => {
  if (!container) return;
  act(() => root.unmount());
  container.remove();
});

// The landing route needs the router and its loaders; like the other
// project-grid checks (tests/ui-polish.test.tsx) it is checked at source level.
const LANDING = readFileSync(
  "web/routes/$locale/_app/$projectKey.index.tsx",
  "utf8"
);

const ROW = readFileSync("components/environment-row.tsx", "utf8");

describe("project landing", () => {
  it("shows each environment's status on its row", () => {
    expect(LANDING).toMatch(
      /<EnvironmentRowList[\s\S]*?lastActivity=\{lastActivity\}/
    );
    expect(ROW).toMatch(
      /<EnvironmentStatusDot[^>]*?activity=\{activity \?\? null\}/
    );
    expect(ROW).toMatch(/activity=\{lastActivity\[env\.id\] \?\? null\}/);
  });

  it("shows the project key beside the title", () => {
    expect(LANDING).toMatch(/<PageHeader[\s\S]*?badge=\{/);
    expect(LANDING).not.toContain("-mt-2");
  });
});

describe("EnvironmentStatusDot", () => {
  it("labels a down environment", async () => {
    const checkedAt = new Date().toISOString();
    const el = await render(
      <EnvironmentStatusDot
        activity={null}
        health={{
          status: "down",
          since: checkedAt,
          checkedAt,
          latest: {
            checkedAt,
            checks: [{ kind: "url", ok: false, code: "refused" }],
          },
        }}
      />
    );
    const dot = el.querySelector('[role="img"]');
    expect(dot?.getAttribute("aria-label")).toMatch(/^Down/);
    expect(dot?.className).toContain("z-10");
  });
});

describe("PageHeader", () => {
  it("renders a badge next to the title", async () => {
    const el = await render(
      <PageHeader title="ACME Portal" badge={<span>ACME</span>} />
    );
    const h1 = el.querySelector("h1");
    expect(h1?.parentElement?.textContent).toContain("ACME");
    expect(h1?.parentElement?.className).toContain("items-center");
  });
});

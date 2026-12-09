// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { IntlProvider } from "use-intl";
import { afterEach, describe, expect, it, vi } from "vitest";
import messages from "../messages/en.json";

// The header's active-runs indicator and Home's running rail open a running
// run's page (no dialog).

const RUN = "0197f3a0-1b2c-7def-8000-0000000000c1";
const RUN_HREF = `/ACME/qa/history/${RUN}`;

vi.mock("@/components/active-runs-provider", () => ({
  useActiveRuns: () => [
    {
      id: RUN,
      environmentId: "e1",
      description: "Backup database acme_qa",
      runAt: new Date("2026-12-09T01:00:00Z"),
      environment: {
        id: "e1",
        name: "QA",
        slug: "qa",
        project: { key: "ACME", name: "Acme" },
      },
    },
  ],
}));
vi.mock("@/i18n/navigation", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }),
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

const { ActiveRunsIndicator } = await import(
  "@/components/active-runs-indicator"
);
const { RunningRail } = await import(
  "@/web/routes/$locale/_app/-components/home/running-rail"
);

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;

async function render(node: React.ReactNode) {
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => {
    root.render(
      <IntlProvider locale="en" messages={messages} timeZone="UTC">
        {node}
      </IntlProvider>
    );
  });
}

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

describe("running runs open their page", () => {
  it("active-runs indicator links each run to its page", async () => {
    await render(<ActiveRunsIndicator />);
    const trigger = container.querySelector<HTMLButtonElement>("button");
    await act(async () => trigger?.click());
    const link = document.querySelector<HTMLAnchorElement>(
      `a[href="${RUN_HREF}"]`
    );
    expect(link?.textContent).toContain("Backup database acme_qa");
  });

  it("running rail links to the run page", async () => {
    await render(<RunningRail />);
    const link = container.querySelector<HTMLAnchorElement>(
      `a[href="${RUN_HREF}"]`
    );
    expect(link?.textContent).toContain("Backup database acme_qa");
    expect(container.querySelector("li button")).toBeNull();
  });
});

// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { IntlProvider } from "use-intl";
import { afterEach, describe, expect, it, vi } from "vitest";
import messages from "../messages/en.json";

vi.mock("@/i18n/navigation", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  Link: ({ children, ...rest }: React.ComponentProps<"a">) => (
    <a {...rest}>{children}</a>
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

import { EnvironmentRunning } from "@/components/environment-running";

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

type Kind = "live" | "failed" | "deploying" | "never";
const target = (componentKey: string, kind: Kind, liveTag: string | null) => ({
  componentKey,
  tag: liveTag,
  status: { kind, liveTag },
});

let root: Root;
let container: HTMLDivElement;

function render(items: ReturnType<typeof target>[] | "loading" | undefined) {
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  act(() =>
    root.render(
      <IntlProvider locale="en" timeZone="UTC" messages={messages}>
        <EnvironmentRunning items={items as never} href="/ACME/dev" />
      </IntlProvider>
    )
  );
  return {
    text: container.querySelector('[data-slot="running"]')?.textContent,
    kind: container
      .querySelector('[data-slot="running"]')
      ?.getAttribute("data-status"),
    hints: [...container.querySelectorAll("[data-testid=hint] li")].map(
      (li) => li.textContent
    ),
  };
}

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

describe("EnvironmentRunning", () => {
  it("shows the one tag that runs", () => {
    const cell = render([target("web", "live", "v7")]);
    expect(cell).toEqual({
      text: "v7",
      kind: "live",
      hints: ["web · v7 · Live"],
    });
  });

  it("counts a tag shared by several services once", () => {
    const cell = render([
      target("api", "live", "v7"),
      target("web", "live", "v7"),
    ]);
    expect(cell.text).toBe("v7");
    expect(cell.hints).toHaveLength(2);
  });

  it("puts the most serious target first and counts the other versions", () => {
    const cell = render([
      target("api", "live", "v7"),
      target("jobs", "never", null),
      target("web", "failed", "v6"),
      target("worker", "deploying", "v5"),
    ]);
    expect(cell.text).toBe("v6+3");
    expect(cell.kind).toBe("failed");
    expect(cell.hints).toEqual([
      "web · v6 · Failed",
      "worker · v5 · Deploying",
      "jobs · Not deployed",
      "api · v7 · Live",
    ]);
  });

  it("words a target that never deployed", () => {
    expect(render([target("web", "never", null)]).text).toBe("Not deployed");
  });

  it("stays empty without targets and when the read failed", () => {
    expect(render([]).text).toBeUndefined();
    act(() => root.unmount());
    container.remove();
    expect(render(undefined).text).toBeUndefined();
  });

  it("holds its place while loading", () => {
    render("loading");
    expect(container.querySelector('[data-slot="skeleton"]')).not.toBeNull();
  });
});

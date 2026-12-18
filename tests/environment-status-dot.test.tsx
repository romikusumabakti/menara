// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { IntlProvider } from "use-intl";
import { expect, it, vi } from "vitest";
import type { EnvironmentHealth, HealthCheck } from "@/lib/health/types";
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

const { EnvironmentStatusDot } = await import(
  "@/components/nav/environment-status-dot"
);

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const NOW = new Date("2026-12-18T12:00:00Z");
const minutesAgo = (n: number) => new Date(NOW.getTime() - n * 60_000);

function health(
  status: EnvironmentHealth["status"],
  checks: HealthCheck[],
  over: Partial<EnvironmentHealth> = {}
): EnvironmentHealth {
  const checkedAt = minutesAgo(3).toISOString();
  return {
    status,
    since: minutesAgo(30).toISOString(),
    checkedAt,
    latest: { checkedAt, checks },
    ...over,
  };
}

async function render(props: {
  health: EnvironmentHealth | null;
  activity?: { status: string; runAt: string } | null;
  href?: string;
  stoppedBy?: string;
}) {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  await act(async () => {
    root.render(
      <IntlProvider locale="en" messages={messages} timeZone="UTC" now={NOW}>
        <EnvironmentStatusDot
          health={props.health}
          activity={(props.activity ?? null) as never}
          href={props.href}
          stoppedBy={props.stoppedBy}
        />
      </IntlProvider>
    );
  });
  return {
    container,
    dispose: () => {
      act(() => root.unmount());
      container.remove();
    },
  };
}

const label = (c: HTMLElement) =>
  c.querySelector("[aria-label]")?.getAttribute("aria-label");

it("with href, the status icon is a link to the row's target, out of the tab order", async () => {
  const { container, dispose } = await render({
    href: "/ACME/dev",
    health: health("down", [{ kind: "url", ok: false, code: "refused" }]),
  });
  const link = container.querySelector("a[href='/ACME/dev']");
  expect(link).not.toBeNull();
  expect(link?.getAttribute("tabindex")).toBe("-1");
  expect(link?.getAttribute("aria-label")).toMatch(/^Down/);
  dispose();
});

it("up shows a green check", async () => {
  const { container, dispose } = await render({
    health: health("up", [{ kind: "url", ok: true }]),
  });
  expect(container.querySelector("svg.text-success")).not.toBeNull();
  expect(label(container)).toBe("Up · checked 3 minutes ago");
  dispose();
});

it("down shows a red cross and names the failing checks", async () => {
  const { container, dispose } = await render({
    health: health("down", [
      { kind: "url", ok: false, code: "refused" },
      { kind: "service", role: "backend", state: "stopped" },
      { kind: "service", role: "db", state: "running" },
    ]),
  });
  expect(container.querySelector("svg.text-destructive")).not.toBeNull();
  expect(label(container)).toBe(
    "Down · URL: connection refused · Backend: stopped · checked 3 minutes ago"
  );
  dispose();
});

it("unknown, stopped and not monitored show the neutral dot", async () => {
  for (const h of [
    health("unknown", []),
    health("stopped", [], {
      stoppedOnPurpose: [{ role: "backend", byUserId: "u1", at: "" }],
    }),
    null,
  ]) {
    const { container, dispose } = await render({ health: h });
    expect(container.querySelector("svg.text-success")).toBeNull();
    expect(container.querySelector("svg.text-destructive")).toBeNull();
    expect(container.querySelector(".rounded-full")).not.toBeNull();
    dispose();
  }
});

it("unknown names the checks that failed to run", async () => {
  const { container, dispose } = await render({
    health: health("unknown", [
      { kind: "service", role: "backend", state: "unknown" },
    ]),
  });
  expect(label(container)).toBe(
    "Status unknown · Backend: check failed · checked 3 minutes ago"
  );
  dispose();
});

it("stopped names who stopped it most recently and when", async () => {
  const stopped = health("stopped", [], {
    stoppedOnPurpose: [
      { role: "frontend", byUserId: "u2", at: minutesAgo(300).toISOString() },
      { role: "backend", byUserId: "u1", at: minutesAgo(120).toISOString() },
      { role: "worker", byUserId: "u3", at: minutesAgo(240).toISOString() },
    ],
  });
  const named = await render({ health: stopped, stoppedBy: "Ana" });
  expect(label(named.container)).toBe("Stopped by Ana · 2 hours ago");
  named.dispose();
  const anonymous = await render({ health: stopped });
  expect(label(anonymous.container)).toBe("Stopped on purpose · 2 hours ago");
  anonymous.dispose();
});

it("not monitored has no tooltip", async () => {
  const { container, dispose } = await render({ health: null });
  expect(container.querySelector("[aria-label]")).toBeNull();
  dispose();
});

it("a run in progress shows the spinner whatever the health", async () => {
  const { container, dispose } = await render({
    health: health("down", [{ kind: "url", ok: false, code: "refused" }]),
    activity: { status: "started", runAt: NOW.toISOString() },
  });
  expect(container.querySelector("svg.animate-spin")).not.toBeNull();
  expect(container.querySelector("svg.text-destructive")).toBeNull();
  expect(label(container)).toBe("Running now");
  dispose();
});

it("a failed or succeeded last run does not change the dot", async () => {
  const { container, dispose } = await render({
    health: null,
    activity: { status: "failed", runAt: NOW.toISOString() },
  });
  expect(container.querySelector("svg.text-destructive")).toBeNull();
  expect(container.querySelector("[aria-label]")).toBeNull();
  dispose();
});

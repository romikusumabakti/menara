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

import { favorite, WithFavorites } from "./support/favorites-client";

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

function render(
  activity: unknown,
  favorites: ReturnType<typeof favorite>[] = [],
  over: Record<string, unknown> = {},
  running?: unknown
) {
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  act(() => {
    root?.render(
      <IntlProvider locale="en" timeZone="UTC" messages={messages}>
        <WithFavorites favorites={favorites}>
          <EnvironmentRow
            env={{ ...env, ...over } as never}
            projectKey="ACME"
            activity={activity as never}
            running={running as never}
          />
        </WithFavorites>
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
    // (the favorite star's tooltip is also a hint, so look through all of them)
    const hints = [...c.querySelectorAll("[data-testid=hint]")].map(
      (h) => h.textContent ?? ""
    );
    expect(hints.some((h) => /^Last run Dec 1, 2026/.test(h))).toBe(true);
  });

  it("words a failed last run as a destructive 'Deploy failed' text", () => {
    const c = render({
      runAt: new Date(Date.now() - 2 * 86_400_000).toISOString(),
      status: "failed",
      kind: "deploy",
    });
    const link = [...c.querySelectorAll("a")].find((a) =>
      a.querySelector("time")
    );
    expect(link?.textContent).toBe("Deploy failed · 2 days ago");
    expect(link?.className).toContain("text-destructive");
    expect(link?.className).not.toContain("text-muted-foreground");
  });

  it("names the kind of a failed backup, and stays neutral without a kind", () => {
    const failed = (kind: string | null) =>
      render({
        runAt: new Date(Date.now() - 2 * 86_400_000).toISOString(),
        status: "failed",
        kind,
      });
    const text = (c: HTMLElement) =>
      [...c.querySelectorAll("a")].find((a) => a.querySelector("time"))
        ?.textContent;
    expect(text(failed("backup"))).toBe("Backup failed · 2 days ago");
    act(() => root?.unmount());
    container?.remove();
    expect(text(failed(null))).toBe("Last run failed · 2 days ago");
  });

  it("keeps the neutral relative time after a success", () => {
    const c = render({
      runAt: new Date(Date.now() - 2 * 86_400_000).toISOString(),
      status: "success",
    });
    const link = [...c.querySelectorAll("a")].find((a) =>
      a.querySelector("time")
    );
    expect(link?.textContent).toBe("2 days ago");
    expect(link?.className).toContain("text-muted-foreground");
  });

  it("shows the no-runs text when there is no activity", () => {
    const c = render(null);
    const link = [...c.querySelectorAll("a")].find(
      (a) => a.textContent === messages.home.noRuns
    );
    expect(link).toBeDefined();
    expect(c.querySelector("time")).toBeNull();
    expect(
      [...c.querySelectorAll("[data-testid=hint]")].map((h) => h.textContent)
    ).toContain(messages.home.noRuns);
  });

  // The star sits after the activity text (whose width varies per row), right
  // before the chevron, so it lines up across rows at every width.
  it("puts the star after the activity text, right before the chevron", () => {
    const c = render({
      runAt: "2026-12-01T10:00:00.000Z",
      status: "success",
    });
    const star = c.querySelector(
      `button[aria-label="${messages.environments.addFavorite}"]`
    );
    const time = c.querySelector("a time");
    const chevron = c.querySelector("svg.lucide-chevron-right");
    if (!star || !time || !chevron) throw new Error("no star, time or chevron");
    const follows = (a: Node, b: Node) =>
      Boolean(a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING);
    expect(follows(time, star)).toBe(true);
    expect(follows(star, chevron)).toBe(true);
  });

  it("shows the star pressed for a starred environment and unpressed otherwise", () => {
    const starred = render(null, [favorite("e1")]);
    const pressed = starred.querySelector(
      `button[aria-label="${messages.environments.removeFavorite}"]`
    );
    expect(pressed?.getAttribute("aria-pressed")).toBe("true");
    act(() => root?.unmount());
    container?.remove();
    const plain = render(null);
    const star = plain.querySelector(
      `button[aria-label="${messages.environments.addFavorite}"]`
    );
    expect(star?.getAttribute("aria-pressed")).toBe("false");
  });
});

describe("EnvironmentRow status dot", () => {
  const at = (iso: string) => ({
    status: "stopped",
    since: iso,
    checkedAt: iso,
    latest: { checkedAt: iso, checks: [] },
  });

  it("names the owner when the owner made the most recent stop", () => {
    const owner = { id: "u1", name: "Ana" };
    const health = (latestBy: string) => ({
      ...at("2026-12-18T01:00:00.000Z"),
      stoppedOnPurpose: [
        { role: "backend", byUserId: "u1", at: "2026-12-18T01:00:00.000Z" },
        {
          role: "frontend",
          byUserId: latestBy,
          at: "2026-12-18T02:00:00.000Z",
        },
      ],
    });
    const byOwner = render(null, [], { owner, health: health("u1") });
    expect(
      byOwner.querySelector("[aria-label^='Stopped by Ana']")
    ).not.toBeNull();
    act(() => root?.unmount());
    container?.remove();
    const byOther = render(null, [], { owner, health: health("u2") });
    expect(byOther.querySelector("[aria-label^='Stopped by']")).toBeNull();
    expect(
      byOther.querySelector("[aria-label^='Stopped on purpose']")
    ).not.toBeNull();
  });
});

describe("EnvironmentRow running version", () => {
  const db = { dbType: "postgres", dbName: "app" };
  const items = [
    { componentKey: "web", status: { kind: "live", liveTag: "v7" } },
  ];
  const cell = (c: HTMLElement) => c.querySelector('[data-slot="running"]');

  it("shows its own environment's version and keeps the DB type in reach", () => {
    const c = render(null, [], db, { isPending: false, data: { e1: items } });
    expect(cell(c)?.textContent).toBe("v7");
    expect(cell(c)?.getAttribute("href")).toBe("/ACME/dev");
    expect(c.querySelector("code")?.title).toBe("PostgreSQL · app");
  });

  it("keeps the row when the read failed or holds nothing for it", () => {
    const c = render(null, [], db, { isPending: false });
    expect(cell(c)).toBeNull();
    expect(c.querySelector("code")?.textContent).toBe("app");
  });

  it("shows no version where the list does not ask for it", () => {
    const c = render(null, [], db);
    expect(cell(c)).toBeNull();
    expect(c.querySelector("code")?.title).toBe("app");
  });
});

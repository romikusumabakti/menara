// @vitest-environment happy-dom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { IntlProvider } from "use-intl";
import { afterEach, describe, expect, it } from "vitest";
import { getEnvironmentKpisQuery } from "@/web/api/runs";
import messages from "../messages/en.json";
import {
  DashboardKpis,
  DashboardKpisSkeleton,
} from "../web/routes/$locale/_app/-components/env/dashboard-kpis";

// The dashboard's KPI strip: one compact row of four items — last backup,
// last restore, last mock time and the 7-day activity.

const ENV = "e1";
const k = messages.dashboard.kpis;

let root: Root;
let container: HTMLDivElement;

const run = (over: Record<string, unknown> = {}) => ({
  id: "r1",
  status: "success",
  runAt: "2026-11-10T08:03:00.000Z",
  errorMessage: null,
  errorCode: null,
  errorParams: null,
  ...over,
});

const baseKpis = {
  lastBackup: run(),
  lastRestore: null,
  lastMock: run({
    status: "failed",
    runAt: "2026-11-09T10:03:00.000Z",
    errorMessage: "raw text",
    errorCode: "diskFull",
    errorParams: {
      server: "db-1",
      host: "192.0.2.10",
      path: "/backups",
      freeBytes: 1024,
    },
  }),
  totalRuns7d: 12,
  successRate7d: 92,
  prevTotalRuns7d: 10,
  dailyRuns: [1, 2, 0, 3, 2, 1, 3],
};

async function mount(kpis: unknown = baseKpis) {
  const queryClient = new QueryClient();
  queryClient.setQueryData(
    getEnvironmentKpisQuery(ENV).queryKey,
    kpis as never
  );
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () =>
    root.render(
      <QueryClientProvider client={queryClient}>
        <IntlProvider
          locale="en"
          messages={messages}
          timeZone="UTC"
          now={new Date("2026-11-10T10:03:00Z")}
        >
          <DashboardKpis environmentId={ENV} />
        </IntlProvider>
      </QueryClientProvider>
    )
  );
}

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  document.body.innerHTML = "";
});

const items = () => [
  ...container.querySelectorAll<HTMLElement>('[data-slot="kpi-item"]'),
];

async function tooltipOf(item: HTMLElement): Promise<string> {
  const trigger = item.querySelector<HTMLElement>(
    '[data-slot="tooltip-trigger"]'
  );
  if (!trigger) throw new Error("no tooltip trigger");
  await act(async () => {
    trigger.focus();
    await new Promise((r) => setTimeout(r, 0));
  });
  return (
    document.body.querySelector('[data-slot="tooltip-content"]')?.textContent ??
    ""
  );
}

describe("DashboardKpis strip", () => {
  it("is one row of four items in one card", async () => {
    await mount();
    expect(container.querySelectorAll('[data-slot="card"]')).toHaveLength(1);
    expect(items().map((i) => i.querySelector("dt")?.textContent)).toEqual([
      k.lastBackup,
      k.lastRestore,
      k.lastMock,
      k.activity7d,
    ]);
    const [backup, restore] = items();
    expect(backup?.querySelector("time")?.textContent).toBe("2 hours ago");
    expect(restore?.textContent).toContain(k.never);
  });

  it("the time tooltip gives the exact time", async () => {
    await mount();
    const [backup] = items();
    const text = await tooltipOf(backup as HTMLElement);
    expect(text).toContain("Nov 10, 2026, 8:03 AM");
  });

  it("a failed run's tooltip adds the coded error text, not the raw message", async () => {
    await mount();
    const mock = items()[2] as HTMLElement;
    const text = await tooltipOf(mock);
    expect(text).toContain("Nov 9, 2026, 10:03 AM");
    expect(text).toContain("The disk on db-1 (192.0.2.10) is full");
    expect(text).not.toContain("raw text");
  });

  it("activity shows the count, a sparkline and the success rate", async () => {
    await mount();
    const activity = items()[3] as HTMLElement;
    expect(activity.textContent).toContain("12");
    expect(activity.textContent).toContain(k.runs);
    expect(
      activity.querySelector(`[aria-label="${k.sparklineLabel}"]`)
    ).not.toBeNull();
    expect(activity.textContent).toContain(
      k.successRate.replace("{pct}", "92")
    );
  });

  it("activity uses two lines: count and short delta, then sparkline and success rate", async () => {
    await mount();
    const activity = items()[3] as HTMLElement;
    const lines = [
      ...activity.querySelectorAll<HTMLElement>('[data-slot="activity-line"]'),
    ];
    expect(lines).toHaveLength(2);
    const [first, second] = lines as [HTMLElement, HTMLElement];
    expect(first.textContent).toContain("12");
    expect(first.textContent).toContain(k.runs);
    // 12 vs 10 runs: a short "+20%", the full sentence for assistive tech.
    const delta = first.querySelector(`[aria-label="${k.deltaUp}"]`);
    expect(delta?.textContent).toBe("+20%");
    expect(
      second.querySelector(`[aria-label="${k.sparklineLabel}"]`)
    ).not.toBeNull();
    expect(second.textContent).toContain(k.successRate.replace("{pct}", "92"));
  });

  it("an unchanged week shows a short 0%, not the full sentence", async () => {
    await mount({ ...baseKpis, prevTotalRuns7d: 12 });
    const activity = items()[3] as HTMLElement;
    const delta = activity.querySelector(`[aria-label="${k.deltaFlat}"]`);
    expect(delta?.textContent).toBe("0%");
    expect(activity.textContent).not.toContain(k.deltaFlat);
  });

  it("activity without runs has no sparkline and says so", async () => {
    await mount({
      ...baseKpis,
      totalRuns7d: 0,
      successRate7d: null,
      prevTotalRuns7d: 0,
      dailyRuns: [0, 0, 0, 0, 0, 0, 0],
    });
    const activity = items()[3] as HTMLElement;
    expect(
      activity.querySelector(`[aria-label="${k.sparklineLabel}"]`)
    ).toBeNull();
    expect(activity.textContent).toContain(k.noCompleted);
  });

  it("the skeleton matches the strip: one card, four items", async () => {
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    await act(async () => root.render(<DashboardKpisSkeleton />));
    expect(container.querySelectorAll('[data-slot="card"]')).toHaveLength(1);
    expect(items()).toHaveLength(4);
  });
});

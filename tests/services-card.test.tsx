// @vitest-environment happy-dom
import { readFileSync } from "node:fs";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { IntlProvider } from "use-intl";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DialogProvider } from "@/components/dialog-provider";
import { ProjectRoleProvider } from "@/components/project-role";
import { buttonVariants } from "@/components/ui/button";
import { locales } from "@/i18n/locales";
import { cn } from "@/lib/utils";
import messages from "../messages/en.json";

// The dashboard's Services card: one row per environment service with its
// runtime status and actions, the deploy that supplies it, and a row of its
// own for every deploy target no service row claims.

const { getAllServiceStatuses, controlService, getRunning, toastError } =
  vi.hoisted(() => ({
    getAllServiceStatuses: vi.fn(),
    controlService: vi.fn(),
    getRunning: vi.fn(),
    toastError: vi.fn(),
  }));

// Started runs show a toast (components/run-toasts.tsx); recorded here.
const runToasts = vi.hoisted(() => ({
  start: vi.fn(),
  router: { push: vi.fn() },
}));
vi.mock("@/components/run-toasts", () => ({
  useRunToast: () => runToasts.start,
  useEnvPath: () => "/ACME/dev",
}));
vi.mock("sonner", () => ({
  toast: { success: vi.fn(), error: toastError },
}));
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
// Stable query keys: the card must not refetch on every render.
vi.mock("@/web/api/services", () => ({
  getAllServiceStatuses,
  controlService,
  getAllServiceStatusesQuery: (environmentId: string) => ({
    queryKey: ["services", "getAllServiceStatuses", [environmentId]],
    queryFn: () => getAllServiceStatuses(environmentId),
    staleTime: 30_000,
  }),
}));
vi.mock("@/web/api/environments", () => ({
  getEnvironmentRunningQuery: (environmentId: string) => ({
    queryKey: ["environments", "getEnvironmentRunning", environmentId],
    queryFn: () => getRunning(environmentId),
  }),
}));

import { ServicesCard } from "../web/routes/$locale/_app/-components/env/services-card";

const SHA = "0123456789abcdef0123456789abcdef01234567";
const S1 = "00000000-0000-4000-8000-000000000001";
const S2 = "00000000-0000-4000-8000-000000000002";

const db = {
  role: "db",
  serverId: S1,
  serviceType: "docker",
  serviceName: "pg",
  server: { id: S1, name: "s1" },
  dbType: "postgres",
  dbName: "app",
};
const backend = {
  role: "backend",
  serverId: S1,
  serviceType: "docker",
  serviceName: "api",
  server: { id: S1, name: "s1" },
};
const frontend = {
  role: "frontend",
  serverId: S2,
  serviceType: "systemd",
  serviceName: "web",
  server: { id: S2, name: "s2" },
};

const envWith = (services: unknown[], health: unknown = null) =>
  ({ id: "e1", services, health }) as never;

function target(over: Record<string, unknown> = {}) {
  return {
    componentKey: "acme-api",
    repoFullName: "acme/api",
    commitSha: SHA,
    tag: "v1.4.0",
    ref: SHA,
    deployed: true,
    deployedAt: "2026-11-10T08:03:00.000Z",
    serverId: S1,
    serverName: "s1",
    kind: "compose",
    services: ["api"],
    autoDeploy: false,
    status: { kind: "live", liveTag: "v1.4.0" },
    ...over,
  };
}

const defaultStatuses = [
  { role: "db", state: "stopped" },
  { role: "backend", state: "running" },
];

let root: Root;
let container: HTMLDivElement;
let queryClient: QueryClient;

async function mount({
  services = [db, backend],
  role = "engineer",
  health = null,
}: {
  health?: unknown;
  services?: unknown[];
  role?: "viewer" | "qa" | "engineer";
} = {}) {
  queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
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
          <DialogProvider>
            <ProjectRoleProvider role={role}>
              <ServicesCard
                environment={envWith(services, health)}
                envPath="/HMEM/dev"
              />
            </ProjectRoleProvider>
          </DialogProvider>
        </IntlProvider>
      </QueryClientProvider>
    )
  );
}

async function settle() {
  await act(async () => {
    await new Promise((r) => setTimeout(r, 0));
  });
}

const serviceRows = () => [
  ...container.querySelectorAll<HTMLElement>('[data-slot="service-row"]'),
];
const targetRows = () => [
  ...container.querySelectorAll<HTMLElement>('[data-slot="target-row"]'),
];

function rows(): [HTMLElement, HTMLElement] {
  const [first, second] = serviceRows();
  if (!(first && second)) throw new Error("expected two rows");
  return [first, second];
}

// Buttons and links in `scope` whose text is exactly `label`.
function controls(scope: ParentNode, label: string): HTMLElement[] {
  return [...scope.querySelectorAll("button, a")].filter(
    (el) => el.textContent?.trim() === label
  ) as HTMLElement[];
}

function button(scope: ParentNode, label: string): HTMLButtonElement {
  const found = controls(scope, label).find((el) => el.tagName === "BUTTON");
  if (!found) throw new Error(`no button ${label}`);
  return found as HTMLButtonElement;
}

function moreActions(scope: ParentNode): HTMLButtonElement {
  return scope.querySelector(
    'button[aria-label="More actions"]'
  ) as HTMLButtonElement;
}

async function openMoreActions(row: HTMLElement) {
  await act(async () => moreActions(row).click());
  await settle();
}

function menuItems(): string[] {
  return [...document.body.querySelectorAll('[role="menuitem"]')].map(
    (el) => el.textContent?.trim() ?? ""
  );
}

const SM = cn(buttonVariants({ variant: "outline", size: "sm" }));
const ICON_SM = cn(buttonVariants({ variant: "ghost", size: "icon-sm" }));
const ICON_XS = cn(buttonVariants({ variant: "ghost", size: "icon-xs" }));

function hasClasses(el: Element | undefined, expected: string): boolean {
  if (!el) return false;
  return expected.split(" ").every((c) => el.classList.contains(c));
}

const deploysLinks = (scope: ParentNode) =>
  [...scope.querySelectorAll("a")]
    .map((a) => a.getAttribute("href") ?? "")
    .filter((h) => h.includes("/deploys"));

const s = messages.dashboard.services;

beforeEach(() => {
  getAllServiceStatuses.mockReset();
  controlService.mockReset();
  getRunning.mockReset();
  toastError.mockReset();
  getAllServiceStatuses.mockResolvedValue(defaultStatuses);
  getRunning.mockResolvedValue({ items: [] });
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  document.body.innerHTML = "";
});

describe("ServicesCard rows and deploy info", () => {
  it("shows each service row with the deploy that supplies it", async () => {
    getRunning.mockResolvedValue({
      items: [
        target({ autoDeploy: true }),
        target({
          componentKey: "acme-web",
          repoFullName: "acme/web",
          kind: "static",
          serverId: S2,
          services: [],
          tag: "v2.0.0",
          status: { kind: "live", liveTag: "v2.0.0" },
        }),
      ],
    });
    await mount({ services: [frontend, backend, db] });
    await settle();
    // db, backend, frontend order whatever the API order.
    const [dbRow, apiRow, webRow] = serviceRows();
    expect(serviceRows()).toHaveLength(3);
    expect(dbRow?.textContent).toContain("Database");
    expect(dbRow?.textContent).toContain("PostgreSQL");
    expect(deploysLinks(dbRow as HTMLElement)).toEqual([]);

    expect(apiRow?.textContent).toContain("Backend");
    expect(apiRow?.textContent).toContain("acme-api");
    expect(
      apiRow?.querySelector('[data-slot="deploy-line"]')?.textContent
    ).toContain("acme/api");
    expect(apiRow?.textContent).toContain("v1.4.0");
    const sha = apiRow?.querySelector("code[data-slot='commit']");
    expect(sha?.textContent).toBe("0123456");
    expect(
      apiRow?.querySelector(
        `button[aria-label="${s.copyCommit.replace("{sha}", "0123456")}"]`
      )
    ).not.toBeNull();
    expect(apiRow?.querySelector("time")?.textContent).toBe("2 hours ago");
    expect(apiRow?.textContent).toContain(messages.deploys.autoDeploy);
    expect(apiRow?.textContent).toContain(messages.deploys.row.live);
    expect(deploysLinks(apiRow as HTMLElement)).toEqual([
      "/HMEM/dev/deploys?service=acme-api",
    ]);

    // The static target lands on the only frontend on its server.
    expect(webRow?.textContent).toContain("acme-web");
    expect(webRow?.textContent).not.toContain(messages.deploys.autoDeploy);
    expect(deploysLinks(webRow as HTMLElement)).toEqual([
      "/HMEM/dev/deploys?service=acme-web",
    ]);
    expect(targetRows()).toHaveLength(0);

    // The header links to the Deploys page.
    const header = container.querySelector('[data-slot="card-header"]');
    expect(deploysLinks(header as HTMLElement)).toEqual(["/HMEM/dev/deploys"]);
  });

  it("marks a failed latest deploy, a never-deployed target and an unknown commit", async () => {
    getRunning.mockResolvedValue({
      items: [
        target({ status: { kind: "failed", liveTag: "v1.4.0" } }),
        target({
          componentKey: "acme-web",
          kind: "static",
          serverId: S2,
          services: [],
          commitSha: null,
          tag: null,
          deployed: false,
          deployedAt: null,
          status: { kind: "never", liveTag: null },
        }),
        target({
          componentKey: "acme-pg",
          services: ["pg"],
          commitSha: null,
          status: { kind: "deploying", liveTag: "v1.4.0" },
        }),
      ],
    });
    await mount({ services: [db, backend, frontend] });
    await settle();
    const [dbRow, apiRow, webRow] = serviceRows();
    expect(apiRow?.textContent).toContain(messages.deploys.row.failed);
    // The failure names the version that still runs.
    expect(
      apiRow?.querySelector(
        `[aria-label="${messages.deploys.row.failed}, ${messages.deploys.liveNote.replace("{tag}", "v1.4.0")}"]`
      )
    ).not.toBeNull();
    expect(webRow?.textContent).toContain(messages.deploys.row.never);
    expect(webRow?.querySelector("time")).toBeNull();
    expect(dbRow?.textContent).toContain(messages.deploys.row.deployingNoTime);
    expect(dbRow?.textContent).toContain(messages.dashboard.unknownCommit);
  });

  it("gives an unmatched target its own row after the service rows", async () => {
    getRunning.mockResolvedValue({
      items: [
        target(),
        target({
          componentKey: "acme-worker",
          repoFullName: "acme/worker",
          serverId: "00000000-0000-4000-8000-000000000003",
          serverName: "worker-host",
          services: ["worker"],
          tag: "v0.9.0",
        }),
      ],
    });
    await mount();
    await settle();
    const rowsInOrder = [
      ...container.querySelectorAll<HTMLElement>(
        '[data-slot="service-row"], [data-slot="target-row"]'
      ),
    ].map((el) => el.dataset.slot);
    expect(rowsInOrder).toEqual(["service-row", "service-row", "target-row"]);
    const [worker] = targetRows();
    expect(worker?.textContent).toContain("acme-worker");
    expect(worker?.textContent).toContain("acme/worker");
    // Its own server, which no service row names.
    expect(worker?.textContent).toContain("worker-host");
    expect(worker?.textContent).toContain("v0.9.0");
    expect(deploysLinks(worker as HTMLElement)).toEqual([
      "/HMEM/dev/deploys?service=acme-worker",
    ]);
  });

  it("shows no deploy info and no Deploys link without targets", async () => {
    await mount();
    await settle();
    expect(serviceRows()).toHaveLength(2);
    expect(deploysLinks(container)).toEqual([]);
    expect(container.querySelector('[data-slot="deploy-line"]')).toBeNull();
    expect(container.querySelector('[data-slot="deploy-skeleton"]')).toBeNull();
    expect(container.textContent).not.toContain(s.empty);
  });

  it("lists only target rows when the environment has targets but no services", async () => {
    getRunning.mockResolvedValue({ items: [target()] });
    await mount({ services: [] });
    await settle();
    expect(serviceRows()).toHaveLength(0);
    expect(targetRows()).toHaveLength(1);
    expect(container.textContent).not.toContain(s.empty);
    // A service-less environment has nothing to probe or refresh.
    expect(getAllServiceStatuses).not.toHaveBeenCalled();
  });

  it("shows an empty state without services and targets", async () => {
    await mount({ services: [] });
    await settle();
    expect(container.textContent).toContain(s.empty);
    expect(container.querySelector("ul")).toBeNull();
    expect(controls(container, "Refresh")).toHaveLength(0);
  });

  it("keeps the rows and shows placeholders while the probe and the deploys load", async () => {
    getAllServiceStatuses.mockReturnValue(new Promise(() => {}));
    getRunning.mockReturnValue(new Promise(() => {}));
    await mount();
    await settle();
    expect(serviceRows()).toHaveLength(2);
    for (const row of serviceRows()) {
      expect(row.textContent).toContain(messages.services.states.checking);
      expect(row.querySelector('[data-slot="deploy-skeleton"]')).not.toBeNull();
      expect(button(row, "Restart").disabled).toBe(true);
    }
  });

  it("a failed deploy fetch keeps the service rows and offers Retry, not the empty state", async () => {
    getRunning.mockRejectedValue(new Error("boom"));
    await mount();
    await settle();
    expect(serviceRows()).toHaveLength(2);
    const alert = container.querySelector('[data-slot="deploys-error"]');
    expect(alert?.textContent).toContain(s.loadFailed);
    expect(container.textContent).not.toContain(s.empty);
    expect(container.querySelector('[data-slot="deploy-skeleton"]')).toBeNull();

    getRunning.mockResolvedValue({ items: [target()] });
    await act(async () => button(alert as HTMLElement, s.retry).click());
    await settle();
    expect(getRunning).toHaveBeenCalledTimes(2);
    expect(container.querySelector('[data-slot="deploys-error"]')).toBeNull();
    expect(deploysLinks(rows()[1])).toEqual([
      "/HMEM/dev/deploys?service=acme-api",
    ]);
  });

  it("a failed deploy fetch without services shows the error, not the empty state", async () => {
    getRunning.mockRejectedValue(new Error("boom"));
    await mount({ services: [] });
    await settle();
    expect(
      container.querySelector('[data-slot="deploys-error"]')
    ).not.toBeNull();
    expect(container.textContent).not.toContain(s.empty);
  });

  it("a background refetch keeps the actions usable; an explicit Refresh shows Checking", async () => {
    await mount();
    await settle();
    getAllServiceStatuses.mockReturnValue(new Promise(() => {}));
    await act(async () => {
      void queryClient.invalidateQueries();
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(getAllServiceStatuses).toHaveBeenCalledTimes(2);
    for (const row of rows()) {
      expect(row.textContent).not.toContain(messages.services.states.checking);
      expect(button(row, "Restart").disabled).toBe(false);
    }
    await act(async () => button(container, "Refresh").click());
    await settle();
    for (const row of rows()) {
      expect(row.textContent).toContain(messages.services.states.checking);
      expect(button(row, "Restart").disabled).toBe(true);
    }
  });

  it("shows the stored service states until the live probe answers", async () => {
    getAllServiceStatuses.mockReturnValue(new Promise(() => {}));
    await mount({
      health: {
        status: "down",
        since: "2026-11-10T09:00:00.000Z",
        checkedAt: "2026-11-10T10:00:00.000Z",
        latest: {
          checkedAt: "2026-11-10T10:00:00.000Z",
          checks: [
            { kind: "url", ok: true },
            { kind: "service", role: "db", state: "stopped" },
            { kind: "service", role: "backend", state: "running" },
          ],
        },
      },
    });
    await settle();
    const [dbRow, apiRow] = rows();
    expect(dbRow.textContent).toContain(messages.services.states.stopped);
    expect(apiRow.textContent).toContain(messages.services.states.running);
    expect(dbRow.textContent).not.toContain(messages.services.states.checking);
  });

  it("the probe runs once per mount, not on every render", async () => {
    await mount();
    await settle();
    await settle();
    expect(getAllServiceStatuses).toHaveBeenCalledTimes(1);
    expect(getRunning).toHaveBeenCalledTimes(1);
  });
});

describe("ServicesCard layout", () => {
  it("builds every service row from a shadcn Item inside an ItemGroup", async () => {
    getRunning.mockResolvedValue({ items: [target()] });
    await mount();
    await settle();
    const list = container.querySelector('[data-slot="item-group"]');
    expect(list).not.toBeNull();
    for (const row of serviceRows()) {
      expect(row.querySelector('[data-slot="item"]')).not.toBeNull();
      expect(list?.contains(row)).toBe(true);
    }
  });

  it("puts the deploy line in the Item footer and indents nothing by hand", async () => {
    getRunning.mockResolvedValue({ items: [target()] });
    await mount();
    await settle();
    const line = container.querySelector('[data-slot="deploy-line"]');
    expect(line).not.toBeNull();
    expect(line?.closest('[data-slot="item-footer"]')).not.toBeNull();
    expect(container.querySelector(".ms-12")).toBeNull();
  });

  it("sizes the commit copy button as icon-xs", async () => {
    getRunning.mockResolvedValue({ items: [target()] });
    await mount();
    await settle();
    const copy = container.querySelector(
      `button[aria-label="${s.copyCommit.replace("{sha}", "0123456")}"]`
    );
    expect(hasClasses(copy as HTMLElement, ICON_XS)).toBe(true);
  });

  it("places the header buttons in the card action slot", async () => {
    getRunning.mockResolvedValue({ items: [target()] });
    await mount();
    await settle();
    const action = container.querySelector('[data-slot="card-action"]');
    expect(action).not.toBeNull();
    expect(controls(action as HTMLElement, "Deploys").length).toBe(1);
    expect(action?.querySelector("button")).not.toBeNull();
  });
});

describe("ServicesCard service actions", () => {
  it("an engineer sees Restart and Logs, and Start or Stop under More actions", async () => {
    await mount({ role: "engineer" });
    await settle();
    const [dbRow, apiRow] = rows();
    for (const row of [dbRow, apiRow]) {
      expect(controls(row, "Start")).toHaveLength(0);
      expect(controls(row, "Stop")).toHaveLength(0);
      expect(controls(row, "Restart")).toHaveLength(1);
      expect(controls(row, "Logs")).toHaveLength(1);
      expect(moreActions(row)).not.toBeNull();
    }
    await openMoreActions(dbRow);
    expect(menuItems()).toEqual(["Start"]);
  });

  it("Restart and Logs use the small button size, More actions the small icon size", async () => {
    await mount();
    await settle();
    const apiRow = rows()[1];
    expect(hasClasses(button(apiRow, "Restart"), SM)).toBe(true);
    expect(hasClasses(controls(apiRow, "Logs")[0], SM)).toBe(true);
    expect(hasClasses(moreActions(apiRow), ICON_SM)).toBe(true);
  });

  it("Stop from More actions confirms, then shows the run's toast", async () => {
    controlService.mockResolvedValue({ runId: "r2" });
    await mount();
    await settle();
    await openMoreActions(rows()[1]);
    expect(menuItems()).toEqual(["Stop"]);
    const stop = [
      ...document.body.querySelectorAll<HTMLElement>('[role="menuitem"]'),
    ].find((el) => el.textContent?.trim() === "Stop");
    if (!stop) throw new Error("no Stop item");
    await act(async () => stop.click());
    await settle();
    const dialog = document.body.querySelector('[role="alertdialog"]');
    if (!dialog) throw new Error("no confirm dialog");
    await act(async () => button(dialog, "Stop").click());
    await settle();
    expect(controlService).toHaveBeenCalledWith("e1", "backend", "stop");
    expect(runToasts.start).toHaveBeenLastCalledWith(
      expect.objectContaining({
        id: "r2",
        envPath: "/ACME/dev",
        invalidate: [["services", "getAllServiceStatuses", ["e1"]]],
      })
    );
  });

  it("qa sees Restart and Logs but no Start or Stop", async () => {
    await mount({ role: "qa" });
    await settle();
    expect(controls(container, "Start")).toHaveLength(0);
    expect(controls(container, "Stop")).toHaveLength(0);
    expect(controls(container, "Restart")).toHaveLength(2);
    expect(controls(container, "Logs")).toHaveLength(2);
    expect(container.querySelector('[aria-label="More actions"]')).toBeNull();
  });

  it("a viewer sees only Logs", async () => {
    await mount({ role: "viewer" });
    await settle();
    expect(controls(container, "Restart")).toHaveLength(0);
    const hrefs = controls(container, "Logs").map((el) =>
      el.getAttribute("href")
    );
    expect(hrefs).toEqual([
      "/HMEM/dev/services/db/logs",
      "/HMEM/dev/services/backend/logs",
    ]);
  });

  async function confirmBackendRestart() {
    await act(async () => button(rows()[1], "Restart").click());
    const dialog = document.body.querySelector('[role="alertdialog"]');
    if (!dialog) throw new Error("no confirm dialog");
    await act(async () => button(dialog, "Restart").click());
  }

  async function restartBackend() {
    controlService.mockResolvedValue({ runId: "r1" });
    await mount();
    await settle();
    await confirmBackendRestart();
    await settle();
  }

  it("Restart confirms, then shows the run's toast", async () => {
    await restartBackend();
    expect(controlService).toHaveBeenCalledWith("e1", "backend", "restart");
    expect(runToasts.start).toHaveBeenLastCalledWith(
      expect.objectContaining({ id: "r1" })
    );
  });

  it("Refresh refetches the statuses after a restart", async () => {
    await restartBackend();
    await act(async () => button(container, "Refresh").click());
    await settle();
    expect(getAllServiceStatuses).toHaveBeenCalledTimes(2);
  });

  it("a failed probe leaves Restart disabled and Logs available", async () => {
    getAllServiceStatuses.mockRejectedValue(new Error("ssh down"));
    await mount();
    await settle();
    expect(serviceRows()).toHaveLength(2);
    expect(controls(container, "Start")).toHaveLength(0);
    expect(controls(container, "Stop")).toHaveLength(0);
    const restarts = controls(container, "Restart") as HTMLButtonElement[];
    expect(restarts).toHaveLength(2);
    for (const r of restarts) expect(r.disabled).toBe(true);
    expect(controls(container, "Logs")).toHaveLength(2);
    expect(toastError).toHaveBeenCalledTimes(1);
    expect(toastError).toHaveBeenCalledWith("ssh down");
  });

  it("a not-found service disables Restart and Logs", async () => {
    getAllServiceStatuses.mockResolvedValue([
      { role: "db", state: "stopped" },
      { role: "backend", state: "not-found" },
    ]);
    await mount();
    await settle();
    const apiRow = rows()[1];
    expect(button(apiRow, "Restart").disabled).toBe(true);
    expect(button(apiRow, "Logs").disabled).toBe(true);
    expect(container.querySelector('a[href$="/backend/logs"]')).toBeNull();
  });

  it("one pending action disables every row and spins only its own button", async () => {
    let resolve: (v: { runId: string }) => void = () => {};
    controlService.mockReturnValue(
      new Promise((r) => {
        resolve = r;
      })
    );
    await mount();
    await settle();
    await confirmBackendRestart();
    await settle();

    const [dbRow, apiRow] = rows();
    const actionButtons = (row: HTMLElement) =>
      [button(row, "Restart"), moreActions(row)] as HTMLButtonElement[];
    for (const b of [...actionButtons(dbRow), ...actionButtons(apiRow)])
      expect(b.disabled).toBe(true);
    expect(dbRow.querySelector("svg.animate-spin")).toBeNull();
    expect(
      button(apiRow, "Restart").querySelector("svg.animate-spin")
    ).not.toBeNull();
    expect(apiRow.querySelectorAll("svg.animate-spin")).toHaveLength(1);
    for (const row of [dbRow, apiRow])
      expect(row.querySelector('a[href$="/logs"]')).not.toBeNull();

    await act(async () => resolve({ runId: "r1" }));
    await settle();
    for (const b of [...actionButtons(dbRow), ...actionButtons(apiRow)])
      expect(b.disabled).toBe(false);
    expect(container.querySelector("svg.animate-spin")).toBeNull();
  });
});

describe("Services card messages", () => {
  it("every locale has the card's strings with en's placeholders", () => {
    const keys = Object.keys(s) as (keyof typeof s)[];
    const args = (text: string) =>
      [...text.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort();
    for (const locale of locales) {
      const m = JSON.parse(readFileSync(`messages/${locale}.json`, "utf8"));
      for (const key of keys) {
        const value = m.dashboard?.services?.[key];
        expect(typeof value, `${locale} dashboard.services.${key}`).toBe(
          "string"
        );
        expect(args(value)).toEqual(args(s[key]));
      }
    }
  });
});

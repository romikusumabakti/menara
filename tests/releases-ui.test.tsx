// @vitest-environment happy-dom

import { readFileSync } from "node:fs";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, Suspense } from "react";
import { createRoot, type Root } from "react-dom/client";
import { IntlProvider } from "use-intl";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DialogProvider } from "@/components/dialog-provider";
import { ProjectRoleProvider } from "@/components/project-role";
import { locales } from "@/i18n/locales";
import { ApiError } from "@/web/api/client";
import messages from "../messages/en.json";

const api = vi.hoisted(() => ({
  createRelease: vi.fn(),
  listProjectReleases: vi.fn(),
  listConfigEnvironments: vi.fn(),
  orgRole: "admin" as string,
  toast: { success: vi.fn(), error: vi.fn(), warning: vi.fn() },
}));
// Started runs show a toast (components/run-toasts.tsx); recorded here.
const runToasts = vi.hoisted(() => ({
  start: vi.fn(),
  router: { push: vi.fn() },
}));
// No pipeline in CI: the target card shows no "In CI" group.
// It reads its own data (tests/chat-discuss.test.tsx).
vi.mock("@/web/components/chat/discuss-in-chat", () => ({
  DiscussInChatButton: () => null,
  useDiscussInChat: () => null,
}));
vi.mock("@/web/api/service-catalog", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  componentPipelinesQuery: (componentKey: string, branch: string) => ({
    queryKey: ["service-catalog", "pipelines", componentKey, branch],
    queryFn: async () => ({ pipelines: [], ciUnavailable: false }),
  }),
}));
vi.mock("@/components/run-toasts", () => ({
  useRunToast: () => runToasts.start,
  useEnvPath: () => "/ACME/dev",
}));
vi.mock("sonner", () => ({ toast: api.toast }));
vi.mock("@/web/api/apps", () => ({
  startComponentBuild: vi.fn(),
  getActiveBuild: vi.fn().mockResolvedValue(null),
}));
vi.mock("@/web/api/session", () => ({
  useMe: () => ({ orgRole: api.orgRole }),
}));
vi.mock("@/web/api/releases", async (importOriginal) => {
  const { queryOptions } = await import("@tanstack/react-query");
  return {
    ...(await importOriginal<object>()),
    createRelease: api.createRelease,
    deleteRelease: vi.fn(),
    releaseConfigEnvironmentsQuery: (environmentId: string, id: string) =>
      queryOptions({
        queryKey: ["releases", "configEnvironments", environmentId, id],
        queryFn: () => api.listConfigEnvironments(environmentId, id),
      }),
    listProjectReleasesQuery: (projectId: string) =>
      queryOptions({
        queryKey: ["releases", "list", projectId],
        queryFn: () => api.listProjectReleases(projectId),
      }),
  };
});
vi.mock("@/i18n/navigation", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  useRouter: () => runToasts.router,
  Link: ({ href, children }: { href: string; children?: React.ReactNode }) => (
    <a href={href}>{children}</a>
  ),
}));
vi.mock(
  "../web/routes/$locale/_app/-components/env/deploys/deploy-lock",
  () => ({ DeployLockControl: () => null, useDeployLock: () => ({}) })
);
vi.mock(
  "../web/routes/$locale/_app/-components/env/provisioning-panel",
  () => ({ ProvisioningPanel: () => null })
);

import { DeploysClient } from "../web/routes/$locale/_app/-components/env/deploys/deploys-client";
import { ReleasesList } from "../web/routes/$locale/_app/-components/releases/releases-list";

type Role = "viewer" | "qa" | "engineer";

let root: Root;
let container: HTMLDivElement;

async function render(ui: React.ReactNode, role: Role) {
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  await act(async () =>
    root.render(
      <QueryClientProvider client={queryClient}>
        <IntlProvider locale="en" messages={messages} timeZone="UTC">
          <DialogProvider>
            <ProjectRoleProvider role={role}>
              <Suspense fallback={null}>{ui}</Suspense>
            </ProjectRoleProvider>
          </DialogProvider>
        </IntlProvider>
      </QueryClientProvider>
    )
  );
  await act(async () => {
    await new Promise((r) => setTimeout(r, 0));
  });
}

beforeEach(() => {
  api.listConfigEnvironments.mockResolvedValue({
    configFile: null,
    environments: [],
  });
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  document.body.innerHTML = "";
  vi.clearAllMocks();
  api.orgRole = "admin";
});

function deployment(
  id: string,
  status: string,
  build: { branch: string; commitSha: string } | null = {
    branch: "feature/risk-profile",
    commitSha: "0123456789abcdef",
  }
) {
  return {
    id,
    tag: `v-${id}`,
    status,
    trigger: "manual",
    runId: null,
    userName: "Romi",
    autoUser: null,
    triggeredBy: null,
    createdAt: new Date().toISOString(),
    build,
  };
}

function target(kind: string, deployments: ReturnType<typeof deployment>[]) {
  return {
    id: "t1",
    kind,
    componentKey: "hris-be",
    appKey: "hris",
    sourceBranch: "main",
    serverId: "s1",
    deployDir: "/srv/hris",
    jarName: "app.jar",
    systemdUnit: "hris.service",
    services: ["backend"],
    autoDeploy: false,
    deployNextBuild: false,
    currentTag: null,
    currentStatus: null,
    previousTag: null,
    recentBuilds: [],
    recentDeployments: deployments,
  };
}

async function mountDeploys(
  t: ReturnType<typeof target>,
  role: Role = "engineer"
) {
  await render(
    <DeploysClient
      environment={{ id: "e1", ownerId: null, services: [] } as never}
      targets={[t as never]}
      settingsHref="/s"
      addTargetHref="/a"
    />,
    role
  );
}

const rowMenus = () => [
  ...container.querySelectorAll<HTMLButtonElement>(
    'button[aria-label^="Actions for "]'
  ),
];
const openMarkItem = () =>
  [...document.body.querySelectorAll<HTMLElement>('[role="menuitem"]')].find(
    (el) => el.textContent === "Mark as release"
  );
async function toggle(trigger: HTMLButtonElement) {
  await act(async () => trigger.click());
  await act(async () => {
    await Promise.resolve();
  });
}

// "Mark as release" in each row's ⋯ menu; each menu is closed again.
async function markItems(): Promise<HTMLElement[]> {
  const found: HTMLElement[] = [];
  for (const trigger of rowMenus()) {
    await toggle(trigger);
    const item = openMarkItem();
    if (item) found.push(item);
    await toggle(trigger);
  }
  return found;
}

// Opens the first row menu that offers "Mark as release" and picks it.
async function clickMarkItem() {
  for (const trigger of rowMenus()) {
    await toggle(trigger);
    const item = openMarkItem();
    if (item) {
      await act(async () => item.click());
      return;
    }
    await toggle(trigger);
  }
  throw new Error("no Mark as release item");
}

async function openDialogAndSubmit(version: string) {
  await clickMarkItem();
  const input = document.querySelector<HTMLInputElement>(
    'input[name="version"]'
  );
  expect(input).not.toBeNull();
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      "value"
    )?.set;
    setter?.call(input, version);
    input?.dispatchEvent(new Event("input", { bubbles: true }));
  });
  const submit = [...document.querySelectorAll("button")].find(
    (b) => b.type === "submit"
  );
  await act(async () => {
    submit?.click();
    await new Promise((r) => setTimeout(r, 0));
  });
}

describe("Mark as release on the Deploys page", () => {
  it("shows an engineer the action on a success jar row only", async () => {
    await mountDeploys(
      target("jar", [deployment("1", "success"), deployment("2", "failed")])
    );
    expect(await markItems()).toHaveLength(1);
  });

  it("offers it on a static target too", async () => {
    await mountDeploys(target("static", [deployment("1", "success")]));
    expect(await markItems()).toHaveLength(1);
  });

  it("does not offer it on a compose target", async () => {
    await mountDeploys(target("compose", [deployment("1", "success")]));
    expect(await markItems()).toHaveLength(0);
  });

  it("does not offer it to a QA user or a viewer", async () => {
    await mountDeploys(target("jar", [deployment("1", "success")]), "qa");
    expect(await markItems()).toHaveLength(0);
    act(() => root.unmount());
    container.remove();
    await mountDeploys(target("jar", [deployment("1", "success")]), "viewer");
    expect(await markItems()).toHaveLength(0);
  });

  it("does not offer it on a success row whose build is unknown", async () => {
    await mountDeploys(target("jar", [deployment("1", "success", null)]));
    expect(await markItems()).toHaveLength(0);
  });

  it("shows the source branch and short commit in the dialog", async () => {
    await mountDeploys(target("jar", [deployment("1", "success")]));
    await clickMarkItem();
    const dialog = document.querySelector("[role=dialog]");
    expect(dialog?.textContent).toContain("feature/risk-profile · 0123456");
    expect(dialog?.textContent).not.toContain("0123456789abcdef");
  });

  it("posts the release and toasts that it is being prepared", async () => {
    api.createRelease.mockResolvedValue({ releaseId: "r1", runId: "run1" });
    await mountDeploys(target("jar", [deployment("1", "success")]));
    await openDialogAndSubmit("1.4.0");
    expect(api.createRelease).toHaveBeenCalledWith("e1", {
      deploymentId: "1",
      version: "1.4.0",
    });
    expect(api.toast.success).toHaveBeenCalledWith("Preparing release…");
  });

  it("shows a taken version on the Version field", async () => {
    api.createRelease.mockRejectedValue(
      new ApiError(409, "taken", "releaseVersionTaken")
    );
    await mountDeploys(target("jar", [deployment("1", "success")]));
    await openDialogAndSubmit("1.4.0");
    expect(document.body.textContent).toContain(
      "This version name is already used for this component."
    );
    expect(api.toast.error).not.toHaveBeenCalled();
  });
});

describe("Config for in the mark-release dialog", () => {
  const withConfig = () =>
    api.listConfigEnvironments.mockResolvedValue({
      configFile: "config.js",
      environments: [
        { id: "e1", name: "ACME QA", missing: [] },
        { id: "e2", name: "Client UAT", missing: ["API_URL"] },
        { id: "e3", name: "ACME Prod", missing: [] },
      ],
    });

  it("shows no Config for select and sends no configEnvironmentId without a configFile", async () => {
    api.createRelease.mockResolvedValue({ releaseId: "r1", runId: "run1" });
    await mountDeploys(target("static", [deployment("1", "success")]));
    await openDialogAndSubmit("1.4.0");
    expect(document.body.textContent).not.toContain("Config for");
    expect(api.createRelease).toHaveBeenCalledWith("e1", {
      deploymentId: "1",
      version: "1.4.0",
    });
  });

  it("defaults to the source environment and sends it", async () => {
    withConfig();
    api.createRelease.mockResolvedValue({ releaseId: "r1", runId: "run1" });
    await mountDeploys(target("static", [deployment("1", "success")]));
    await openDialogAndSubmit("1.4.0");
    expect(api.listConfigEnvironments).toHaveBeenCalledWith("e1", "1");
    expect(api.createRelease).toHaveBeenCalledWith("e1", {
      deploymentId: "1",
      version: "1.4.0",
      configEnvironmentId: "e1",
    });
  });

  it("disables an environment with missing variables and names them", async () => {
    withConfig();
    await mountDeploys(target("static", [deployment("1", "success")]));
    await clickMarkItem();
    const trigger = document.querySelector<HTMLElement>(
      "[role=dialog] [data-slot=select-trigger]"
    );
    expect(trigger).not.toBeNull();
    await act(async () => trigger?.click());
    const options = [
      ...document.body.querySelectorAll<HTMLElement>('[role="option"]'),
    ];
    expect(options).toHaveLength(3);
    const uat = options.find((o) => o.textContent?.includes("Client UAT"));
    expect(uat?.textContent).toContain("Missing: API_URL");
    expect(uat?.hasAttribute("data-disabled")).toBe(true);
    const qa = options.find((o) => o.textContent?.includes("ACME Prod"));
    expect(qa?.hasAttribute("data-disabled")).toBe(false);
  });

  it("shows an incomplete config on the Config for field", async () => {
    withConfig();
    api.createRelease.mockRejectedValue(
      new ApiError(409, "incomplete", "releaseConfigIncomplete", {
        names: "API_URL, KEY",
      })
    );
    await mountDeploys(target("static", [deployment("1", "success")]));
    await openDialogAndSubmit("1.4.0");
    expect(document.body.textContent).toContain(
      "API_URL, KEY must be set in this environment first."
    );
    expect(api.toast.error).not.toHaveBeenCalled();
  });

  it("shows an invalid config environment on the Config for field", async () => {
    withConfig();
    api.createRelease.mockRejectedValue(
      new ApiError(409, "invalid", "releaseConfigEnvironmentInvalid")
    );
    await mountDeploys(target("static", [deployment("1", "success")]));
    await openDialogAndSubmit("1.4.0");
    const field = document
      .querySelector("#release-config-environment")
      ?.closest("[data-slot=field]");
    expect(field?.textContent).toContain(
      "This environment has no config for this component. Choose another one."
    );
    expect(api.toast.error).not.toHaveBeenCalled();
  });

  it("says the config values become public", async () => {
    withConfig();
    await mountDeploys(target("static", [deployment("1", "success")]));
    await clickMarkItem();
    const dialog = document.querySelector("[role=dialog]");
    expect(dialog?.textContent).toContain(
      "Every value in it is public, secrets included."
    );
  });

  it("lays out an option's name and missing note as separate parts and shows only the name when chosen", async () => {
    withConfig();
    await mountDeploys(target("static", [deployment("1", "success")]));
    await clickMarkItem();
    const trigger = document.querySelector<HTMLElement>(
      "[role=dialog] [data-slot=select-trigger]"
    );
    expect(
      trigger?.querySelector("[data-slot=select-value]")?.textContent
    ).toBe("ACME QA");
    await act(async () => trigger?.click());
    const uat = [
      ...document.body.querySelectorAll<HTMLElement>('[role="option"]'),
    ].find((o) => o.textContent?.includes("Client UAT"));
    const parts = [
      ...(uat?.querySelectorAll("[data-slot=config-option] > span") ?? []),
    ].map((n) => n.textContent);
    expect(parts).toEqual(["Client UAT", "Missing: API_URL"]);
  });

  it("keeps submit disabled while the config environments load", async () => {
    api.listConfigEnvironments.mockReturnValue(new Promise(() => {}));
    await mountDeploys(target("static", [deployment("1", "success")]));
    await clickMarkItem();
    const submit = [...document.querySelectorAll("button")].find(
      (b) => b.type === "submit"
    );
    expect(submit?.disabled).toBe(true);
  });

  it.each([
    [
      "releaseConfigIncomplete",
      { names: "API_URL" },
      "API_URL must be set in this environment first.",
    ],
    [
      "releaseConfigEnvironmentInvalid",
      undefined,
      "This environment has no config for this component. Choose another one.",
    ],
  ])(
    "toasts %s when the Config for field is not shown",
    async (code, params, message) => {
      api.listConfigEnvironments.mockRejectedValue(new Error("down"));
      api.createRelease.mockRejectedValue(
        new ApiError(409, "raw", code, params)
      );
      await mountDeploys(target("static", [deployment("1", "success")]));
      await openDialogAndSubmit("1.4.0");
      expect(api.toast.error).toHaveBeenCalledWith(message);
    }
  );
});

function release(extra: Record<string, unknown> = {}) {
  return {
    id: "r1",
    componentKey: "hris-be",
    version: "1.0.0",
    notes: null,
    status: "ready",
    error: null,
    branch: "main",
    tag: "v1",
    commitSha: "abcdef1234567890",
    environmentName: "QA",
    createdByName: "Romi",
    createdAt: new Date().toISOString(),
    sizeBytes: 2048,
    fileName: "hris-be_1.0.0.jar",
    ...extra,
  };
}

async function mountList(rows: ReturnType<typeof release>[], role: Role) {
  api.listProjectReleases.mockResolvedValue({
    releases: rows,
    totalBytes: rows.reduce((n, r) => n + (r.sizeBytes ?? 0), 0),
  });
  await render(<ReleasesList projectId="p1" />, role);
}

const downloadLinks = () =>
  [...container.querySelectorAll("a")].filter(
    (a) => a.textContent === "Download"
  );

const menuItems = () => [
  ...document.body.querySelectorAll<HTMLElement>('[role="menuitem"]'),
];
const rowTriggers = () => [
  ...container.querySelectorAll<HTMLButtonElement>(
    'button[aria-label^="Actions for "]'
  ),
];
const clipboard = vi.fn().mockResolvedValue(undefined);

describe("Releases page", () => {
  it("lists one card per version, newest first, with the total size", async () => {
    await mountList(
      [
        release({ id: "r1", version: "2.0.0" }),
        release({ id: "r2", version: "2.0.0", componentKey: "hris-fe" }),
        release({ id: "r3", version: "1.0.0", sizeBytes: 1024 }),
      ],
      "engineer"
    );
    const versions = [
      ...container.querySelectorAll("[data-slot=card-title] > span.font-mono"),
    ];
    expect(versions.map((n) => n.textContent)).toEqual(["2.0.0", "1.0.0"]);
    expect(container.querySelectorAll("[data-slot=release-row]")).toHaveLength(
      3
    );
    expect(container.textContent).toContain("Total size");
    expect(container.textContent).toContain("5 KB");
  });

  it("shows the version header: status, tested-on, creator, time", async () => {
    await mountList(
      [release({ createdBy: "u1", createdByName: "Alice Example" })],
      "engineer"
    );
    const header = container.querySelector("[data-slot=card-header]");
    expect(header?.textContent).toContain("Ready");
    expect(header?.textContent).toContain("Tested on");
    expect(header?.textContent).toContain("QA");
    expect(header?.textContent).toContain("Alice Example");
    expect(header?.textContent).toMatch(/ago|now|second/);
    expect(header?.textContent).toContain("AE");
  });

  it("shows the creator's photo, or initials without one", async () => {
    // happy-dom reports an unloaded image as complete with no pixels, which
    // UserAvatar reads as a failed load.
    vi.spyOn(HTMLImageElement.prototype, "complete", "get").mockReturnValue(
      false
    );
    const id = "33333333-3333-4333-8333-333333333333";
    const photo = `/api/avatars/${id}/0123456789abcdef`;
    await mountList(
      [
        release({
          createdBy: id,
          createdByName: "Alice Example",
          createdByImage: photo,
        }),
      ],
      "engineer"
    );
    const header = container.querySelector("[data-slot=card-header]");
    expect(header?.querySelector("img")?.getAttribute("src")).toContain(photo);
  });

  it("shows a component row on one line with the full sha and tag in titles", async () => {
    await mountList([release({ tag: "acme-be-main-42" })], "engineer");
    const row = container.querySelector("[data-slot=release-row]");
    expect(row?.textContent).toContain("hris-be");
    expect(row?.textContent).toContain("2 KB");
    const source = row?.querySelector("[data-slot=release-source]");
    // The tag repeats branch and sha, so the line shows only those two; the
    // tag stays in the title and the row menu's Copy tag.
    expect(source?.textContent).toBe("main · abcdef1");
    expect(source?.getAttribute("title")).toContain("abcdef1234567890");
    expect(source?.getAttribute("title")).toContain("acme-be-main-42");
  });

  it("starts the component list flush under the version header", async () => {
    await mountList([release({})], "engineer");
    const card = container.querySelector("[data-slot=card]");
    expect(card?.className).toContain("gap-0");
    expect(card?.querySelector("[data-slot=card-header]")?.className).toContain(
      "border-b"
    );
  });

  it("shows the config environment on the component row that has one", async () => {
    await mountList(
      [
        release({
          id: "r1",
          componentKey: "acme-be",
          configEnvironmentName: null,
        }),
        release({
          id: "r2",
          componentKey: "acme-fe",
          configEnvironmentName: "Client UAT",
        }),
      ],
      "engineer"
    );
    const header = container.querySelector("[data-slot=card-header]");
    expect(header?.textContent).not.toContain("config ");
    const rows = [...container.querySelectorAll("[data-slot=release-row]")];
    const be = rows.find((r) => r.textContent?.includes("acme-be"));
    const fe = rows.find((r) => r.textContent?.includes("acme-fe"));
    expect(be?.textContent).not.toContain("config ");
    expect(fe?.textContent).toContain("config Client UAT");
  });

  it("shows no config text when the release has none", async () => {
    await mountList([release({ configEnvironmentName: null })], "engineer");
    expect(container.textContent).not.toContain("config ");
  });

  it("shows release notes", async () => {
    await mountList([release({ notes: "Fixes the login." })], "engineer");
    expect(container.textContent).toContain("Fixes the login.");
  });

  it("links Download to the release only when it is ready", async () => {
    await mountList(
      [
        release({ id: "r1" }),
        release({ id: "r2", status: "preparing", sizeBytes: null }),
        release({ id: "r3", status: "failed", error: "boom", sizeBytes: null }),
      ],
      "engineer"
    );
    const links = downloadLinks();
    expect(links).toHaveLength(1);
    expect(links[0]?.getAttribute("href")).toBe("/api/releases/r1/download");
    expect(container.textContent).toContain("Preparing");
    expect(container.textContent).toContain("boom");
  });

  it("gives a QA user no Download", async () => {
    await mountList([release()], "qa");
    expect(downloadLinks()).toHaveLength(0);
  });

  it("renders a superseded failed row muted, with its error", async () => {
    const t0 = Date.now();
    await mountList(
      [
        release({
          id: "r1",
          status: "failed",
          error: "build exploded",
          sizeBytes: null,
          createdAt: new Date(t0 - 60_000).toISOString(),
        }),
        release({ id: "r2", createdAt: new Date(t0).toISOString() }),
      ],
      "engineer"
    );
    const rows = [
      ...container.querySelectorAll<HTMLElement>("[data-slot=release-row]"),
    ];
    const failed = rows.find((r) => r.textContent?.includes("build exploded"));
    expect(failed).toBeDefined();
    // Muted by text color (keeps AA contrast), not by opacity, and announced
    // to screen readers.
    expect(failed?.className).not.toContain("opacity-");
    expect(failed?.querySelector(".font-mono.text-sm")?.className).toContain(
      "text-muted-foreground"
    );
    expect(failed?.querySelector(".sr-only")?.textContent).toBe("Superseded");
    const current = rows.find((r) => r !== failed);
    expect(current?.querySelector(".sr-only")).toBeNull();
    const header = container.querySelector("[data-slot=card-header]");
    expect(header?.textContent).toContain("Ready");
  });

  it("copies the tag from the row menu", async () => {
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText: clipboard },
      configurable: true,
    });
    await mountList([release({ tag: "acme-be-main-42" })], "engineer");
    await act(async () => rowTriggers()[0]?.click());
    const copy = menuItems().find((el) => el.textContent === "Copy tag");
    expect(copy).toBeDefined();
    await act(async () => copy?.click());
    expect(clipboard).toHaveBeenCalledWith("acme-be-main-42");
  });

  it("offers Delete in the menu to admins only, and it opens the confirm", async () => {
    await mountList([release()], "engineer");
    await act(async () => rowTriggers()[0]?.click());
    const del = menuItems().find((el) => el.textContent === "Delete");
    expect(del).toBeDefined();
    await act(async () => del?.click());
    expect(
      document.querySelector("[role=alertdialog],[role=dialog]")
    ).not.toBeNull();
    expect(document.body.textContent).toContain("Delete release 1.0.0?");
    act(() => root.unmount());
    container.remove();
    document.body.innerHTML = "";
    api.orgRole = "engineer";
    await mountList([release()], "engineer");
    await act(async () => rowTriggers()[0]?.click());
    expect(menuItems().some((el) => el.textContent === "Delete")).toBe(false);
    expect(menuItems().some((el) => el.textContent === "Copy tag")).toBe(true);
  });
});

describe("Releases entry on the project overview", () => {
  it("no longer has a Releases button (the sidebar carries it)", () => {
    const page = readFileSync(
      "web/routes/$locale/_app/$projectKey.index.tsx",
      "utf8"
    );
    expect(page).not.toContain("/releases");
    expect(page).not.toContain("canViewReleases");
  });

  it("the Releases route 404s on a container-only project", () => {
    const route = readFileSync(
      "web/routes/$locale/_app/$projectKey.releases.tsx",
      "utf8"
    );
    expect(route).toMatch(/if \(!project\?\.releasable\) throw notFound\(\)/);
  });
});

describe("release activity messages", () => {
  const activity = (locale: string): Record<string, string> =>
    JSON.parse(readFileSync(`messages/${locale}.json`, "utf8")).activity;
  const KEYS = ["releaseCreated", "releaseDownloaded", "releaseDeleted"];

  it("every locale carries the params of each release event", () => {
    for (const locale of locales) {
      for (const key of KEYS) {
        const text = activity(locale)[key] ?? "";
        for (const param of [
          "{actor}",
          "{project}",
          "{component}",
          "{version}",
        ]) {
          expect(text, `${locale}.${key}`).toContain(param);
        }
      }
    }
  });

  it("the activity page renders the three actions", () => {
    const page = readFileSync(
      "web/routes/$locale/_app/-components/admin/activity-feed.tsx",
      "utf8"
    );
    for (const action of ["created", "downloaded", "deleted"]) {
      expect(page).toContain(`case "release.${action}"`);
    }
  });
});

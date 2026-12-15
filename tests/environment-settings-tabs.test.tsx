// @vitest-environment happy-dom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { IntlProvider } from "use-intl";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import enMessages from "../messages/en.json";

const PROJECT = "0197f3a0-1b2c-7def-8000-0123456789f1";
const ENV = "0197f3a0-1b2c-7def-8000-0123456789e1";
const SERVER = "0197f3a0-1b2c-7def-8000-0123456789c1";
const OTHER_SERVER = "0197f3a0-1b2c-7def-8000-0123456789c2";
const HOST = "0197f3a0-1b2c-7def-8000-0123456789d2";
const ZONE = "0197f3a0-1b2c-7def-8000-0123456789b1";
const TARGET = "0197f3a0-1b2c-7def-8000-0123456789a9";

const api = vi.hoisted(() => ({
  updateEnvironment: vi.fn(),
  updateDeployTarget: vi.fn(),
  createDeployTarget: vi.fn(),
  listSources: vi.fn(),
  listVariables: vi.fn(),
  checkEnvironmentSlug: vi.fn(),
  replace: vi.fn(),
  orgRole: "admin" as string,
  toast: { success: vi.fn(), warning: vi.fn(), error: vi.fn() },
}));

vi.mock("sonner", () => ({ toast: api.toast }));
vi.mock("@/hooks/use-unsaved-changes", () => ({ useUnsavedChanges: () => {} }));
vi.mock("@/i18n/navigation", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  useRouter: () => ({ push: vi.fn(), back: vi.fn(), replace: api.replace }),
  Link: ({ href, children }: { href: string; children?: React.ReactNode }) => (
    <a href={href}>{children}</a>
  ),
}));
vi.mock("@/web/api/session", () => ({
  useMe: () => ({ orgRole: api.orgRole }),
}));
vi.mock("@/web/api/environments", () => ({
  updateEnvironment: api.updateEnvironment,
  checkEnvironmentSlugQuery: (
    projectId: string,
    slug: string,
    environmentId?: string
  ) => ({
    queryKey: ["check-slug", projectId, slug, environmentId],
    queryFn: () => api.checkEnvironmentSlug(projectId, slug, environmentId),
  }),
}));
vi.mock("@/web/api/deploys", () => ({
  updateDeployTarget: api.updateDeployTarget,
  createDeployTarget: api.createDeployTarget,
  getImportOptionsQuery: () => ({
    queryKey: ["import-options"],
    queryFn: async () => ({ canImport: false, connections: [] }),
  }),
}));
// The add-target dialog picks from the project's services (its Sources);
// the catalog gives each one's build spec.
vi.mock("@/web/api/project-sources", () => ({
  listProjectSourcesQuery: (projectId: string) => ({
    queryKey: ["project-sources", projectId],
    queryFn: () => api.listSources(),
  }),
}));
// The target's branch picker lists its repository's branches.
vi.mock("@/web/api/ci-connections", () => ({
  repoBranchesQuery: (
    ref: { connectionId: string; repoFullName: string } | null,
    enabled: boolean
  ) => ({
    queryKey: ["branches", ref?.connectionId, ref?.repoFullName],
    queryFn: async () => ({ branches: ["develop", "release"] }),
    enabled: enabled && ref !== null,
    retry: false,
  }),
}));
vi.mock("@/web/api/service-catalog", () => ({
  listServicesQuery: () => ({
    queryKey: ["service-catalog"],
    queryFn: async () =>
      COMPONENTS.map((c) => ({ key: c.componentKey, buildSpec: null })),
  }),
}));
vi.mock("@/web/api/variables", () => ({
  setEnvFileManaged: vi.fn(),
  listVariablesQuery: (id: string) => ({
    queryKey: ["variables", id],
    queryFn: () => api.listVariables(),
  }),
}));
vi.mock("@/components/dialog-provider", () => ({
  useDialog: () => ({ confirm: vi.fn() }),
}));
vi.mock("@/web/api/database-hosts", () => ({
  listDatabaseHostsQuery: () => ({
    queryKey: ["hosts"],
    queryFn: async () => [{ id: HOST, label: "pg", containerName: "pg" }],
  }),
}));
vi.mock("@/web/api/users", () => ({
  listAssignableUsersQuery: (projectId: string) => ({
    queryKey: ["owners", projectId],
    queryFn: async () => [],
  }),
}));
vi.mock("@/web/api/environment-domains", () => ({
  domainAccessPoliciesQuery: (id: string) => ({
    queryKey: ["policies", id],
    queryFn: async () => [],
  }),
  putEnvironmentDomain: vi.fn(),
  deleteEnvironmentDomain: vi.fn(),
}));
vi.mock("@/web/api/mailpit-settings", () => ({
  saveMailpitSettings: vi.fn(),
  testMailpitConnection: vi.fn(),
}));
vi.mock(
  "../web/routes/$locale/_app/-components/env/delete-environment-card",
  () => ({ DeleteEnvironmentCard: () => <p>delete-card</p> })
);

import { ProjectRoleProvider } from "@/components/project-role";
import { applyBranding } from "@/i18n/branding";
import { environmentUpdateSchema } from "@/lib/validation";
import {
  environmentPayload,
  settingsValues,
} from "../web/routes/$locale/_app/-components/env/settings/settings-form";
import {
  EnvironmentSettingsTabs,
  settingsSearch,
} from "../web/routes/$locale/_app/-components/env/settings/settings-tabs";

const messages = applyBranding(enMessages, {
  appName: "Menara",
  companyName: null,
  allowedEmailDomain: "example.com",
});

type Props = React.ComponentProps<typeof EnvironmentSettingsTabs>;
const ENGINEER = "engineer" as const;
type Role = React.ComponentProps<typeof ProjectRoleProvider>["role"];

const server = (id: string, name: string) => ({
  id,
  name,
  host: "10.0.0.1",
  port: 22,
});

const environment = {
  id: ENV,
  projectId: PROJECT,
  name: "Dev 1",
  slug: "dev-1",
  kind: "dev",
  ownerId: null,
  owner: null,
  url: null,
  appId: null,
  envFileManaged: false,
  entryPort: null,
  services: [
    {
      id: "svc-backend",
      environmentId: ENV,
      role: "backend",
      serverId: SERVER,
      server: server(SERVER, ".10.129"),
      serviceType: "docker",
      serviceName: "dev1-api-1",
      dbType: null,
      dbName: null,
      dbUser: null,
      dbBackupPath: null,
      dbKind: null,
      databaseHostId: null,
      dbRole: null,
      dbPasswordVariable: null,
      mockTimeApiUrl: null,
      hasDbPassword: false,
      hasMockTimeApiKey: false,
    },
    {
      id: "svc-db",
      environmentId: ENV,
      role: "db",
      serverId: SERVER,
      server: server(SERVER, ".10.129"),
      serviceType: "docker",
      serviceName: "pg",
      dbType: "postgres",
      dbName: "kmem_dev1",
      dbUser: null,
      dbBackupPath: "/var/backups/db",
      dbKind: "shared",
      databaseHostId: HOST,
      dbRole: "kmem_dev1",
      dbPasswordVariable: "DB_PASSWORD",
      mockTimeApiUrl: null,
      hasDbPassword: false,
      hasMockTimeApiKey: false,
    },
  ],
} as unknown as Props["environment"];

const withFrontend = {
  ...environment,
  services: [
    ...environment.services,
    {
      ...environment.services[0],
      id: "svc-frontend",
      role: "frontend",
      serviceName: "dev1-web-1",
    },
  ],
} as Props["environment"];

// Backend, frontend and an own-container database, all on SERVER.
const containerEnv = {
  ...withFrontend,
  services: withFrontend.services.map((svc) =>
    svc.role === "db"
      ? {
          ...svc,
          dbKind: "container",
          databaseHostId: null,
          dbRole: null,
          dbPasswordVariable: null,
        }
      : svc
  ),
} as Props["environment"];

const target = (deployed: boolean) =>
  ({
    id: TARGET,
    environmentId: ENV,
    componentKey: "kmem-api",
    repoFullName: "acme/kmem-api",
    ciConnectionId: "0197f3a0-1b2c-7def-8000-0123456789c3",
    serverId: SERVER,
    sourceBranch: "develop",
    autoDeploy: true,
    deployDir: "/deployments/kmem-dev-1",
    services: ["api"],
    tagVariable: "IMAGE_TAG",
    preStartCommand: null,
    healthUrl: null,
    healthTimeoutSeconds: 180,
    backupBeforeDeploy: false,
    deployNextBuild: false,
    recentBuilds: [],
    recentDeployments: deployed ? [{ id: "dep-1", status: "success" }] : [],
  }) as unknown as Props["targets"][number];

const noDomain = {
  domain: null,
  zones: [{ id: ZONE, name: "example.net" }],
  entryPort: null,
} as unknown as Props["domain"];

const tunnelDomain = {
  domain: {
    kind: "tunnel",
    hostname: "kmem-dev-1.example.net",
    zoneId: ZONE,
    label: "kmem-dev-1",
    accessPolicyId: "pol",
    provisioned: false,
    tunnelName: null,
  },
  zones: [{ id: ZONE, name: "example.net" }],
  entryPort: 8104,
} as unknown as Props["domain"];

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;

async function settle() {
  for (let i = 0; i < 6; i++) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }
}

let queryClient: QueryClient;

function defaults(props: Partial<Props>): Props {
  return {
    environment,
    targets: [target(false)],
    domain: noDomain,
    mailpit: null,
    servers: [
      { id: SERVER, name: ".10.129" },
      { id: OTHER_SERVER, name: ".10.115" },
    ],
    projects: [],
    projectKey: "KMEM",
    canManageServers: true,
    canDuplicate: true,
    ...props,
  };
}

// Renders (or re-renders, keeping the form's state) the tabs.
async function render(props: Partial<Props> = {}, role: Role = ENGINEER) {
  await act(async () => {
    root.render(
      <QueryClientProvider client={queryClient}>
        <IntlProvider locale="en" messages={messages}>
          <ProjectRoleProvider role={role}>
            <EnvironmentSettingsTabs {...defaults(props)} />
          </ProjectRoleProvider>
        </IntlProvider>
      </QueryClientProvider>
    );
  });
  await settle();
}

async function mount(props: Partial<Props> = {}, role: Role = ENGINEER) {
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  await render(props, role);
}

const t = messages.environmentSettings;
const byText = (selector: string, text: string) =>
  [...document.querySelectorAll<HTMLElement>(selector)].find(
    (el) => el.textContent?.trim() === text
  );

async function click(el: HTMLElement | null | undefined) {
  if (!el) throw new Error("element not found");
  await act(async () => el.click());
  await settle();
}

const openTab = (label: string) => click(byText('[role="tab"]', label));
const openAdvanced = () =>
  click(byText("button", messages.setup.advancedOptions));
const serverSelects = () =>
  document.querySelectorAll<HTMLElement>("[data-server-select]");

function type(input: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(
    HTMLInputElement.prototype,
    "value"
  )?.set;
  setter?.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
}

const COMPONENTS = [
  { componentKey: "kmem-api", repoFullName: "acme/kmem-api" },
  { componentKey: "kmem-web", repoFullName: "acme/kmem-web" },
];

beforeEach(() => {
  api.listVariables.mockResolvedValue({ variables: [], hasApp: false });
  api.listSources.mockImplementation(async () => COMPONENTS);
  api.orgRole = "admin";
  api.updateEnvironment.mockResolvedValue({
    success: true,
    data: { id: ENV },
  });
  api.updateDeployTarget.mockResolvedValue({ pipelineFileFailures: [] });
  api.checkEnvironmentSlug.mockResolvedValue({ code: null });
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.clearAllMocks();
});

describe("environment settings tabs", () => {
  const tabLabels = () =>
    [...document.querySelectorAll('[role="tab"]')].map((el) =>
      el.textContent?.trim()
    );

  it("renders seven tabs for an engineer, Variables after General, Storage after Database", async () => {
    await mount();
    expect(tabLabels()).toEqual([
      t.tabGeneral,
      t.tabVariables,
      t.tabSourceDeploy,
      t.tabDatabase,
      t.tabStorage,
      t.tabDomain,
      t.tabMailMockTime,
    ]);
  });

  it("lists exactly Unspecified, Dev, Release, Production, Demo in the Kind select", async () => {
    await mount();
    await click(document.querySelector<HTMLElement>("#env-kind"));
    const options = [...document.querySelectorAll('[role="option"]')].map(
      (el) => el.textContent?.trim()
    );
    expect(options).toEqual([
      messages.environmentForm.kindNone,
      "Dev",
      "Release",
      "Production",
      "Demo",
    ]);
  });

  it("uses line tabs, the page-level navigation look", async () => {
    await mount();
    const list = document.querySelector('[role="tablist"]');
    expect(list?.getAttribute("data-variant")).toBe("line");
  });

  it("renders the danger zone at the end of General", async () => {
    await mount();
    const general = document.querySelector<HTMLElement>('[role="tabpanel"]');
    const danger = general?.querySelector<HTMLElement>("#danger-zone");
    expect(danger?.textContent).toContain(t.dangerZoneTitle);
    const cards = [
      ...(general?.querySelectorAll<HTMLElement>("[data-slot=card]") ?? []),
    ].filter((c) => !c.parentElement?.closest("[data-slot=card]"));
    expect(cards.at(-1)).toBe(danger);
  });

  it("maps tab=danger to general", () => {
    expect(settingsSearch({ tab: "danger" })).toEqual({
      tab: "general",
      focus: "danger",
    });
    expect(settingsSearch({ tab: "source" })).toEqual({ tab: "source" });
  });

  it("loads variables only when the tab opens", async () => {
    await mount();
    expect(api.listVariables).not.toHaveBeenCalled();
    await openTab(t.tabVariables);
    expect(api.listVariables).toHaveBeenCalledTimes(1);
    expect(document.body.textContent).toContain(messages.variables.emptyTitle);
  });

  it("hides the Variables tab without variable:read", async () => {
    await mount({}, "qa");
    expect(tabLabels()).not.toContain(t.tabVariables);
  });

  it("?tab=variables without variable:read opens General and fetches nothing", async () => {
    await mount({ tab: "variables" }, "qa");
    expect(
      document
        .querySelector('[role="tab"][aria-selected="true"]')
        ?.textContent?.trim()
    ).toBe(t.tabGeneral);
    expect(api.listVariables).not.toHaveBeenCalled();
  });

  it("the embedded list renders no second page heading", async () => {
    await mount({ tab: "variables" });
    expect(document.body.textContent).toContain(messages.variables.emptyTitle);
    expect(document.querySelectorAll("h1").length).toBe(0);
  });

  it("an environment without services still opens Settings", async () => {
    await mount({ environment: { ...environment, services: [] } });
    expect(document.querySelectorAll('[role="tab"]').length).toBe(7);
    await openTab(t.tabMailMockTime);
    expect(document.body.textContent).not.toContain("has no backend service");
  });

  it("URL is read-only with a domain", async () => {
    await mount({ domain: tunnelDomain });
    const url = document.querySelector<HTMLInputElement>("#env-url");
    expect(url?.disabled).toBe(true);
  });

  it("URL is editable under Advanced options without a domain", async () => {
    await mount();
    expect(document.querySelector("#env-url")).toBeNull();
    await openAdvanced();
    const url = document.querySelector<HTMLInputElement>("#env-url");
    expect(url).not.toBeNull();
    expect(url?.disabled).toBe(false);
  });

  it("one server picker", async () => {
    await mount();
    await openTab(t.tabSourceDeploy);
    expect(serverSelects()).toHaveLength(1);
    expect(serverSelects()[0]?.id).toBe("env-server");
    await openAdvanced();
    const ids = [...serverSelects()].map((el) => el.id);
    expect(ids).toContain("env-server");
    expect(ids).toContain("server-backend");
    expect(ids.length).toBeGreaterThan(1);
  });

  it("server locked after first deploy", async () => {
    api.orgRole = "engineer";
    await mount({ targets: [target(true)], canManageServers: false });
    await openTab(t.tabSourceDeploy);
    const select = document.querySelector<HTMLElement>("#env-server");
    expect(
      select?.hasAttribute("data-disabled") ||
        select?.getAttribute("aria-disabled") === "true" ||
        (select as HTMLButtonElement | null)?.disabled
    ).toBe(true);
    expect(document.body.textContent).toContain(t.serverLocked);
  });

  it("server stays open for engineers before the first deploy", async () => {
    api.orgRole = "engineer";
    await mount({ targets: [target(false)], canManageServers: false });
    await openTab(t.tabSourceDeploy);
    const select = document.querySelector<HTMLElement>("#env-server");
    expect(select?.hasAttribute("data-disabled")).toBe(false);
    expect(document.body.textContent).not.toContain(t.serverLocked);
  });

  it("saving one tab keeps others", async () => {
    await mount();
    const name = document.querySelector<HTMLInputElement>(
      "#env-name"
    ) as HTMLInputElement;
    await act(async () => type(name, "Dev One"));
    await click(byText("button", messages.environmentForm.saveChanges));
    expect(api.updateEnvironment).toHaveBeenCalledTimes(1);
    const [id, payload] = api.updateEnvironment.mock.calls[0] ?? [];
    expect(id).toBe(ENV);
    expect(payload).toMatchObject({
      name: "Dev One",
      hasDatabase: true,
      dbKind: "shared",
      dbName: "kmem_dev1",
      databaseHostId: HOST,
      dbRole: "kmem_dev1",
      dbPasswordVariable: "DB_PASSWORD",
      backendServerId: SERVER,
      backendServiceName: "dev1-api-1",
    });
    expect(payload).not.toHaveProperty("dbPassword");
    expect(api.updateDeployTarget).not.toHaveBeenCalled();
  });
  it("Source & Deploy saves the environment, then only the changed target fields", async () => {
    await mount();
    await openTab(t.tabSourceDeploy);
    await click(document.getElementById("env-target-0-source-branch"));
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    await click(
      [
        ...document.querySelectorAll<HTMLElement>(
          '[data-slot="combobox-item"]'
        ),
      ].find((item) => item.textContent === "release")
    );
    await click(byText("button", messages.environmentForm.saveChanges));
    expect(api.updateEnvironment).toHaveBeenCalledTimes(1);
    expect(api.updateDeployTarget).toHaveBeenCalledWith(TARGET, {
      sourceBranch: "release",
    });
    expect(api.updateEnvironment.mock.invocationCallOrder[0] ?? 0).toBeLessThan(
      api.updateDeployTarget.mock.invocationCallOrder[0] ?? 0
    );
  });

  it("an invalid advanced field opens Advanced options on save", async () => {
    await mount();
    await openAdvanced();
    const url = document.querySelector<HTMLInputElement>(
      "#env-url"
    ) as HTMLInputElement;
    await act(async () => type(url, "not a url"));
    await openAdvanced();
    expect(document.querySelector("#env-url")).toBeNull();
    await click(byText("button", messages.environmentForm.saveChanges));
    expect(api.updateEnvironment).not.toHaveBeenCalled();
    expect(document.querySelector("#env-url")).not.toBeNull();
    expect(document.body.textContent).toContain(
      messages.environmentForm.urlInvalid
    );
  });
  it("without server:manage a save sends the info fields only", async () => {
    api.orgRole = "engineer";
    await mount({ canManageServers: false });
    const name = document.querySelector<HTMLInputElement>(
      "#env-name"
    ) as HTMLInputElement;
    await act(async () => type(name, "Dev One"));
    await click(byText("button", messages.environmentForm.saveChanges));
    const [, payload] = api.updateEnvironment.mock.calls[0] ?? [];
    expect(payload).toEqual({
      projectId: PROJECT,
      name: "Dev One",
      kind: "dev",
      ownerId: null,
      url: null,
    });
  });
  it("an admin keeps the server picker after the first deploy", async () => {
    await mount({ targets: [target(true)] });
    await openTab(t.tabSourceDeploy);
    const select = document.querySelector<HTMLElement>("#env-server");
    expect(select?.hasAttribute("data-disabled")).toBe(false);
    expect(document.body.textContent).not.toContain(t.serverLocked);
  });

  it("the one server picker moves every service and target", async () => {
    await mount({ environment: containerEnv });
    await openTab(t.tabSourceDeploy);
    await click(document.querySelector<HTMLElement>("#env-server"));
    await click(byText('[role="option"]', ".10.115"));
    await click(byText("button", messages.environmentForm.saveChanges));
    const [, payload] = api.updateEnvironment.mock.calls[0] ?? [];
    expect(payload).toMatchObject({
      backendServerId: OTHER_SERVER,
      frontendServerId: OTHER_SERVER,
      dbServerId: OTHER_SERVER,
      dbKind: "container",
    });
    expect(api.updateDeployTarget).toHaveBeenCalledWith(TARGET, {
      serverId: OTHER_SERVER,
    });
  });

  it("the Database tab saves its fields", async () => {
    await mount();
    await openTab(t.tabDatabase);
    const dbName = document.querySelector<HTMLInputElement>(
      'input[name="dbName"]'
    ) as HTMLInputElement;
    expect(dbName.value).toBe("kmem_dev1");
    await act(async () => type(dbName, "kmem_dev1b"));
    await click(byText("button", messages.environmentForm.saveChanges));
    const [, payload] = api.updateEnvironment.mock.calls[0] ?? [];
    expect(payload).toMatchObject({
      name: "Dev 1",
      hasDatabase: true,
      dbKind: "shared",
      dbName: "kmem_dev1b",
      databaseHostId: HOST,
    });
  });

  it("the Mail & Mock time tab saves the mock-time API", async () => {
    await mount();
    await openTab(t.tabMailMockTime);
    const url = document.querySelector<HTMLInputElement>(
      'input[name="backendMockTimeApiUrl"]'
    ) as HTMLInputElement;
    await act(async () => type(url, "https://api.example.com/clock"));
    const saves = [...document.querySelectorAll<HTMLElement>("button")].filter(
      (b) => b.textContent?.trim() === messages.environmentForm.saveChanges
    );
    await click(saves.at(-1));
    const [, payload] = api.updateEnvironment.mock.calls[0] ?? [];
    expect(payload).toMatchObject({
      backendMockTimeApiUrl: "https://api.example.com/clock",
      dbName: "kmem_dev1",
    });
    expect(payload).not.toHaveProperty("backendMockTimeApiKey");
  });

  it("a domain without a stored URL shows the derived address", async () => {
    await mount({ domain: tunnelDomain });
    const url = document.querySelector<HTMLInputElement>("#env-url");
    expect(url?.value).toBe("https://kmem-dev-1.example.net");
    expect(url?.disabled).toBe(true);
  });

  it("with a domain a save leaves the URL to the server", async () => {
    await mount({ domain: tunnelDomain });
    await click(byText("button", messages.environmentForm.saveChanges));
    const [, payload] = api.updateEnvironment.mock.calls[0] ?? [];
    expect(payload).not.toHaveProperty("url");
  });

  it("removing the domain keeps the URL and unlocks the field", async () => {
    const bound = {
      ...environment,
      url: "https://kmem-dev-1.example.net",
    } as Props["environment"];
    await mount({ environment: bound, domain: tunnelDomain });
    await render({ environment: bound, domain: noDomain });
    await openAdvanced();
    const url = document.querySelector<HTMLInputElement>("#env-url");
    expect(url?.disabled).toBe(false);
    expect(url?.value).toBe("https://kmem-dev-1.example.net");
  });

  it("an added target joins the form without dropping unsaved edits", async () => {
    await mount();
    const name = document.querySelector<HTMLInputElement>(
      "#env-name"
    ) as HTMLInputElement;
    await act(async () => type(name, "Dev One"));
    const added = {
      ...target(false),
      id: "0197f3a0-1b2c-7def-8000-0123456789aa",
      componentKey: "kmem-web",
      repoFullName: "acme/kmem-web",
    } as Props["targets"][number];
    await render({ targets: [target(false), added] });
    expect(document.querySelector<HTMLInputElement>("#env-name")?.value).toBe(
      "Dev One"
    );
    await openTab(t.tabSourceDeploy);
    expect(document.body.textContent).toContain("acme/kmem-web");
    expect(document.body.textContent).toContain("acme/kmem-api");
    await click(byText("button", messages.environmentForm.saveChanges));
    expect(api.updateDeployTarget).not.toHaveBeenCalled();
  });

  it("Advanced options reopen on every failed save", async () => {
    await mount();
    await openAdvanced();
    const url = document.querySelector<HTMLInputElement>(
      "#env-url"
    ) as HTMLInputElement;
    await act(async () => type(url, "not a url"));
    const save = () =>
      click(byText("button", messages.environmentForm.saveChanges));
    await save();
    expect(document.querySelector("#env-url")).not.toBeNull();
    await openAdvanced();
    expect(document.querySelector("#env-url")).toBeNull();
    await save();
    expect(document.querySelector("#env-url")).not.toBeNull();
    expect(api.updateEnvironment).not.toHaveBeenCalled();
  });
  it("an engineer before the first deploy moves the app, its container database and targets", async () => {
    api.orgRole = "engineer";
    await mount({ environment: containerEnv, canManageServers: false });
    await openTab(t.tabSourceDeploy);
    await click(document.querySelector<HTMLElement>("#env-server"));
    await click(byText('[role="option"]', ".10.115"));
    await click(byText("button", messages.environmentForm.saveChanges));
    const [, payload] = api.updateEnvironment.mock.calls[0] ?? [];
    expect(payload).toEqual({
      projectId: PROJECT,
      name: "Dev 1",
      kind: "dev",
      ownerId: null,
      url: null,
      backendServerId: OTHER_SERVER,
      frontendServerId: OTHER_SERVER,
      dbServerId: OTHER_SERVER,
    });
    expect(api.updateDeployTarget).toHaveBeenCalledWith(TARGET, {
      serverId: OTHER_SERVER,
    });
  });

  it("moving away from a shared database's host is blocked and keeps dbServerId", async () => {
    await mount({ environment: withFrontend });
    await openTab(t.tabSourceDeploy);
    await click(document.querySelector<HTMLElement>("#env-server"));
    await click(byText('[role="option"]', ".10.115"));
    expect(document.body.textContent).toContain(t.serverSharedDbElsewhere);
    const save = byText(
      "button",
      messages.environmentForm.saveChanges
    ) as HTMLButtonElement;
    expect(save.disabled).toBe(true);
    await click(save);
    expect(api.updateEnvironment).not.toHaveBeenCalled();
  });

  it("an engineer is not offered a server away from the shared database's host", async () => {
    api.orgRole = "engineer";
    await mount({ environment: withFrontend, canManageServers: false });
    await openTab(t.tabSourceDeploy);
    await click(document.querySelector<HTMLElement>("#env-server"));
    const options = [...document.querySelectorAll('[role="option"]')].map(
      (el) => el.textContent?.trim()
    );
    expect(options).toEqual([".10.129"]);
  });
});

describe("adding a deploy target from Source & Deploy", () => {
  const tDeploys = messages.deploys;
  const addButtons = () =>
    [...document.querySelectorAll<HTMLElement>("button")].filter(
      (b) => b.textContent?.trim() === tDeploys.addTarget
    );
  const dialog = () => document.querySelector('[role="dialog"]');

  it("offers Add target under the empty state, without opening Advanced options", async () => {
    await mount({ targets: [] });
    await openTab(t.tabSourceDeploy);
    expect(document.body.textContent).toContain(t.noTargets);
    expect(addButtons()).toHaveLength(1);
    await openAdvanced();
    expect(addButtons()).toHaveLength(1);
  });

  it("offers Add target under the targets list, without opening Advanced options", async () => {
    await mount();
    await openTab(t.tabSourceDeploy);
    expect(addButtons()).toHaveLength(1);
    await openAdvanced();
    expect(addButtons()).toHaveLength(1);
  });

  it("opens the add-target dialog when asked to (?add=target)", async () => {
    const onAddingTargetChange = vi.fn();
    await mount({
      targets: [],
      tab: "source",
      addingTarget: true,
      onAddingTargetChange,
    });
    expect(dialog()?.textContent).toContain(tDeploys.form.createTitle);
    await click(
      [...(dialog()?.querySelectorAll<HTMLElement>("button") ?? [])].find(
        (b) => b.textContent?.trim() === messages.common.cancel
      )
    );
    expect(onAddingTargetChange).toHaveBeenLastCalledWith(false);
  });

  it("never asks for a service key as free text", async () => {
    await mount({ targets: [] });
    await openTab(t.tabSourceDeploy);
    await click(addButtons()[0]);
    expect(dialog()?.querySelector('input[name="componentKey"]')).toBeNull();
    expect(dialog()?.querySelector("#target-component")).not.toBeNull();
  });

  it("picks the service from the project's services and preselects the one not yet targeted", async () => {
    await mount();
    await openTab(t.tabSourceDeploy);
    await click(addButtons()[0]);
    expect(dialog()?.querySelector('input[name="componentKey"]')).toBeNull();
    const trigger = dialog()?.querySelector<HTMLElement>("#target-component");
    expect(trigger?.textContent).toContain("kmem-web");
    expect(trigger?.textContent).toContain("acme/kmem-web");
    await click(trigger);
    const options = [...document.querySelectorAll('[role="option"]')].map(
      (el) => el.textContent
    );
    expect(options).toHaveLength(2);
    expect(options[0]).toContain("kmem-api");
    expect(options[0]).toContain("acme/kmem-api");
  });

  const submit = () =>
    [...(dialog()?.querySelectorAll<HTMLButtonElement>("button") ?? [])].find(
      (b) => b.textContent?.trim() === tDeploys.form.create
    );
  const openDialog = async (props: Partial<Props>) => {
    await mount(props);
    await openTab(t.tabSourceDeploy);
    await click(addButtons()[0]);
  };

  it("says the project has no services instead of an empty Select", async () => {
    api.listSources.mockImplementation(async () => []);
    await openDialog({ targets: [] });
    expect(dialog()?.textContent).toContain(tDeploys.form.noComponents);
    expect(dialog()?.querySelector("#target-component")).toBeNull();
    expect(dialog()?.querySelector('input[name="componentKey"]')).toBeNull();
    expect(submit()?.disabled).toBe(true);
  });

  it("says every service already has a target", async () => {
    api.listSources.mockImplementation(async () => [COMPONENTS[0]!]);
    await openDialog({});
    expect(dialog()?.textContent).toContain(
      tDeploys.form.allComponentsTargeted
    );
    expect(dialog()?.querySelector("#target-component")).toBeNull();
    expect(submit()?.disabled).toBe(true);
  });

  it("shows a disabled Select, not free text, while the project's services load", async () => {
    api.listSources.mockImplementation(() => new Promise(() => {}));
    await openDialog({ targets: [] });
    const trigger = dialog()?.querySelector<HTMLElement>("#target-component");
    expect(trigger).not.toBeNull();
    expect(trigger?.hasAttribute("data-disabled")).toBe(true);
    expect(dialog()?.querySelector('input[name="componentKey"]')).toBeNull();
    expect(submit()?.disabled).toBe(true);
  });

  it("shows a load error with Retry instead of falling back to free text", async () => {
    api.listSources.mockImplementation(async () => {
      throw new Error("boom");
    });
    await openDialog({ targets: [] });
    expect(dialog()?.textContent).toContain(tDeploys.form.componentsLoadFailed);
    expect(dialog()?.querySelector('input[name="componentKey"]')).toBeNull();
    expect(submit()?.disabled).toBe(true);
    api.listSources.mockImplementation(async () => COMPONENTS);
    await click(
      [...(dialog()?.querySelectorAll<HTMLElement>("button") ?? [])].find(
        (b) => b.textContent?.trim() === tDeploys.form.componentsRetry
      )
    );
    expect(dialog()?.querySelector("#target-component")).not.toBeNull();
    expect(submit()?.disabled).toBe(false);
  });

  it("preselects nothing when more than one service is free", async () => {
    await mount({ targets: [] });
    await openTab(t.tabSourceDeploy);
    await click(addButtons()[0]);
    const trigger = dialog()?.querySelector<HTMLElement>("#target-component");
    expect(trigger?.textContent).toContain(tDeploys.form.componentPlaceholder);
  });
});

describe("settingsSearch", () => {
  it("keeps a known tab and the add-target request", () => {
    expect(settingsSearch({ tab: "source", add: "target" })).toEqual({
      tab: "source",
      add: "target",
    });
    expect(settingsSearch({ tab: "variables" })).toEqual({ tab: "variables" });
    expect(settingsSearch({ tab: "nope", add: "nope" })).toEqual({});
  });
});

describe("environmentPayload", () => {
  it("an admin's save of an environment without a backend service passes the update schema", () => {
    const saved = settingsValues({ ...environment, services: [] }, []);
    const payload = environmentPayload({ ...saved, name: "Dev 2" }, saved, {
      canManageServers: true,
      hasDomain: false,
    });
    expect(payload).not.toHaveProperty("backendServerId");
    expect(payload).not.toHaveProperty("backendServiceType");
    expect(payload).not.toHaveProperty("backendServiceName");
    expect(environmentUpdateSchema.safeParse(payload).success).toBe(true);
  });

  it("sends an engineer's changed server ids only, never other bindings", () => {
    const saved = settingsValues(environment, [target(false)]);
    const moved = { ...saved, backendServerId: OTHER_SERVER };
    expect(
      environmentPayload(moved, saved, {
        canManageServers: false,
        hasDomain: false,
      })
    ).toEqual({
      projectId: PROJECT,
      name: "Dev 1",
      kind: "dev",
      ownerId: null,
      url: null,
      backendServerId: OTHER_SERVER,
    });
  });
});

describe("the URL name field", () => {
  const slugInput = () =>
    document.querySelector<HTMLInputElement>("#env-slug") as HTMLInputElement;
  const save = () =>
    click(byText("button", messages.environmentForm.saveChanges));
  const errors = messages.actionErrors;
  // Past the live check's debounce.
  const pause = () =>
    act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 450));
    });

  it("renames, previews the new address and opens Settings there", async () => {
    api.updateEnvironment.mockResolvedValue({
      success: true,
      data: { id: ENV, projectId: PROJECT, slug: "dev-west" },
    });
    await mount();
    await openAdvanced();
    expect(slugInput().value).toBe("dev-1");
    expect(slugInput().disabled).toBe(false);
    await act(async () => type(slugInput(), "Dev-West "));
    expect(slugInput().value).toBe("dev-west");
    expect(document.body.textContent).toContain(
      t.slugPreview.replace("{path}", "/KMEM/dev-west").replace(/<\/?ltr>/g, "")
    );
    // The path is isolated left to right, so Arabic keeps its order.
    const path = [...document.querySelectorAll("bdi")].find(
      (el) => el.textContent === "/KMEM/dev-west"
    );
    expect(path?.getAttribute("dir")).toBe("ltr");
    await pause();
    await settle();
    expect(api.checkEnvironmentSlug).toHaveBeenCalledWith(
      PROJECT,
      "dev-west",
      ENV
    );
    await save();
    const [, payload] = api.updateEnvironment.mock.calls[0] ?? [];
    expect(payload).toMatchObject({ slug: "dev-west" });
    expect(api.replace).toHaveBeenCalledWith("/KMEM/dev-west/settings");
  });

  it("keeps the search and hash when it opens the new address", async () => {
    api.updateEnvironment.mockResolvedValue({
      success: true,
      data: { id: ENV, projectId: PROJECT, slug: "dev-west" },
    });
    const before = window.location.href;
    window.history.replaceState(
      null,
      "",
      "/KMEM/dev-1/settings?tab=general#slug"
    );
    try {
      await mount();
      await openAdvanced();
      await act(async () => type(slugInput(), "dev-west"));
      await pause();
      await settle();
      await save();
      expect(api.replace).toHaveBeenCalledWith(
        "/KMEM/dev-west/settings?tab=general#slug"
      );
    } finally {
      window.history.replaceState(null, "", before);
    }
  });

  it("sends no slug and stays put when it is unchanged", async () => {
    api.updateEnvironment.mockResolvedValue({
      success: true,
      data: { id: ENV, projectId: PROJECT, slug: "dev-1" },
    });
    await mount();
    const name = document.querySelector<HTMLInputElement>(
      "#env-name"
    ) as HTMLInputElement;
    await act(async () => type(name, "Dev One"));
    await save();
    const [, payload] = api.updateEnvironment.mock.calls[0] ?? [];
    expect(payload).not.toHaveProperty("slug");
    expect(api.replace).not.toHaveBeenCalled();
    expect(api.checkEnvironmentSlug).not.toHaveBeenCalled();
  });

  it("checks the shared rules before saving", async () => {
    await mount();
    await openAdvanced();
    for (const [typed, code] of [
      ["dev 1", "environmentSlugInvalid"],
      ["-dev", "environmentSlugInvalid"],
      ["issues", "environmentSlugReserved"],
    ] as const) {
      await act(async () => type(slugInput(), typed));
      await settle();
      expect(document.body.textContent, typed).toContain(errors[code]);
      await save();
      expect(api.updateEnvironment, typed).not.toHaveBeenCalled();
    }
    expect(api.checkEnvironmentSlug).not.toHaveBeenCalled();
  });

  it("shows a slug another environment uses or used while typing", async () => {
    api.checkEnvironmentSlug.mockResolvedValue({
      code: "environmentSlugAliasTaken",
    });
    await mount();
    await openAdvanced();
    await act(async () => type(slugInput(), "qa"));
    expect(document.body.textContent).not.toContain(
      errors.environmentSlugAliasTaken
    );
    await pause();
    await settle();
    expect(document.body.textContent).toContain(
      errors.environmentSlugAliasTaken
    );
  });

  it("shows the server's refusal at the field", async () => {
    api.updateEnvironment.mockResolvedValue({
      success: false,
      message: "taken",
      code: "environmentSlugTaken",
    });
    await mount();
    await openAdvanced();
    await act(async () => type(slugInput(), "uat"));
    await save();
    expect(document.body.textContent).toContain(errors.environmentSlugTaken);
    expect(api.toast.error).not.toHaveBeenCalled();
    expect(api.replace).not.toHaveBeenCalled();
  });

  it("an older slug over today's limit doesn't block other edits", async () => {
    const legacy = "kmem-dev-1-on-the-old-server-in-the-west-wing";
    await mount({ environment: { ...environment, slug: legacy } });
    const name = document.querySelector<HTMLInputElement>(
      "#env-name"
    ) as HTMLInputElement;
    await act(async () => type(name, "Dev One"));
    await save();
    expect(api.updateEnvironment).toHaveBeenCalledTimes(1);
  });
});

// @vitest-environment happy-dom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { FormProvider, useForm } from "react-hook-form";
import { IntlProvider } from "use-intl";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import messages from "../messages/en.json";

const SERVER = "0197f3a0-1b2c-7def-8000-0123456789c1";
const ENGINEER = "engineer" as const;
const CONNECTION = "0197f3a0-1b2c-7def-8000-0123456789c3";
const ENV = "0197f3a0-1b2c-7def-8000-0123456789e1";

const api = vi.hoisted(() => ({
  createDeployTarget: vi.fn(),
  toast: { success: vi.fn(), error: vi.fn(), warning: vi.fn() },
  // The project's services (its Sources) and their build specs.
  sources: [] as {
    componentKey: string;
    repoFullName: string;
    ciConnectionId: string;
  }[],
  branches: ["main", "kestrel/development"],
  // The repositories the branch pickers asked to list.
  branchRefs: [] as unknown[],
  services: [] as { key: string; buildSpec: unknown }[],
}));
// Started runs show a toast (components/run-toasts.tsx); recorded here.
const runToasts = vi.hoisted(() => ({
  start: vi.fn(),
  router: { push: vi.fn() },
}));
// It reads its own data (tests/chat-discuss.test.tsx).
vi.mock("@/web/components/chat/discuss-in-chat", () => ({
  DiscussInChatButton: () => null,
  useDiscussInChat: () => null,
}));
vi.mock("@/components/run-toasts", () => ({
  useRunToast: () => runToasts.start,
  useEnvPath: () => "/ACME/dev",
}));
vi.mock("sonner", () => ({ toast: api.toast }));
vi.mock("@/web/api/deploys", () => ({
  createDeployTarget: api.createDeployTarget,
  updateDeployTarget: vi.fn(),
  getImportOptionsQuery: () => ({
    queryKey: ["import-options"],
    queryFn: async () => ({ canImport: false, connections: [] }),
  }),
}));
vi.mock("@/web/api/service-catalog", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  listServicesQuery: () => ({
    queryKey: ["service-catalog"],
    queryFn: async () => api.services,
  }),
  // No pipeline in CI: the target card shows no "In CI" group.
  componentPipelinesQuery: (componentKey: string, branch: string) => ({
    queryKey: ["service-catalog", "pipelines", componentKey, branch],
    queryFn: async () => ({ pipelines: [], ciUnavailable: false }),
  }),
  startComponentBuild: vi.fn(),
}));
vi.mock("@/web/api/project-sources", () => ({
  listProjectSourcesQuery: () => ({
    queryKey: ["project-sources"],
    queryFn: async () => api.sources,
  }),
}));
vi.mock("@/web/api/ci-connections", () => ({
  repoBranchesQuery: (
    ref: { connectionId: string; repoFullName: string } | null,
    enabled: boolean
  ) => ({
    queryKey: ["branches", ref?.connectionId, ref?.repoFullName],
    queryFn: async () => {
      api.branchRefs.push(ref);
      return { branches: api.branches };
    },
    enabled: enabled && ref !== null,
    retry: false,
  }),
}));
vi.mock("@/web/api/variables", () => ({ setEnvFileManaged: vi.fn() }));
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

import { DialogProvider } from "@/components/dialog-provider";
import { ProjectRoleProvider } from "@/components/project-role";
import { DeploysClient } from "../web/routes/$locale/_app/-components/env/deploys/deploys-client";
import { TargetFormDialog } from "../web/routes/$locale/_app/-components/env/deploys/target-form-dialog";
import { SourceDeployTab } from "../web/routes/$locale/_app/-components/env/settings/source-deploy-tab";

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;

async function settle() {
  for (let i = 0; i < 4; i++) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }
}

async function render(ui: React.ReactNode) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  await act(async () => {
    root.render(
      <QueryClientProvider client={queryClient}>
        <IntlProvider locale="en" messages={messages} timeZone="UTC">
          <DialogProvider>
            <ProjectRoleProvider role={ENGINEER}>{ui}</ProjectRoleProvider>
          </DialogProvider>
        </IntlProvider>
      </QueryClientProvider>
    );
  });
  await settle();
}

beforeEach(() => {
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(() => {
  api.sources = [];
  api.services = [];
  api.branchRefs = [];
  act(() => root.unmount());
  container.remove();
  document.body.innerHTML = "";
  vi.clearAllMocks();
});

type FormProps = React.ComponentProps<typeof FormProvider>;
const f = messages.deploys.form;
const field = (name: string) =>
  document.querySelector<HTMLInputElement>(`input[name="${name}"]`);
const hasLabel = (text: string) =>
  [...document.querySelectorAll("label")].some(
    (l) => l.textContent?.trim() === text
  );

async function type(name: string, value: string) {
  const input = field(name);
  if (!input) throw new Error(`no input ${name}`);
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      "value"
    )?.set;
    setter?.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

const branchTrigger = (id = "target-source-branch") =>
  document.getElementById(id);

async function pickBranch(branch: string, id?: string) {
  await act(async () => branchTrigger(id)?.click());
  await settle();
  await act(async () => {
    await new Promise((r) => setTimeout(r, 20));
  });
  const item = [
    ...document.querySelectorAll<HTMLElement>('[data-slot="combobox-item"]'),
  ].find((el) => el.textContent === branch);
  if (!item) throw new Error(`no branch ${branch}`);
  await act(async () => item.click());
  await settle();
}

async function pickKind(label: string) {
  const radio = [...document.querySelectorAll<HTMLElement>('[role="radio"]')]
    .map((el) => el.closest("label") ?? el)
    .find((el) => el.textContent?.trim() === label);
  const target = radio?.querySelector<HTMLElement>('[role="radio"]') ?? radio;
  if (!target) throw new Error(`no kind ${label}`);
  await act(async () => target.click());
  await settle();
}

const PROJECT = "0197f3a0-1b2c-7def-8000-0123456789a1";

/** The project has one service: the dialog preselects it. */
function oneService(componentKey = "core-web") {
  api.sources = [
    {
      componentKey,
      repoFullName: `acme/${componentKey}`,
      ciConnectionId: CONNECTION,
    },
  ];
  api.services = [{ key: componentKey, buildSpec: { branches: ["main"] } }];
}

const dialog = () => (
  <TargetFormDialog
    open
    onOpenChange={() => {}}
    environment={{ id: ENV, projectId: PROJECT }}
    servers={[{ id: SERVER, name: ".10.129" }]}
  />
);
const checkedKind = () =>
  document
    .querySelector('[role="radio"][aria-checked="true"]')
    ?.closest("label")
    ?.textContent?.trim();

describe("the kind follows the service", () => {
  const withServices = (...services: { key: string; artifact?: string }[]) => {
    api.sources = services.map(({ key }) => ({
      componentKey: key,
      repoFullName: `acme/${key}`,
      ciConnectionId: CONNECTION,
    }));
    api.services = services.map(({ key, artifact }) => ({
      key,
      buildSpec: artifact
        ? { artifact: { kind: artifact, path: "x" } }
        : { branches: ["main"] },
    }));
  };
  const appDialog = (targetedKeys: string[]) => (
    <TargetFormDialog
      open
      onOpenChange={() => {}}
      environment={{ id: ENV, projectId: PROJECT }}
      servers={[{ id: SERVER, name: ".10.129" }]}
      targetedKeys={targetedKeys}
    />
  );

  it.each([
    ["Jar for a jar component", "jar", f.kindJar],
    ["Static web for a static component", "static", f.kindStatic],
  ])("preselects %s", async (_label, artifact, kindLabel) => {
    withServices({ key: "core" }, { key: "core-web", artifact });
    await render(appDialog(["core"]));
    expect(checkedKind()).toBe(kindLabel);
    expect(hasLabel(f.services)).toBe(false);
  });

  it("keeps Compose for a container component", async () => {
    withServices({ key: "core" }, { key: "core-web", artifact: "jar" });
    await render(appDialog(["core-web"]));
    expect(checkedKind()).toBe(f.kindCompose);
  });

  it("offers every project service, the targeted ones disabled", async () => {
    withServices({ key: "core" }, { key: "cms-web" }, { key: "billing" });
    await render(appDialog(["core"]));
    const trigger = document.getElementById("target-component");
    await act(async () => trigger?.click());
    await settle();
    const options = [...document.querySelectorAll('[role="option"]')];
    expect(options.map((o) => o.textContent)).toEqual([
      expect.stringContaining("core"),
      expect.stringContaining("cms-web"),
      expect.stringContaining("billing"),
    ]);
    expect(options[0]?.getAttribute("aria-disabled")).toBe("true");
    expect(options[1]?.getAttribute("aria-disabled")).not.toBe("true");
  });

  it("says so when the project has no service yet", async () => {
    await render(appDialog([]));
    expect(document.body.textContent).toContain(f.noComponents);
  });
});

describe("target form kinds", () => {
  it("choosing Jar hides the compose fields and shows the jar fields", async () => {
    oneService();
    await render(dialog());
    expect(hasLabel(f.services)).toBe(true);
    expect(hasLabel(f.tagVariable)).toBe(true);
    expect(hasLabel(f.preStartCommand)).toBe(true);
    expect(hasLabel(f.jarName)).toBe(false);

    await pickKind(f.kindJar);
    expect(hasLabel(f.services)).toBe(false);
    expect(hasLabel(f.tagVariable)).toBe(false);
    expect(hasLabel(f.preStartCommand)).toBe(false);
    expect(hasLabel(f.jarDeployDir)).toBe(true);
    expect(hasLabel(f.jarName)).toBe(true);
    expect(hasLabel(f.systemdUnit)).toBe(true);
    expect(hasLabel(f.healthUrl)).toBe(true);
    expect(hasLabel(f.healthTimeoutSeconds)).toBe(true);
  });

  it("Static web shows the web root and the health timeout only", async () => {
    oneService();
    await render(dialog());
    await pickKind(f.kindStatic);
    expect(hasLabel(f.webRoot)).toBe(true);
    expect(hasLabel(f.healthTimeoutSeconds)).toBe(true);
    expect(hasLabel(f.services)).toBe(false);
    expect(hasLabel(f.jarName)).toBe(false);
    expect(hasLabel(f.healthUrl)).toBe(false);
  });

  it("a jar submit sends kind, jarName and systemdUnit, and no compose fields", async () => {
    api.createDeployTarget.mockResolvedValue({ pipelineFileFailures: [] });
    oneService();
    await render(dialog());
    await pickKind(f.kindJar);
    await pickBranch("kestrel/development");
    await type("deployDir", "/opt/core-web");
    await type("jarName", "core-web-service.jar");
    await type("systemdUnit", "core-web");
    const form = document.querySelector("form");
    await act(async () => {
      form?.requestSubmit();
    });
    await settle();
    expect(api.createDeployTarget).toHaveBeenCalledTimes(1);
    const body = api.createDeployTarget.mock.calls[0]?.[0];
    expect(body).toMatchObject({
      kind: "jar",
      jarName: "core-web-service.jar",
      systemdUnit: "core-web",
      deployDir: "/opt/core-web",
      environmentId: ENV,
    });
    expect(body).not.toHaveProperty("services");
    expect(body).not.toHaveProperty("tagVariable");
    expect(body).not.toHaveProperty("preStartCommand");
  });

  it("source branch is a branch picker once a service is picked", async () => {
    // Two services: none is preselected.
    api.sources = ["core", "core-web"].map((componentKey) => ({
      componentKey,
      repoFullName: `acme/${componentKey}`,
      ciConnectionId: CONNECTION,
    }));
    api.services = api.sources.map((s) => ({
      key: s.componentKey,
      buildSpec: { branches: ["main"] },
    }));
    await render(dialog());
    const before = branchTrigger();
    expect(before?.hasAttribute("disabled")).toBe(true);
    expect(document.body.textContent).toContain(messages.branchCombobox.noRepo);
    expect(field("sourceBranch")).toBeNull();
    const component = document.getElementById("target-component");
    await act(async () => component?.click());
    await settle();
    const option = [
      ...document.querySelectorAll<HTMLElement>('[role="option"]'),
    ].find((o) => o.textContent?.includes("core-web"));
    await act(async () => option?.click());
    await settle();
    expect(branchTrigger()?.hasAttribute("disabled")).toBe(false);
    expect(document.body.textContent).not.toContain(
      messages.branchCombobox.noRepo
    );
  });

  it("switching the service clears the branch picked for the previous one", async () => {
    api.sources = ["core", "core-web"].map((componentKey) => ({
      componentKey,
      repoFullName: `acme/${componentKey}`,
      ciConnectionId: CONNECTION,
    }));
    api.services = api.sources.map((s) => ({
      key: s.componentKey,
      buildSpec: { branches: ["main"] },
    }));
    await render(dialog());
    const pickService = async (key: string) => {
      await act(async () =>
        document.getElementById("target-component")?.click()
      );
      await settle();
      const option = [
        ...document.querySelectorAll<HTMLElement>('[role="option"]'),
      ].find(
        (o) =>
          o.textContent?.startsWith(key) &&
          !o.textContent?.startsWith(`${key}-`)
      );
      if (!option) throw new Error(`no service ${key}`);
      await act(async () => option.click());
      await settle();
    };
    await pickService("core-web");
    await pickBranch("kestrel/development");
    expect(branchTrigger()?.textContent).toBe("kestrel/development");
    await pickService("core");
    expect(branchTrigger()?.textContent).toBe(
      messages.branchCombobox.placeholder
    );
  });

  it("empty submit marks the required fields", async () => {
    oneService();
    await render(
      <TargetFormDialog
        open
        onOpenChange={() => {}}
        environment={{ id: ENV, projectId: PROJECT }}
        servers={[
          { id: SERVER, name: ".10.129" },
          { id: "0197f3a0-1b2c-7def-8000-0123456789c2", name: ".10.130" },
        ]}
      />
    );
    await act(async () => {
      document.querySelector("form")?.requestSubmit();
    });
    await settle();
    expect(api.createDeployTarget).not.toHaveBeenCalled();
    const alerts = [...document.querySelectorAll('[role="alert"]')].map((a) =>
      a.textContent?.trim()
    );
    expect(alerts).toContain(messages.common.required);
    const required: [string, string][] = [
      ["serverId", "target-server"],
      ["sourceBranch", "target-source-branch"],
    ];
    for (const [name, id] of required) {
      const control = document.getElementById(id);
      const field = control?.closest('[data-slot="field"]');
      expect(field?.getAttribute("data-invalid")).toBe("true");
      expect(
        field?.querySelector('[aria-invalid="true"]'),
        `${name} control`
      ).not.toBeNull();
      expect(field?.querySelector('[role="alert"]')?.textContent?.trim()).toBe(
        messages.common.required
      );
    }
  });

  it("shows a pipeline-file failure notice after saving", async () => {
    api.createDeployTarget.mockResolvedValue({
      pipelineFileFailures: [{ branch: "main", componentKey: "core-web" }],
    });
    oneService();
    await render(dialog());
    await pickKind(f.kindStatic);
    await pickBranch("main");
    await type("deployDir", "/var/www/core-web");
    await act(async () => {
      document.querySelector("form")?.requestSubmit();
    });
    await settle();
    expect(api.createDeployTarget.mock.calls[0]?.[0]).toMatchObject({
      kind: "static",
    });
    expect(api.toast.warning).toHaveBeenCalledWith(
      messages.newEnvironment.pipelineFileNotCommitted
        .replace("{branch}", "main")
        .replace("{component}", "core-web")
    );
  });
});

function SettingsHarness({ kind }: { kind: "jar" | "compose" }) {
  const form = useForm({
    defaultValues: {
      backendServerId: SERVER,
      frontendServerId: "",
      dbServerId: "",
      hasFrontend: false,
      hasDatabase: false,
      dbKind: "",
      targets: [
        {
          id: "t1",
          componentKey: "core-web",
          repoFullName: "acme/core-web",
          ciConnectionId: CONNECTION,
          kind,
          serverId: SERVER,
          sourceBranch: "main",
          deployDir: "/opt/core-web",
          services: "backend",
          tagVariable: "IMAGE_TAG",
          preStartCommand: "",
          jarName: "core-web-service.jar",
          systemdUnit: "core-web",
          healthUrl: "",
          healthTimeoutSeconds: "180",
          autoDeploy: false,
          backupBeforeDeploy: false,
        },
      ],
    },
  });
  return (
    <FormProvider {...(form as unknown as FormProps)}>
      <SourceDeployTab
        environment={
          { id: ENV, projectId: PROJECT, appId: null, services: [] } as never
        }
        servers={[{ id: SERVER, name: ".10.129" }]}
        canManageServers
        deployed={false}
        onSave={async () => {}}
      />
    </FormProvider>
  );
}

describe("editing a target", () => {
  it("the source branch is a picker of the target's repository", async () => {
    await render(<SettingsHarness kind="compose" />);
    expect(field("targets.0.sourceBranch")).toBeNull();
    const id = "env-target-0-source-branch";
    expect(branchTrigger(id)?.textContent).toBe("main");
    await pickBranch("kestrel/development", id);
    expect(api.branchRefs).toEqual([
      {
        connectionId: CONNECTION,
        repoFullName: "acme/core-web",
        projectId: PROJECT,
      },
    ]);
    expect(branchTrigger(id)?.textContent).toBe("kestrel/development");
  });

  it("shows the kind as text, not a control, and the jar fields", async () => {
    await render(<SettingsHarness kind="jar" />);
    await act(async () => {
      [...document.querySelectorAll("button")]
        .find((b) => b.textContent === messages.setup.advancedOptions)
        ?.click();
    });
    await settle();
    expect(document.querySelector('[role="radio"]')).toBeNull();
    expect(container.textContent).toContain(`${f.kind}${f.kindJar}`);
    expect(field("targets.0.jarName")?.value).toBe("core-web-service.jar");
    expect(field("targets.0.systemdUnit")?.value).toBe("core-web");
    expect(field("targets.0.services")).toBeNull();
    expect(field("targets.0.tagVariable")).toBeNull();
  });
});

describe("target summary", () => {
  const base = {
    id: "t1",
    componentKey: "core-web",
    sourceBranch: "main",
    serverId: SERVER,
    deployDir: "/var/www/core-web",
    services: [],
    autoDeploy: false,
    deployNextBuild: false,
    currentTag: null,
    currentStatus: null,
    previousTag: null,
    recentBuilds: [],
    recentDeployments: [],
  };
  const show = (target: Record<string, unknown>) =>
    render(
      <DeploysClient
        environment={
          {
            id: ENV,
            ownerId: null,
            services: [{ server: { id: SERVER, name: ".10.129" } }],
          } as never
        }
        targets={[{ ...base, ...target } as never]}
        settingsHref="/s"
        addTargetHref="/a"
      />
    );

  const build = {
    id: "b1",
    tag: "abc1234",
    commitSha: "abc1234def",
    commitMessage: null,
    commitAuthorEmail: null,
    receivedAt: new Date().toISOString(),
    pipelineUrl: null,
  };
  async function confirmText(target: Record<string, unknown>) {
    await show({ recentBuilds: [build], ...target });
    const deploy = [...container.querySelectorAll("button")].find((b) =>
      b.textContent?.startsWith("Deploy latest")
    );
    await act(async () => deploy?.click());
    await settle();
    return document.querySelector('[role="alertdialog"], [role="dialog"]')
      ?.textContent;
  }

  it("the deploy confirmation of a jar target names the unit it restarts", async () => {
    const text = await confirmText({
      kind: "jar",
      deployDir: "/opt/core-web",
      jarName: "core-web-service.jar",
      systemdUnit: "core-web",
    });
    expect(text).toContain(
      messages.deploys.deployConfirmDescriptionJar
        .replace("{service}", "core-web")
        .replace("{tag}", "abc1234")
        .replace("{unit}", "core-web")
    );
    expect(text).not.toContain("These services restart");
  });

  it("the deploy confirmation of a static target says nginx reloads", async () => {
    const text = await confirmText({ kind: "static" });
    expect(text).toContain(
      messages.deploys.deployConfirmDescriptionStatic
        .replace("{service}", "core-web")
        .replace("{tag}", "abc1234")
    );
    expect(text).not.toContain("These services restart");
  });

  it("the deploy confirmation of a compose target lists its services", async () => {
    const text = await confirmText({
      kind: "compose",
      deployDir: "/opt/core-web",
      services: ["backend", "frontend"],
    });
    expect(text).toContain(
      "core-web will run abc1234. These services restart: backend, frontend."
    );
  });

  it("static shows the last directory segment as the artifact", async () => {
    await show({ kind: "static" });
    const line = container.querySelector("[data-slot='card-description']");
    expect(line?.textContent).toBe("main.10.129core-web");
  });

  it("jar shows the jar name as the artifact", async () => {
    await show({
      kind: "jar",
      deployDir: "/opt/core-web",
      jarName: "core-web-service.jar",
      systemdUnit: "core-web",
    });
    const line = container.querySelector("[data-slot='card-description']");
    expect(line?.textContent).toBe("main.10.129core-web-service.jar");
  });
});

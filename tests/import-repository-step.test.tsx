// @vitest-environment happy-dom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { IntlProvider } from "use-intl";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { applyBranding } from "@/i18n/branding";
import rawMessages from "../messages/en.json";

const messages = applyBranding(rawMessages, {
  appName: "Menara",
  companyName: null,
  allowedEmailDomain: "example.com",
});

const ENV = "0197f3a0-1b2c-7def-8000-0123456789e1";
const PROJECT = "0197f3a0-1b2c-7def-8000-0123456789a1";
const SERVER = "0197f3a0-1b2c-7def-8000-0123456789c1";

const api = vi.hoisted(() => {
  class FakeApiError extends Error {
    constructor(
      readonly status: number,
      message: string,
      readonly code?: string,
      readonly params?: Record<string, string | number>
    ) {
      super(message);
    }
  }
  return {
    FakeApiError,
    createDeployTarget: vi.fn(),
    importRepository: vi.fn(),
    toast: { success: vi.fn(), error: vi.fn(), warning: vi.fn() },
    options: {
      canImport: true,
      connections: [{ id: "c1", name: "Woodpecker" }],
    } as { canImport: boolean; connections: { id: string; name: string }[] },
    repos: [] as unknown[],
    sources: [] as { componentKey: string; repoFullName: string }[],
    services: [] as { key: string; buildSpec: unknown }[],
    reposCalls: [] as (string | null)[],
  };
});
vi.mock("sonner", () => ({ toast: api.toast }));
vi.mock("@/web/api/client", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  ApiError: api.FakeApiError,
}));
vi.mock("@/web/api/deploys", () => ({
  createDeployTarget: api.createDeployTarget,
  importRepository: api.importRepository,
  getImportOptionsQuery: () => ({
    queryKey: ["import-options"],
    queryFn: async () => api.options,
  }),
}));
vi.mock("@/web/api/ci-connections", () => ({
  // The branch pickers list nothing here; no test opens one.
  repoBranchesQuery: () => ({
    queryKey: ["branches"],
    queryFn: async () => ({ branches: [] }),
    enabled: false,
  }),
  registrableReposQuery: (id: string | null) => ({
    queryKey: ["repos", id],
    queryFn: async () => {
      api.reposCalls.push(id);
      return api.repos;
    },
    enabled: id !== null,
  }),
}));
vi.mock("@/web/api/service-catalog", () => ({
  listServicesQuery: () => ({
    queryKey: ["service-catalog"],
    queryFn: async () => api.services,
  }),
}));
vi.mock("@/web/api/project-sources", () => ({
  listProjectSourcesQuery: () => ({
    queryKey: ["project-sources"],
    queryFn: async () => api.sources,
  }),
}));

import { TargetFormDialog } from "../web/routes/$locale/_app/-components/env/deploys/target-form-dialog";

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;

async function settle() {
  for (let i = 0; i < 5; i++) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }
}

async function render(targetedKeys: string[] = []) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  await act(async () => {
    root.render(
      <QueryClientProvider client={queryClient}>
        <IntlProvider locale="en" messages={messages} timeZone="UTC">
          <TargetFormDialog
            open
            onOpenChange={() => {}}
            environment={{ id: ENV, projectId: PROJECT }}
            servers={[{ id: SERVER, name: ".10.129" }]}
            targetedKeys={targetedKeys}
          />
        </IntlProvider>
      </QueryClientProvider>
    );
  });
  await settle();
}

const i = messages.deploys.import;
const f = messages.deploys.form;
const q = (selector: string) => document.querySelector<HTMLElement>(selector);
const button = (text: string | RegExp) =>
  [...document.querySelectorAll<HTMLElement>("button")].find((b) =>
    typeof text === "string"
      ? b.textContent?.trim() === text
      : text.test(b.textContent ?? "")
  );
async function click(el: HTMLElement | undefined) {
  if (!el) throw new Error("nothing to click");
  await act(async () => el.click());
  await settle();
}
async function type(el: HTMLInputElement | null, value: string) {
  if (!el) throw new Error("no input");
  await act(async () => {
    Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      "value"
    )?.set?.call(el, value);
    el.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await settle();
}
const field = (name: string) =>
  document.querySelector<HTMLInputElement>(`input[name="${name}"]`);
const checkedKind = () =>
  document
    .querySelector('[role="radio"][aria-checked="true"]')
    ?.closest("label")
    ?.textContent?.trim();

const REPOS = [
  {
    ciRepoId: "1",
    fullName: "acme/billing-api",
    forgeRemoteId: "r1",
    active: true,
    defaultBranch: "develop",
    linkedComponentKey: null,
  },
  {
    ciRepoId: "2",
    fullName: "acme/portal-web",
    forgeRemoteId: "r2",
    active: true,
    defaultBranch: "main",
    linkedComponentKey: "portal-web",
  },
];

beforeEach(() => {
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  api.options = {
    canImport: true,
    connections: [{ id: "c1", name: "Woodpecker" }],
  };
  api.repos = REPOS;
  api.sources = [];
  api.services = [];
  api.reposCalls = [];
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  document.body.innerHTML = "";
  vi.clearAllMocks();
});

const openImport = async () => {
  await render();
  await click(button(i.sourceImport));
};

// The source branch is a picker: its trigger shows the value as text.
const sourceBranchControl = () =>
  document.getElementById("target-source-branch");

describe("import repository step", () => {
  it("is hidden without canImport", async () => {
    api.options = { canImport: false, connections: [] };
    await render();
    expect(button(i.sourceImport)).toBeUndefined();
  });

  it("uses the only connection without a picker and lists repositories", async () => {
    await openImport();
    expect(q("#import-connection")).toBeNull();
    expect(api.reposCalls).toContain("c1");
    expect(document.body.textContent).toContain("acme/billing-api");
    expect(document.body.textContent).toContain("develop");
  });

  it("asks for a connection when there are several", async () => {
    api.options = {
      canImport: true,
      connections: [
        { id: "c1", name: "Woodpecker" },
        { id: "c2", name: "Other" },
      ],
    };
    await openImport();
    expect(q("#import-connection")).not.toBeNull();
    expect(api.reposCalls.filter((id) => id !== null)).toEqual([]);
  });

  it("filters by the search text", async () => {
    await openImport();
    await type(q("#import-search") as HTMLInputElement, "portal");
    expect(document.body.textContent).not.toContain("acme/billing-api");
    expect(document.body.textContent).toContain("acme/portal-web");
  });

  it("registers a repository and pre-fills the target form", async () => {
    // The refetch after the import returns the new source.
    const refetched = async () => {
      api.sources = [
        { componentKey: "billing-api", repoFullName: "acme/billing-api" },
      ];
      api.services = [
        {
          key: "billing-api",
          buildSpec: { artifact: { kind: "jar", path: "x" } },
        },
      ];
    };
    api.importRepository.mockImplementationOnce(async () => {
      await refetched();
      return {
        componentKey: "billing-api",
        buildSpec: { artifact: { kind: "jar", path: "x" } },
        defaultBranch: "develop",
        kindHint: "jar",
        registered: true,
        pipelineFileFailures: [
          {
            componentKey: "billing-api",
            branch: "develop",
            code: null,
            error: "x",
          },
        ],
      };
    });
    await openImport();
    await click(button(/acme\/billing-api/));
    expect(api.importRepository).toHaveBeenCalledWith({
      environmentId: ENV,
      ciConnectionId: "c1",
      forgeRemoteId: "r1",
    });
    expect(api.toast.success).toHaveBeenCalledWith(
      "Registered billing-api from acme/billing-api"
    );
    expect(api.toast.warning).toHaveBeenCalled();
    expect(sourceBranchControl()?.textContent).toBe("develop");
    expect(checkedKind()).toBe(f.kindJar);
    expect(document.body.textContent).toContain("billing-api");
  });

  it("renders the translated message of a refusal", async () => {
    api.importRepository.mockRejectedValue(
      new api.FakeApiError(409, "x", "pipelineFileExists")
    );
    await openImport();
    await click(button(/acme\/billing-api/));
    expect(q('[role="alert"]')?.textContent).toBe(i.errors.pipelineFileExists);
    expect(i.errors.pipelineFileExists).toContain("Admin");
  });

  it("asks which service of a multi-component repository", async () => {
    api.importRepository
      .mockRejectedValueOnce(
        new api.FakeApiError(400, "x", "componentChoiceRequired", {
          componentKeys: "portal-web,portal-api",
        })
      )
      .mockResolvedValueOnce({
        componentKey: "portal-api",
        buildSpec: null,
        defaultBranch: "main",
        kindHint: "compose",
        registered: false,
        pipelineFileFailures: [],
      });
    await openImport();
    await click(button(/acme\/portal-web/));
    expect(button("portal-web")).toBeDefined();
    await click(button("portal-api"));
    expect(api.importRepository).toHaveBeenLastCalledWith({
      environmentId: ENV,
      ciConnectionId: "c1",
      forgeRemoteId: "r2",
      componentKey: "portal-api",
    });
    expect(api.toast.success).not.toHaveBeenCalled();
  });

  it("hides Import and says why when no connection can import", async () => {
    api.options = { canImport: true, connections: [] };
    await render();
    expect(button(i.sourceImport)).toBeUndefined();
    expect(document.body.textContent).toContain(i.noConnections);
  });

  it("keeps the import step outside the target form", async () => {
    // Enter in the search box would otherwise submit the hidden target form.
    await openImport();
    expect(q("#import-search")).not.toBeNull();
    expect(q("#import-search")?.closest("form")).toBeNull();
  });

  it("marks a repository already deployed here and does not import it", async () => {
    await render(["portal-web"]);
    await click(button(i.sourceImport));
    const row = button(/acme\/portal-web/);
    expect(row?.textContent).toContain(i.alreadyDeployed);
    expect(row?.hasAttribute("disabled")).toBe(true);
    await click(row);
    expect(api.importRepository).not.toHaveBeenCalled();
    expect(button(/acme\/billing-api/)?.hasAttribute("disabled")).toBe(false);
  });

  it("disables an already deployed service in the choice and refuses it", async () => {
    api.importRepository.mockRejectedValueOnce(
      new api.FakeApiError(400, "x", "componentChoiceRequired", {
        componentKeys: "billing-api,billing-worker",
      })
    );
    await render(["billing-worker"]);
    await click(button(i.sourceImport));
    await click(button(/acme\/billing-api/));
    expect(button("billing-worker")?.hasAttribute("disabled")).toBe(true);
    expect(button("billing-api")?.hasAttribute("disabled")).toBe(false);
  });

  it("refuses an import that resolves to a service already deployed here", async () => {
    api.importRepository.mockResolvedValueOnce({
      componentKey: "billing-api",
      buildSpec: null,
      defaultBranch: "develop",
      kindHint: "compose",
      registered: false,
      pipelineFileFailures: [],
    });
    await render(["billing-api"]);
    await click(button(i.sourceImport));
    await click(button(/acme\/billing-api/));
    expect(q('[role="alert"]')?.textContent).toBe(i.alreadyDeployed);
    expect(
      sourceBranchControl()?.closest("form")?.classList.contains("hidden")
    ).toBe(true);
  });

  it("does not print undefined when a refusal carries no params", async () => {
    api.importRepository.mockRejectedValue(
      new api.FakeApiError(500, "x", "importSourceFailed")
    );
    await openImport();
    await click(button(/acme\/billing-api/));
    expect(q('[role="alert"]')?.textContent).not.toContain("undefined");
  });

  it.each(["repoUnreadable", "ciUnavailable"] as const)(
    "renders the translated message of %s",
    async (code) => {
      api.importRepository.mockRejectedValue(
        new api.FakeApiError(409, "x", code)
      );
      await openImport();
      await click(button(/acme\/billing-api/));
      expect(q('[role="alert"]')?.textContent).toBe(i.errors[code]);
      expect(i.errors[code]).not.toBe(i.errors.generic);
    }
  );
});

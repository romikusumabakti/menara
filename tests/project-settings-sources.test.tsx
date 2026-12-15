// @vitest-environment happy-dom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { IntlProvider } from "use-intl";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import messages from "../messages/en.json";

const PROJECT = "0197f3a0-1b2c-7def-8000-0123456789f1";

// One service per card (Stage 8): the project's services, not apps.
function sourceFixture(inUse = true) {
  return {
    componentKey: "acme-membership-backend",
    ciConnectionId: "0197f3a0-1b2c-7def-8000-0123456789c2",
    repoFullName: "acme/acme-membership",
    defaultBranch: "kestrel/development",
    fallbackBranch: "main",
    inUse,
    environments: inUse
      ? [
          {
            id: "e1",
            name: "Dev 1",
            slug: "dev-1",
            sourceBranch: "kestrel/development",
          },
          {
            id: "e2",
            name: "Demo",
            slug: "demo",
            sourceBranch: "kestrel/demo",
          },
        ]
      : [],
  };
}

const state = vi.hoisted(() => ({
  branches: [] as string[] | Error,
  sources: [] as unknown[],
  confirm: vi.fn(async () => true),
}));

const api = vi.hoisted(() => ({
  addProjectSource: vi.fn(async () => ({ success: true, message: "added" })),
  removeProjectSource: vi.fn(async () => ({
    success: true,
    message: "removed",
  })),
  setComponentBranch: vi.fn(async () => ({ success: true, message: "saved" })),
}));

vi.mock("@/web/api/project-sources", () => ({
  ...api,
  listProjectSourcesQuery: () => ({
    queryKey: ["sources"],
    queryFn: async () => state.sources,
  }),
}));
vi.mock("@/web/api/ci-connections", () => ({
  repoBranchesQuery: (
    ref: { connectionId: string; repoFullName: string } | null,
    enabled: boolean
  ) => ({
    queryKey: ["branches", ref?.connectionId, ref?.repoFullName],
    queryFn: async () => {
      if (state.branches instanceof Error) throw state.branches;
      return { branches: state.branches };
    },
    enabled: enabled && ref !== null,
    retry: false,
  }),
}));
vi.mock("@/web/api/service-catalog", () => ({
  listServicesQuery: () => ({
    queryKey: ["services"],
    queryFn: async () => [
      { key: "acme-membership-backend", repoFullName: "acme/acme-membership" },
      { key: "hris-backend", repoFullName: "acme/hris" },
    ],
  }),
}));
vi.mock("@/components/dialog-provider", () => ({
  useDialog: () => ({ confirm: state.confirm }),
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

import { ProjectSourcesTab } from "../web/routes/$locale/_app/-components/project/project-sources-tab";

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const t = messages.projectSources;
let container: HTMLDivElement | undefined;
let root: ReturnType<typeof createRoot> | undefined;

async function render(canManageServices = true) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  container = document.createElement("div");
  document.body.append(container);
  const mounted = createRoot(container);
  root = mounted;
  await act(async () => {
    mounted.render(
      <QueryClientProvider client={queryClient}>
        <IntlProvider locale="en" messages={messages} timeZone="UTC">
          <ProjectSourcesTab
            project={{ id: PROJECT, key: "KMEM" }}
            canManageServices={canManageServices}
          />
        </IntlProvider>
      </QueryClientProvider>
    );
  });
  await act(async () => {
    await new Promise((r) => setTimeout(r, 0));
  });
}

const body = () => document.body.textContent ?? "";
const buttons = () => [...document.querySelectorAll("button")];
const button = (text: string) =>
  buttons().find((b) => b.textContent?.trim() === text);
const link = (text: string) =>
  [...document.querySelectorAll("a")].find((a) =>
    a.textContent?.includes(text)
  );
const input = () =>
  document.querySelector<HTMLInputElement>(
    `input[aria-label="${t.defaultBranch}"]`
  );
const trigger = () =>
  document.querySelector<HTMLElement>(
    `[data-slot="combobox-trigger"][aria-label="${t.defaultBranch}"]`
  );
const settle = () =>
  act(async () => {
    await new Promise((r) => setTimeout(r, 20));
  });

async function type(el: HTMLInputElement, value: string) {
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      "value"
    )?.set;
    setter?.call(el, value);
    el.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

async function click(el: Element | undefined) {
  await act(async () => {
    el?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
  });
}

beforeEach(() => {
  state.sources = [sourceFixture()];
  state.branches = ["kestrel/development", "kestrel/release", "main"];
});

afterEach(() => {
  const mounted = root;
  if (mounted) act(() => mounted.unmount());
  container?.remove();
  document.body.innerHTML = "";
  root = undefined;
  container = undefined;
  vi.clearAllMocks();
});

describe("Project settings Sources tab", () => {
  it("renders one card per service with its key, repo and environment chips", async () => {
    await render();
    expect(body()).toContain("acme-membership-backend");
    expect(body()).toContain("acme/acme-membership");
    expect(body()).toContain("Dev 1 · kestrel/development");
    expect(link("Dev 1")?.getAttribute("href")).toMatch(
      /\/KMEM\/dev-1\/settings\?tab=source$/
    );
  });

  it("marks a chip whose branch differs from the default", async () => {
    await render();
    const marked = [...document.querySelectorAll("a")].filter((a) =>
      a.textContent?.includes(t.differs)
    );
    expect(marked).toHaveLength(1);
    expect(marked[0]?.textContent).toContain("Demo");
    expect(body().split(t.differs)).toHaveLength(2);
  });

  it("compares with the fallback branch when no default is set", async () => {
    const source = sourceFixture();
    state.sources = [{ ...source, defaultBranch: null }];
    await render();
    // The fallback is "main": both environments with a target differ from it.
    expect(body().split(t.differs)).toHaveLength(3);
  });

  it("Remove is disabled while a deploy target uses the service", async () => {
    await render();
    expect(button(t.remove)?.disabled).toBe(true);
    await act(async () => root?.unmount());
    container?.remove();
    state.sources = [sourceFixture(false)];
    await render();
    expect(button(t.remove)?.disabled).toBe(false);
    await click(button(t.remove));
    expect(state.confirm).toHaveBeenCalled();
    expect(api.removeProjectSource).toHaveBeenCalledWith({
      projectId: PROJECT,
      componentKey: "acme-membership-backend",
    });
  });

  it("renders the default branch as a branch picker", async () => {
    state.sources = [{ ...sourceFixture(), defaultBranch: null }];
    await render();
    expect(trigger()?.textContent).toBe("main");
    expect(input()).toBeNull();
  });

  it("saves a branch picked from the repository", async () => {
    await render();
    expect(button(t.save)?.disabled).toBe(true);
    await click(trigger() ?? undefined);
    await settle();
    const item = [
      ...document.querySelectorAll<HTMLElement>('[data-slot="combobox-item"]'),
    ].find((el) => el.textContent === "kestrel/release");
    await click(item);
    expect(button(t.save)?.disabled).toBe(false);
    await click(button(t.save));
    expect(api.setComponentBranch).toHaveBeenCalledWith({
      projectId: PROJECT,
      componentKey: "acme-membership-backend",
      branch: "kestrel/release",
    });
  });

  it("Save stays disabled for an invalid branch typed while the list is unavailable", async () => {
    state.branches = new Error("unavailable");
    await render();
    await click(trigger() ?? undefined);
    await settle();
    const field = input();
    expect(field).toBeTruthy();
    expect(button(t.save)?.disabled).toBe(true);
    await type(field as HTMLInputElement, "feature..x");
    expect(button(t.save)?.disabled).toBe(true);
    expect(body()).toContain(t.invalidBranch);
    await type(field as HTMLInputElement, "kestrel/release");
    expect(button(t.save)?.disabled).toBe(false);
    await click(button(t.save));
    expect(api.setComponentBranch).toHaveBeenCalledWith({
      projectId: PROJECT,
      componentKey: "acme-membership-backend",
      branch: "kestrel/release",
    });
  });

  it("Add offers only registered services that are not sources yet", async () => {
    await render();
    await click(button(t.addService));
    await click(
      document.querySelector(
        `[data-slot="combobox-trigger"]:not([aria-label="${t.defaultBranch}"])`
      ) ?? undefined
    );
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
    const options = [...document.querySelectorAll('[role="option"]')].map(
      (el) => el.textContent
    );
    expect(options.join(" ")).toContain("hris-backend");
    expect(options.join(" ")).not.toContain("acme-membership");
    expect(body()).toContain(t.registerHint);
    expect(link(t.openNewEnvironment)?.getAttribute("href")).toMatch(
      /\/KMEM\/environments\/new$/
    );
  });

  it("the empty state explains auto-add and links to New environment", async () => {
    state.sources = [];
    await render();
    expect(body()).toContain(t.emptyTitle);
    expect(body()).toContain(t.emptyDescription);
    expect(link(t.openNewEnvironment)?.getAttribute("href")).toMatch(
      /\/KMEM\/environments\/new$/
    );
  });

  it("without environment:create, Add app and Remove are hidden", async () => {
    await render(false);
    expect(button(t.addService)).toBeUndefined();
    expect(button(t.remove)).toBeUndefined();
    await click(trigger() ?? undefined);
    await settle();
    await click(
      [
        ...document.querySelectorAll<HTMLElement>(
          '[data-slot="combobox-item"]'
        ),
      ].find((el) => el.textContent === "kestrel/release")
    );
    await click(button(t.save));
    expect(api.setComponentBranch).toHaveBeenCalled();
  });
});

// @vitest-environment happy-dom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { IntlProvider } from "use-intl";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DialogProvider } from "@/components/dialog-provider";
import { ProjectRoleProvider } from "@/components/project-role";
import messages from "../messages/en.json";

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
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock("@/i18n/navigation", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  useRouter: () => runToasts.router,
  Link: ({ href, children }: { href: string; children?: React.ReactNode }) => (
    <a href={href}>{children}</a>
  ),
}));
vi.mock(
  "../web/routes/$locale/_app/-components/env/deploys/deploy-lock",
  () => ({
    DeployLockControl: () => null,
    useDeployLock: () => ({ data: { lock: null } }),
  })
);
vi.mock(
  "../web/routes/$locale/_app/-components/env/provisioning-panel",
  () => ({ ProvisioningPanel: () => null })
);

import { DeploysClient } from "../web/routes/$locale/_app/-components/env/deploys/deploys-client";
import {
  ciSearchValue,
  deploysSearch,
  parseCiSearch,
} from "../web/routes/$locale/_app/-components/env/deploys/deploys-search";

const d = messages.deploys;
const environment = { id: "e1", ownerId: null, services: [] } as never;
// Timestamps cross the wire as ISO strings.
const at = (time: string) => `2026-11-12T${time}.000Z`;

function deployment(tag: string, status: string, time: string) {
  return {
    id: `d-${tag}-${status}`,
    tag,
    status,
    trigger: "manual",
    runId: `run-${tag}`,
    userName: "Ada Example",
    triggeredBy: null,
    autoUser: null,
    build: null,
    createdAt: at(time),
    startedAt: at(time),
    finishedAt: at(time),
  };
}

function target(componentKey: string, extra: Record<string, unknown> = {}) {
  return {
    id: componentKey,
    componentKey,
    repoFullName: `acme/${componentKey}-repo`,
    sourceBranch: "main",
    serverId: "s1",
    deployDir: `/srv/${componentKey}`,
    services: ["web"],
    kind: "compose",
    autoDeploy: false,
    deployNextBuild: false,
    currentTag: null,
    currentStatus: null,
    previousTag: null,
    recentBuilds: [],
    recentDeployments: [],
    ...extra,
  };
}

const live = (key: string) =>
  target(key, {
    currentTag: "v1",
    currentStatus: "success",
    recentDeployments: [deployment("v1", "success", "09:00:00")],
  });
const failed = (key: string) =>
  target(key, {
    currentTag: "v1",
    currentStatus: "failed",
    recentDeployments: [deployment("v1", "failed", "09:00:00")],
  });
const deploying = (key: string) =>
  target(key, {
    recentDeployments: [deployment("v1", "running", "09:00:00")],
  });

let root: Root;
let container: HTMLDivElement;

async function mount(
  targets: Record<string, unknown>[],
  props: { service?: string; onServiceChange?: (s: string) => void } = {}
) {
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
            {/* biome-ignore lint/a11y/useValidAriaRole: project role, not an ARIA role */}
            <ProjectRoleProvider role="engineer">
              <DeploysClient
                environment={environment}
                targets={targets as never}
                settingsHref="/s"
                addTargetHref="/a"
                {...props}
              />
            </ProjectRoleProvider>
          </DialogProvider>
        </IntlProvider>
      </QueryClientProvider>
    )
  );
}

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
});

const tabs = () => [...container.querySelectorAll('[role="tab"]')];
const selected = () =>
  tabs().find((t) => t.getAttribute("aria-selected") === "true");
const cards = () => container.querySelectorAll('[data-slot="card"]');

describe("deploys tabs", () => {
  it("renders one tab per target, ordered by component key, with its status", async () => {
    await mount([live("web"), failed("api"), deploying("worker")]);
    expect(tabs().map((t) => t.textContent)).toEqual([
      `api${d.row.failed}`,
      `web${d.row.live}`,
      `worker${d.row.deployingNoTime}`,
    ]);
  });

  it("shows a Not deployed badge for a never-deployed target", async () => {
    await mount([target("web"), live("api")]);
    expect(tabs()[1]?.textContent).toBe(`web${d.row.never}`);
  });

  it("selects the tab named by the service", async () => {
    await mount([live("api"), live("web")], { service: "web" });
    expect(selected()?.textContent).toContain("web");
    expect(container.textContent).toContain("acme/web-repo");
    expect(container.textContent).not.toContain("acme/api-repo");
  });

  it("falls back to the first tab for an unknown or missing service", async () => {
    await mount([live("web"), live("api")], { service: "nope" });
    expect(selected()?.textContent).toContain("api");
    await act(async () => root.unmount());
    container.remove();
    await mount([live("web"), live("api")]);
    expect(selected()?.textContent).toContain("api");
  });

  it("renders no tab list for a single target", async () => {
    await mount([live("web")]);
    expect(container.querySelector('[role="tablist"]')).toBeNull();
    expect(container.textContent).toContain("acme/web-repo");
  });

  it("reports the clicked service", async () => {
    const onServiceChange = vi.fn();
    await mount([live("api"), live("web")], { onServiceChange });
    await act(async () => {
      (tabs()[1] as HTMLElement).click();
    });
    expect(onServiceChange).toHaveBeenCalledWith("web");
    expect(cards().length).toBeGreaterThan(0);
  });

  it("switches tabs on its own without a handler", async () => {
    await mount([live("api"), live("web")]);
    await act(async () => {
      (tabs()[1] as HTMLElement).click();
    });
    expect(selected()?.textContent).toContain("web");
  });
});

describe("deploysSearch", () => {
  it("keeps a string service and drops anything else", () => {
    expect(deploysSearch({ service: "web" })).toEqual({ service: "web" });
    expect(deploysSearch({ service: 3 })).toEqual({});
    expect(deploysSearch({ service: "" })).toEqual({});
    expect(deploysSearch({})).toEqual({});
  });

  it("keeps a ci value of a target id and a pipeline number", () => {
    const ci = "0197f3a0-1b2c-7def-8000-0000000000ff:12";
    expect(deploysSearch({ service: "web", ci })).toEqual({
      service: "web",
      ci,
    });
    for (const bad of [
      "0197f3a0-1b2c-7def-8000-0000000000ff:0",
      "0197f3a0-1b2c-7def-8000-0000000000ff:x",
      "not-a-target:12",
      "0197f3a0-1b2c-7def-8000-0000000000ff",
      // Beyond Number.MAX_SAFE_INTEGER.
      "0197f3a0-1b2c-7def-8000-0000000000ff:9999999999999999",
      12,
    ]) {
      expect(deploysSearch({ ci: bad })).toEqual({});
    }
  });
});

describe("parseCiSearch", () => {
  it("names the target and the pipeline number", () => {
    expect(parseCiSearch("0197f3a0-1b2c-7def-8000-0000000000ff:12")).toEqual({
      targetId: "0197f3a0-1b2c-7def-8000-0000000000ff",
      number: 12,
    });
    expect(
      parseCiSearch(ciSearchValue("0197f3a0-1b2c-7def-8000-0000000000ff", 7))
    ).toEqual({ targetId: "0197f3a0-1b2c-7def-8000-0000000000ff", number: 7 });
  });

  it("is null for anything that names no pipeline", () => {
    for (const bad of [
      undefined,
      "",
      "0197f3a0-1b2c-7def-8000-0000000000ff",
      "0197f3a0-1b2c-7def-8000-0000000000ff:",
      "0197f3a0-1b2c-7def-8000-0000000000ff:0",
      "0197f3a0-1b2c-7def-8000-0000000000ff:9999999999999999",
      ":12",
      "not-a-target:12",
    ]) {
      expect(parseCiSearch(bad)).toBeNull();
    }
  });
});

// @vitest-environment happy-dom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { IntlProvider } from "use-intl";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DialogProvider } from "@/components/dialog-provider";
import { ProjectRoleProvider } from "@/components/project-role";
import messages from "../messages/en.json";

const api = vi.hoisted(() => ({
  startComponentBuild: vi.fn(),
  listComponentPipelines: vi.fn(),
  toast: { success: vi.fn(), error: vi.fn(), warning: vi.fn() },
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
vi.mock("@/web/api/service-catalog", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  startComponentBuild: api.startComponentBuild,
  componentPipelinesQuery: (componentKey: string, branch: string) => ({
    queryKey: ["service-catalog", "pipelines", componentKey, branch],
    queryFn: () => api.listComponentPipelines(componentKey, branch),
  }),
}));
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

const environment = { id: "e1", ownerId: null, services: [] } as never;
const PIPELINE = "https://ci.example.test/repos/1/pipeline/14";

/** The "In CI" list with one running pipeline, or none. */
function inCi(running: { number: number; url: string | null } | null) {
  return {
    ciUnavailable: false,
    pipelines: running
      ? [
          {
            number: running.number,
            state: "building",
            status: "running",
            commitSha: "0123456789abcdef0123456789abcdef01234567",
            message: "Add the export",
            author: "builder",
            createdAt: new Date().toISOString(),
            startedAt: new Date().toISOString(),
            finishedAt: null,
            stalled: false,
            currentStep: "compile",
            failedStep: null,
            errorMessage: null,
            url: running.url,
          },
        ]
      : [],
  };
}

function target(extra: Record<string, unknown> = {}) {
  return {
    id: "t1",
    componentKey: "hris-be",
    // A service registered without an app still offers its first build.
    repoFullName: "acme/hris",
    sourceBranch: "feature-x",
    serverId: "s1",
    deployDir: "/srv/hris",
    services: ["backend"],
    autoDeploy: true,
    deployNextBuild: false,
    currentTag: null,
    currentStatus: null,
    previousTag: null,
    recentBuilds: [],
    recentDeployments: [],
    ...extra,
  };
}

let root: Root;
let container: HTMLDivElement;

async function mount(
  t: Record<string, unknown>,
  role: "viewer" | "engineer" = "engineer"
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
            <ProjectRoleProvider role={role}>
              <DeploysClient
                environment={environment}
                targets={[t as never]}
                settingsHref="/s"
                addTargetHref="/a"
              />
            </ProjectRoleProvider>
          </DialogProvider>
        </IntlProvider>
      </QueryClientProvider>
    )
  );
  // Let the pipelines query resolve and render.
  await act(async () => {
    await new Promise((r) => setTimeout(r, 0));
  });
}

function startButton(): HTMLButtonElement | undefined {
  return [...container.querySelectorAll("button")].find(
    (b) => b.textContent === messages.deploys.startBuild
  );
}

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  document.body.innerHTML = "";
  vi.clearAllMocks();
});

describe("Deploys page build status for a branch with no builds", () => {
  it("shows the running pipeline with its link instead of Start build", async () => {
    api.listComponentPipelines.mockResolvedValue(
      inCi({ number: 14, url: PIPELINE })
    );
    await mount(target());
    expect(api.listComponentPipelines).toHaveBeenCalledWith(
      "hris-be",
      "feature-x"
    );
    expect(startButton()).toBeUndefined();
    const link = container.querySelector(`a[href="${PIPELINE}"]`);
    expect(link?.textContent).toContain("Build #14 running…");
  });

  it("shows the running pipeline without a link when its URL is unknown", async () => {
    api.listComponentPipelines.mockResolvedValue(
      inCi({ number: 14, url: null })
    );
    await mount(target());
    expect(startButton()).toBeUndefined();
    expect(container.textContent).toContain("Build #14 running…");
    expect(container.querySelector(`a[href="${PIPELINE}"]`)).toBeNull();
  });

  it("shows a viewer the running pipeline too", async () => {
    api.listComponentPipelines.mockResolvedValue(
      inCi({ number: 14, url: PIPELINE })
    );
    await mount(target(), "viewer");
    expect(container.textContent).toContain("Build #14 running…");
  });

  it("offers Start build when nothing is running", async () => {
    api.listComponentPipelines.mockResolvedValue(inCi(null));
    await mount(target());
    expect(startButton()).toBeDefined();
  });

  it("starts a build and re-reads the running pipeline", async () => {
    api.listComponentPipelines.mockResolvedValue(inCi(null));
    api.startComponentBuild.mockResolvedValue({ number: 15 });
    await mount(target());
    api.listComponentPipelines.mockResolvedValue(
      inCi({ number: 15, url: null })
    );
    await act(async () => startButton()?.click());
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(api.startComponentBuild).toHaveBeenCalledWith(
      "hris-be",
      "feature-x"
    );
    expect(api.toast.success).toHaveBeenCalledWith("Build 15 started");
    expect(container.textContent).toContain("Build #15 running…");
    expect(startButton()).toBeUndefined();
  });

  it("shows the refusal and keeps the button", async () => {
    api.listComponentPipelines.mockResolvedValue(inCi(null));
    api.startComponentBuild.mockRejectedValue(new Error("Forbidden"));
    await mount(target());
    await act(async () => startButton()?.click());
    expect(api.toast.error).toHaveBeenCalledWith("Forbidden");
    expect(startButton()?.disabled).toBe(false);
  });

  it("says the build deploys when it lands when auto-deploy is on", async () => {
    api.listComponentPipelines.mockResolvedValue(inCi(null));
    await mount(target({ autoDeploy: true }));
    expect(startButton()?.title).toBe(
      "Build feature-x now; it deploys when it lands."
    );
  });

  it("says the build deploys when it lands when the next build is flagged", async () => {
    api.listComponentPipelines.mockResolvedValue(inCi(null));
    await mount(target({ autoDeploy: false, deployNextBuild: true }));
    expect(startButton()?.title).toBe(
      "Build feature-x now; it deploys when it lands."
    );
  });

  it("says to deploy the build by hand when auto-deploy is off", async () => {
    api.listComponentPipelines.mockResolvedValue(inCi(null));
    await mount(target({ autoDeploy: false }));
    expect(startButton()?.title).toBe(
      "Build feature-x now; it shows here when done, then deploy it."
    );
  });

  it("shows nothing and keeps Start build when the status cannot be read", async () => {
    api.listComponentPipelines.mockRejectedValue(new Error("boom"));
    await mount(target());
    expect(startButton()).toBeDefined();
  });
});

describe("Deploy button of the deployed build", () => {
  const d = messages.deploys;
  const build = {
    id: "b1",
    tag: "abc1234",
    commitSha: "abc1234def",
    commitMessage: null,
    commitAuthorEmail: null,
    receivedAt: new Date().toISOString(),
    pipelineUrl: null,
  };

  // The items of the open ⋯ menu of the row of `tag`.
  async function openRowMenu(tag: string): Promise<HTMLElement[]> {
    const trigger = container.querySelector<HTMLButtonElement>(
      `button[aria-label="${d.rowActionsLabel.replace("{tag}", tag)}"]`
    );
    await act(async () => trigger?.click());
    await act(async () => {
      await Promise.resolve();
    });
    return [
      ...document.body.querySelectorAll<HTMLElement>('[role="menuitem"]'),
    ];
  }
  const item = (items: HTMLElement[], label: string) =>
    items.find((el) => el.textContent === label);

  it("offers Redeploy in the menu of the tag running cleanly", async () => {
    api.listComponentPipelines.mockResolvedValue(inCi(null));
    await mount(
      target({
        currentTag: "abc1234",
        currentStatus: "success",
        recentBuilds: [build],
      })
    );
    const redeploy = item(await openRowMenu("abc1234"), d.redeploy);
    expect(redeploy).toBeDefined();
    expect(redeploy?.getAttribute("aria-disabled")).not.toBe("true");
  });

  it("offers Redeploy on a failed current tag to retry it", async () => {
    api.listComponentPipelines.mockResolvedValue(inCi(null));
    await mount(
      target({
        currentTag: "abc1234",
        currentStatus: "failed",
        recentBuilds: [build],
      })
    );
    const redeploy = item(await openRowMenu("abc1234"), d.redeploy);
    expect(redeploy).toBeDefined();
    expect(redeploy?.getAttribute("aria-disabled")).not.toBe("true");
  });

  it("offers Deploy this version, enabled, for another build", async () => {
    api.listComponentPipelines.mockResolvedValue(inCi(null));
    await mount(
      target({
        currentTag: "zzz9999",
        currentStatus: "success",
        recentBuilds: [build],
      })
    );
    const deploy = item(await openRowMenu("abc1234"), d.deployThis);
    expect(deploy).toBeDefined();
    expect(deploy?.getAttribute("aria-disabled")).not.toBe("true");
  });
});

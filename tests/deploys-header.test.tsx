// @vitest-environment happy-dom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { IntlProvider } from "use-intl";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DialogProvider } from "@/components/dialog-provider";
import { ProjectRoleProvider } from "@/components/project-role";
import messages from "../messages/en.json";

type Lock = {
  lockedBy: { name: string } | null;
  reason: string | null;
  expiresAt: string;
};

const state = vi.hoisted(() => ({
  lock: null as Lock | null,
  rollbackTarget: vi.fn(),
  deployTag: vi.fn(),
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
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock("@/i18n/navigation", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  useRouter: () => runToasts.router,
  Link: ({ href, children }: { href: string; children?: React.ReactNode }) => (
    <a href={href}>{children}</a>
  ),
}));
vi.mock("@/web/api/deploys", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  rollbackTarget: state.rollbackTarget,
  deployTag: state.deployTag,
}));
vi.mock(
  "../web/routes/$locale/_app/-components/env/deploys/deploy-lock",
  () => ({
    DeployLockControl: () => <span data-testid="lock-control">lock</span>,
    useDeployLock: () => ({ data: { lock: state.lock } }),
  })
);
vi.mock(
  "../web/routes/$locale/_app/-components/env/provisioning-panel",
  () => ({ ProvisioningPanel: () => null })
);

import { DeploysClient } from "../web/routes/$locale/_app/-components/env/deploys/deploys-client";

const d = messages.deploys;
const environment = { id: "e1", ownerId: null, services: [] } as never;
const at = (time: string) => new Date(`2026-11-12T${time}Z`);

function build(tag: string, receivedAt: Date, extra = {}) {
  return {
    id: `b-${tag}`,
    tag,
    commitSha: `${tag}abcdef0123`,
    commitMessage: null,
    commitAuthorEmail: null,
    pipelineUrl: `https://ci.example.com/${tag}`,
    receivedAt,
    ...extra,
  };
}

function deployment(
  tag: string,
  status: string,
  o: { createdAt?: Date; finishedAt?: Date | null; runId?: string | null } = {}
) {
  const createdAt = o.createdAt ?? at("09:00:00");
  return {
    id: `d-${tag}-${status}`,
    tag,
    status,
    trigger: "manual",
    runId: o.runId === undefined ? `run-${tag}` : o.runId,
    userName: "Ada Example",
    triggeredBy: null,
    autoUser: null,
    build: null,
    createdAt,
    startedAt: createdAt,
    finishedAt: o.finishedAt === undefined ? createdAt : o.finishedAt,
  };
}

function target(extra: Record<string, unknown> = {}) {
  return {
    id: "a",
    componentKey: "app-a",
    repoFullName: "acme/app",
    sourceBranch: "main",
    serverId: "s1",
    deployDir: "/srv/a",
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

const liveTarget = (extra: Record<string, unknown> = {}) =>
  target({
    currentTag: "v2",
    currentStatus: "success",
    previousTag: "v1",
    recentBuilds: [build("v2", at("09:50:00")), build("v1", at("09:00:00"))],
    recentDeployments: [
      deployment("v2", "success", {
        createdAt: at("10:00:00"),
        finishedAt: at("10:01:30"),
      }),
      deployment("v1", "success", { createdAt: at("09:10:00") }),
    ],
    ...extra,
  });

const failedTarget = () =>
  target({
    currentTag: "v2",
    currentStatus: "failed",
    previousTag: "v1",
    recentBuilds: [
      build("v3", at("10:30:00")),
      build("v2", at("09:50:00")),
      build("v1", at("09:00:00")),
    ],
    recentDeployments: [
      deployment("v2", "failed", { createdAt: at("10:00:00") }),
      deployment("v1", "success", { createdAt: at("09:10:00") }),
    ],
  });

let root: Root;
let container: HTMLDivElement;

async function mount(
  targets: Record<string, unknown>[],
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
        <IntlProvider
          locale="en"
          messages={messages}
          timeZone="UTC"
          now={at("10:05:00")}
        >
          <DialogProvider>
            <ProjectRoleProvider role={role}>
              <DeploysClient
                environment={environment}
                targets={targets as never}
                settingsHref="/s"
                addTargetHref="/a"
              />
            </ProjectRoleProvider>
          </DialogProvider>
        </IntlProvider>
      </QueryClientProvider>
    )
  );
}

const header = () => {
  const el = container.querySelector('[data-slot="card-header"]');
  if (!el) throw new Error("no card header");
  return el;
};
const slot = (name: string) => header().querySelector(`[data-slot="${name}"]`);
const buttonNamed = (text: string) =>
  [...header().querySelectorAll("button")].find((b) =>
    b.textContent?.includes(text)
  );
const deployLatest = () => buttonNamed(d.deployLatest);
const rollbackButton = (tag: string) =>
  [...header().querySelectorAll("button")].find(
    (b) => b.getAttribute("aria-label") === d.rollbackTo.replace("{tag}", tag)
  );
const alertDialog = () => document.querySelector('[role="alertdialog"]');
const prefix = (message: string, arg: string) =>
  message.split(`{${arg}}`)[0] ?? "";

beforeEach(() => {
  state.lock = null;
  state.rollbackTarget.mockReset().mockResolvedValue({ runId: "run-rb" });
  state.deployTag.mockReset().mockResolvedValue({ runId: "run-dp" });
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

describe("Deploys page header", () => {
  it("puts the lock control before Settings and drops the banner row", async () => {
    await mount([liveTarget()]);
    const control = container.querySelector('[data-testid="lock-control"]');
    const settings = [...container.querySelectorAll("a")].find((a) =>
      a.textContent?.includes(d.settingsLink)
    );
    expect(control).toBeTruthy();
    expect(settings).toBeTruthy();
    expect(control?.parentElement).toBe(settings?.parentElement);
    expect(
      control &&
        settings &&
        control.compareDocumentPosition(settings) &
          Node.DOCUMENT_POSITION_FOLLOWING
    ).toBeTruthy();
    expect(container.textContent).not.toContain("Deploys are open.");
  });
});

describe("Deploy target header", () => {
  it("shows no Live focal line when a Live row carries it", async () => {
    await mount([liveTarget()]);
    expect(slot("deploy-focal")).toBeNull();
    expect(slot("deploy-note")).toBeNull();
    const livePrefix = "Live:";
    expect(header().textContent).not.toContain(`${livePrefix} v2`);
  });

  it("meta line shows branch, server, artifact and repo; the path and unit sit in a tooltip", async () => {
    await mount([
      liveTarget({
        kind: "jar",
        deployDir: "/srv/a",
        jarName: "app-a.jar",
        systemdUnit: "app-a.service",
      }),
    ]);
    const meta = slot("card-description");
    expect(meta?.textContent).toContain("main");
    expect(meta?.textContent).toContain("app-a.jar");
    expect(meta?.textContent).toContain("acme/app");
    expect(meta?.textContent).not.toContain("/srv/a");
    expect(meta?.textContent).not.toContain("app-a.service");
    // Screen readers get the full path and unit on the focusable chip.
    const chip = meta?.querySelector('[tabindex="0"]');
    expect(chip?.getAttribute("aria-label")).toBe(
      `app-a.jar, /srv/a/app-a.jar, ${d.serviceUnit.replace("{unit}", "app-a.service")}`
    );
    act(() => root.unmount());
    container.remove();
    await mount([liveTarget({ deployDir: "/srv/acme-app" })]);
    const compose = slot("card-description");
    expect(compose?.textContent).toContain("acme-app");
    expect(compose?.textContent).not.toContain("/srv/");
  });

  it("buttons are short; the tag is in the aria-label", async () => {
    await mount([liveTarget({ recentBuilds: [build("v3", at("10:02:00"))] })]);
    expect(rollbackButton("v1")?.textContent).toBe(d.rollbackShort);
    const deploy = deployLatest();
    expect(deploy?.textContent).toBe(d.deployLatest);
    expect(deploy?.getAttribute("aria-label")).toBe(
      d.deployLatestLabel.replace("{tag}", "v3")
    );
    // WCAG 2.5.3: the accessible name contains the visible text.
    expect(deploy?.getAttribute("aria-label")).toContain(d.deployLatest);
    expect(header().textContent).not.toContain("v3");
  });

  it("failed current shows a warning line naming the last good tag, Deploy latest on the newer build", async () => {
    await mount([failedTarget()]);
    const focal = slot("deploy-note");
    expect(focal?.textContent).toContain(
      prefix(d.focalFailed, "time").replace("{tag}", "v2")
    );
    expect(focal?.textContent).toContain("last good: v1");
    const livePrefix = "Live:";
    expect(
      [...container.querySelectorAll("*")].some(
        (el) => el.textContent?.trim() === livePrefix
      )
    ).toBe(false);
    expect(container.textContent).not.toContain(`${livePrefix} v2`);
    // Its relative time changes every minute: no live region, so screen
    // readers do not re-announce it.
    expect(header().querySelectorAll('[role="status"]')).toHaveLength(0);
    expect(header().querySelectorAll("[aria-live]")).toHaveLength(0);

    const button = deployLatest();
    expect(button?.getAttribute("aria-label")).toBe("Deploy latest (v3)");
    expect(button?.disabled).toBe(false);
    expect(button?.getAttribute("aria-disabled")).not.toBe("true");
    await act(async () => button?.click());
    expect(alertDialog()?.textContent).toContain(
      d.deployConfirmTitle.replace("{tag}", "v3")
    );
  });

  it("never deployed shows a muted line", async () => {
    await mount([target({ recentBuilds: [build("v1", at("09:00:00"))] })]);
    const note = slot("deploy-note");
    expect(note?.textContent).toBe(d.neverDeployed);
    expect(note?.className).toContain("text-muted-foreground");
  });

  it("failed current without its deployment in the list leaves out the time", async () => {
    await mount([
      target({
        currentTag: "v2",
        currentStatus: "failed",
        previousTag: "v1",
        recentBuilds: [build("v1", at("09:00:00"))],
        recentDeployments: [
          deployment("v1", "success", { createdAt: at("09:10:00") }),
        ],
      }),
    ]);
    const focal = slot("deploy-note");
    expect(focal?.textContent).toContain(
      d.focalFailedNoTime.replace("{tag}", "v2")
    );
    expect(focal?.textContent).not.toContain("failed  ");
  });

  it("a failed later deploy shows one failure line with View log, and no badge in the title", async () => {
    await mount([
      liveTarget({
        currentTag: "v1",
        previousTag: null,
        recentBuilds: [
          build("v2", at("09:50:00")),
          build("v1", at("09:00:00")),
        ],
        recentDeployments: [
          deployment("v2", "failed", { createdAt: at("10:00:00") }),
          deployment("v1", "success", { createdAt: at("09:10:00") }),
        ],
      }),
    ]);
    const failures = header().querySelectorAll('[data-slot="deploy-failure"]');
    expect(failures).toHaveLength(1);
    const failure = failures[0];
    expect(failure?.hasAttribute("role")).toBe(false);
    expect(header().querySelectorAll("[aria-live]")).toHaveLength(0);
    expect(failure?.textContent).toContain(
      prefix(d.failureLine, "time").replace("{tag}", "v2")
    );
    const viewLog = [...(failure?.querySelectorAll("button") ?? [])].find(
      (b) => b.textContent === d.viewLog
    );
    await act(async () => viewLog?.click());
    expect(runToasts.router.push).toHaveBeenLastCalledWith(
      "/ACME/dev/history/run-v2"
    );
    const title = header().querySelector('[data-slot="card-title"]');
    expect(title?.querySelector('[data-variant="destructive"]')).toBeNull();
  });

  it("Deploy latest is disabled with a visible reason when the newest build is live", async () => {
    await mount([liveTarget()]);
    const button = deployLatest();
    expect(button?.getAttribute("aria-label")).toBe("Deploy latest (v2)");
    expect(button?.getAttribute("aria-disabled")).toBe("true");
    const reason = slot("deploy-actions-reason");
    expect(reason?.textContent).toBe(d.latestIsLive.replace("{tag}", "v2"));
    expect(reason?.classList.contains("sr-only")).toBe(false);
    expect(reason?.id).toBeTruthy();
    expect(button?.getAttribute("aria-describedby")).toBe(reason?.id);
  });

  it("while the newest build deploys, a note keeps the live tag and Deploy latest says why it waits", async () => {
    await mount([
      liveTarget({
        currentTag: "v3",
        currentStatus: "running",
        previousTag: "v2",
        recentBuilds: [
          build("v3", at("10:02:00")),
          build("v2", at("09:50:00")),
        ],
        recentDeployments: [
          deployment("v3", "running", {
            createdAt: at("10:03:00"),
            finishedAt: null,
          }),
          deployment("v2", "success", {
            createdAt: at("10:00:00"),
            finishedAt: at("10:01:30"),
          }),
        ],
      }),
    ]);
    expect(slot("deploy-note")?.textContent).toBe("Live: v2");
    const button = deployLatest();
    expect(button?.getAttribute("aria-disabled")).toBe("true");
    expect(slot("deploy-actions-reason")?.textContent).toBe(d.latestDeploying);
  });

  it("Deploy latest is absent for a viewer and without builds", async () => {
    await mount([liveTarget()], "viewer");
    expect(deployLatest()).toBeUndefined();
    act(() => root.unmount());
    container.remove();
    await mount([liveTarget({ recentBuilds: [] })]);
    expect(deployLatest()).toBeUndefined();
  });

  it("rollback button keeps the destructive confirmation", async () => {
    await mount([liveTarget()]);
    const rollback = rollbackButton("v1");
    expect(rollback?.disabled).toBe(false);
    await act(async () => rollback?.click());
    const confirm = [...(alertDialog()?.querySelectorAll("button") ?? [])].find(
      (b) => b.textContent === "Roll back to v1"
    );
    expect(confirm?.className).toContain("bg-destructive/10");
    await act(async () => confirm?.click());
    expect(state.rollbackTarget).toHaveBeenCalledWith("a");
  });

  it("Roll back and Deploy latest on the same tag: only the clicked one spins", async () => {
    let resolve: (v: { runId: string }) => void = () => {};
    state.rollbackTarget.mockReturnValue(
      new Promise((r) => {
        resolve = r;
      })
    );
    await mount([
      liveTarget({
        // v1 was built again after v2 went live: it is the latest build and
        // the rollback target at once.
        recentBuilds: [
          build("v1", at("10:02:00")),
          build("v2", at("09:50:00")),
        ],
      }),
    ]);
    const rollback = rollbackButton("v1");
    expect(deployLatest()?.getAttribute("aria-label")).toBe(
      "Deploy latest (v1)"
    );
    await act(async () => rollback?.click());
    const confirm = [...(alertDialog()?.querySelectorAll("button") ?? [])].find(
      (b) => b.textContent === "Roll back to v1"
    );
    await act(async () => confirm?.click());
    expect(state.rollbackTarget).toHaveBeenCalledWith("a");
    const spins = (b: HTMLButtonElement | undefined) =>
      Boolean(b?.querySelector(".animate-spin"));
    expect(spins(rollbackButton("v1"))).toBe(true);
    expect(spins(deployLatest())).toBe(false);
    await act(async () => resolve({ runId: "run-rb" }));
  });

  it("Roll back is disabled with its reason while a rollback is queued", async () => {
    await mount([
      liveTarget({
        recentDeployments: [
          {
            ...deployment("v1", "queued", {
              createdAt: at("10:04:00"),
              finishedAt: null,
              runId: null,
            }),
            trigger: "rollback",
          },
          deployment("v2", "success", {
            createdAt: at("10:00:00"),
            finishedAt: at("10:01:30"),
          }),
        ],
      }),
    ]);
    const rollback = rollbackButton("v1");
    expect(rollback?.disabled).toBe(true);
    expect(rollback?.getAttribute("aria-disabled")).toBe("true");
    const describedBy = rollback?.getAttribute("aria-describedby");
    expect(describedBy).toBeTruthy();
    expect(document.getElementById(describedBy ?? "")?.textContent).toBe(
      d.rollbackInProgress.replace("{tag}", "v1")
    );
    // Deploy latest keeps its own reason.
    const deployReason = deployLatest()?.getAttribute("aria-describedby");
    expect(document.getElementById(deployReason ?? "")?.textContent).toBe(
      d.latestIsLive.replace("{tag}", "v2")
    );
  });

  it("lock chip shows who and until, the reason in its accessible description, and the reason under the disabled actions", async () => {
    state.lock = {
      lockedBy: { name: "Dana" },
      reason: "Release freeze",
      expiresAt: "2026-11-13T08:00:00Z",
    };
    await mount([failedTarget()]);
    const chip = [...header().querySelectorAll('[tabindex="0"]')].find((el) =>
      el.textContent?.includes(prefix(d.lockChip, "name"))
    );
    expect(chip?.textContent).toContain(
      prefix(d.lockChip, "time").replace("{name}", "Dana")
    );
    expect(chip?.getAttribute("tabindex")).toBe("0");
    const describedBy = chip?.getAttribute("aria-describedby");
    expect(describedBy).toBeTruthy();
    expect(document.getElementById(describedBy ?? "")?.textContent).toBe(
      "Release freeze"
    );
    expect(slot("deploy-actions-reason")?.textContent).toBe(
      d.lock.disabledHint.replace("{reason}", "Release freeze")
    );
    expect(deployLatest()?.getAttribute("aria-disabled")).toBe("true");
    expect(rollbackButton("v1")?.getAttribute("aria-disabled")).toBe("true");
  });

  it("a lock without a reason says who locked and until when in the chip description and the disabled hint", async () => {
    state.lock = {
      lockedBy: { name: "Dana" },
      reason: null,
      expiresAt: "2026-11-13T08:00:00Z",
    };
    await mount([failedTarget()]);
    const chip = [...header().querySelectorAll('[tabindex="0"]')].find((el) =>
      el.textContent?.includes(prefix(d.lockChip, "name"))
    );
    const describedBy = chip?.getAttribute("aria-describedby");
    const held = document.getElementById(describedBy ?? "")?.textContent;
    expect(held).toMatch(/^Locked by Dana until Nov 13, 2026/);
    expect(slot("deploy-actions-reason")?.textContent).toBe(held);
    expect(deployLatest()?.getAttribute("aria-disabled")).toBe("true");
    expect(rollbackButton("v1")?.getAttribute("aria-disabled")).toBe("true");
  });

  it("subtitle wraps instead of truncating", async () => {
    await mount([liveTarget()]);
    const description = slot("card-description");
    expect(description).not.toBeNull();
    expect(description?.classList.contains("truncate")).toBe(false);
  });
});

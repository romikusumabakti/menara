// @vitest-environment happy-dom

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { IntlProvider } from "use-intl";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DialogProvider } from "@/components/dialog-provider";
import { ProjectRoleProvider } from "@/components/project-role";
import arMessages from "../messages/ar.json";
import messages from "../messages/en.json";

const state = vi.hoisted(() => ({
  rollbackTarget: vi.fn(),
  deployTag: vi.fn(),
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
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock("@/i18n/navigation", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  useRouter: () => runToasts.router,
  Link: ({ href, children }: { href: string; children?: React.ReactNode }) => (
    <a href={href}>{children}</a>
  ),
}));
vi.mock("@/web/api/service-catalog", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  startComponentBuild: vi.fn(),
  // No pipeline in CI: the target card shows no "In CI" group.
  componentPipelinesQuery: (componentKey: string, branch: string) => ({
    queryKey: ["service-catalog", "pipelines", componentKey, branch],
    queryFn: async () => ({ pipelines: [], ciUnavailable: false }),
  }),
}));
vi.mock("@/web/api/deploys", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  rollbackTarget: state.rollbackTarget,
  deployTag: state.deployTag,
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
import { DeploysPending } from "../web/routes/$locale/_app/-components/env/deploys/deploys-pending";

const d = messages.deploys;
const environment = { id: "e1", ownerId: null, services: [] } as never;
const at = (time: string) => new Date(`2026-11-12T${time}Z`);
const NOW = at("10:05:00");

function build(tag: string, receivedAt: Date, extra = {}) {
  return {
    id: `b-${tag}`,
    tag,
    commitSha: `${tag}abcdef0123`,
    commitMessage: `Change ${tag}\n\nBody`,
    commitAuthorEmail: null,
    pipelineUrl: `https://ci.example.com/${tag}`,
    receivedAt,
    ...extra,
  };
}

function deployment(
  tag: string,
  status: string,
  o: {
    id?: string;
    createdAt?: Date;
    startedAt?: Date | null;
    finishedAt?: Date | null;
    runId?: string | null;
    userName?: string;
    trigger?: string;
    build?: { branch: string; commitSha: string } | null;
  } = {}
) {
  const createdAt = o.createdAt ?? at("09:00:00");
  return {
    id: o.id ?? `d-${tag}-${status}`,
    tag,
    status,
    trigger: o.trigger ?? "manual",
    runId: o.runId === undefined ? `run-${tag}` : o.runId,
    userName: o.userName ?? "Ada Example",
    triggeredBy: null,
    autoUser: null,
    build: o.build ?? null,
    createdAt,
    startedAt: o.startedAt === undefined ? createdAt : o.startedAt,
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

let root: Root;
let container: HTMLDivElement;

async function render(
  targets: Record<string, unknown>[],
  role: "viewer" | "engineer" = "engineer",
  extra: {
    locale?: "en" | "ar";
    refreshFailed?: boolean;
    onRetry?: () => void;
    retrying?: boolean;
  } = {}
) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  await act(async () =>
    root.render(
      <QueryClientProvider client={queryClient}>
        <IntlProvider
          locale={extra.locale ?? "en"}
          messages={(extra.locale === "ar" ? arMessages : messages) as never}
          timeZone="UTC"
          now={NOW}
        >
          <DialogProvider>
            <ProjectRoleProvider role={role}>
              <DeploysClient
                environment={environment}
                targets={targets as never}
                settingsHref="/s"
                addTargetHref="/a"
                refreshFailed={extra.refreshFailed}
                onRetry={extra.onRetry}
                retrying={extra.retrying}
              />
            </ProjectRoleProvider>
          </DialogProvider>
        </IntlProvider>
      </QueryClientProvider>
    )
  );
}

async function mount(
  targets: Record<string, unknown>[],
  role: "viewer" | "engineer" = "engineer",
  extra: Parameters<typeof render>[2] = {}
) {
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  if (extra.locale === "ar") {
    const host = document.createElement("div");
    host.dir = "rtl";
    document.body.append(host);
    host.append(container);
  }
  await render(targets, role, extra);
}

const buttonIn = (scope: ParentNode | null | undefined, text: string) =>
  [...(scope?.querySelectorAll("button") ?? [])].find(
    (b) => b.textContent === text
  );

const DIR = "web/routes/$locale/_app/-components/env/deploys";
const slot = (name: string, scope: ParentNode = container) =>
  scope.querySelector<HTMLElement>(`[data-slot="${name}"]`);

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  document.body.innerHTML = "";
});

describe("Deploy timeline layout", () => {
  const rowOf = (tag: string) =>
    [
      ...container.querySelectorAll<HTMLElement>('[data-slot="timeline-row"]'),
    ].find((r) => slot("row-tag", r)?.textContent === tag);

  it("a row is one flex line on a 56rem page and stacks below", async () => {
    await mount([liveTarget()]);
    const first = slot("timeline-row") as HTMLElement;
    const cls = [...first.classList];
    expect(cls).toContain("flex");
    expect(cls).toContain("flex-col");
    expect(cls).toContain("md:@4xl/page:flex-row");
    expect(cls.some((c) => c.includes("grid"))).toBe(false);
    expect(slot("row-status-dot", first)).not.toBeNull();
    expect(slot("row-time", first)?.textContent).not.toBe("");
  });

  it("no row has a horizontal scroller, even with a long tag", async () => {
    const prefix = `release-train-${"v".repeat(60)}-`;
    await mount([
      target({
        recentBuilds: [
          build(`${prefix}1a2b3c4`, at("09:00:00")),
          build(`${prefix}5d6e7f8`, at("08:00:00")),
        ],
      }),
    ]);
    expect(container.innerHTML).not.toContain("overflow-x-auto");
    expect(container.querySelector('[data-slot="tag-scroll"]')).toBeNull();
  });

  it("the commit message leads, with the tag as fallback", async () => {
    await mount([
      target({
        recentBuilds: [
          build("v2", at("09:50:00")),
          build("v1", at("09:00:00"), { commitMessage: null }),
        ],
      }),
    ]);
    const title = slot("row-title", rowOf("v2"));
    expect(title?.textContent).toBe("Change v2");
    expect(title?.getAttribute("title")).toBe("Change v2");
    expect(slot("row-title", rowOf("v1"))?.textContent).toBe("v1");
  });

  it("the second line has the short sha, a shortened tag and a copy button for the full tag", async () => {
    const prefix = "release-train-2026-";
    const one = `${prefix}1a2b3c4`;
    const two = `${prefix}5d6e7f8`;
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText },
    });
    await mount([
      target({
        recentBuilds: [build(one, at("09:50:00")), build(two, at("09:00:00"))],
      }),
    ]);
    const first = slot("timeline-row") as HTMLElement;
    const line = slot("row-ids", first) as HTMLElement;
    expect(line.querySelector("code")?.textContent).toBe(one.slice(0, 7));
    const tag = slot("row-tag", first) as HTMLElement;
    expect(tag.textContent).toBe("…1a2b3c4");
    expect(tag.getAttribute("title")).toBe(one);
    // Screen readers get the full tag, not the "…" short form.
    expect(tag.getAttribute("aria-hidden")).toBe("true");
    expect(tag.nextElementSibling?.className).toContain("sr-only");
    expect(tag.nextElementSibling?.textContent).toBe(one);
    const copy = line.querySelector<HTMLButtonElement>(
      `button[aria-label="${d.row.copyTag.replace("{tag}", one)}"]`
    );
    expect(copy).not.toBeNull();
    await act(async () => copy?.click());
    expect(writeText).toHaveBeenCalledWith(one);
  });

  it("tags with no shared prefix are not shortened", async () => {
    await mount([liveTarget()]);
    const tags = [...container.querySelectorAll('[data-slot="row-tag"]')].map(
      (el) => el.textContent
    );
    expect(tags).toEqual(["v2", "v1"]);
  });

  it("a deployed row shows its latest deployment time, a never-deployed one its build time", async () => {
    await mount([
      target({
        currentTag: "v2",
        currentStatus: "success",
        recentBuilds: [
          build("v3", at("10:03:00")),
          build("v2", at("09:50:00")),
        ],
        recentDeployments: [
          deployment("v2", "success", {
            createdAt: at("10:00:00"),
            finishedAt: at("10:01:30"),
          }),
        ],
      }),
    ]);
    const time = (tag: string) =>
      slot("row-time", rowOf(tag))
        ?.querySelector("time")
        ?.getAttribute("datetime");
    expect(time("v2")).toBe(at("10:01:30").toISOString());
    expect(time("v3")).toBe(at("10:03:00").toISOString());
  });

  it("status badges carry a variant per state", async () => {
    await mount([
      target({
        currentTag: "v2",
        currentStatus: "success",
        recentBuilds: [
          build("v5", at("10:04:00")),
          build("v4", at("10:03:00")),
          build("v3", at("10:02:00")),
          build("v2", at("09:50:00")),
        ],
        recentDeployments: [
          deployment("v2", "success"),
          deployment("v3", "failed"),
          deployment("v4", "queued"),
          deployment("v5", "held"),
        ],
      }),
    ]);
    const badge = (tag: string) =>
      slot("row-status", rowOf(tag))?.querySelector<HTMLElement>(
        '[data-slot="badge"]'
      );
    expect(badge("v2")?.className).toContain("text-success");
    expect(badge("v3")?.getAttribute("data-variant")).toBe("destructive");
    expect(badge("v4")?.className).toContain("text-sky");
    expect(badge("v5")?.className).toContain("text-amber");
  });

  it("an actor with a user id is a profile link, others plain text, with trigger and duration", async () => {
    await mount([
      target({
        currentTag: "v2",
        currentStatus: "success",
        recentBuilds: [
          build("v2", at("09:50:00")),
          build("v1", at("09:00:00")),
        ],
        recentDeployments: [
          {
            ...deployment("v2", "success", {
              createdAt: at("10:00:00"),
              finishedAt: at("10:01:30"),
              trigger: "rollback",
            }),
            userId: "u1",
          },
          deployment("v1", "success", { createdAt: at("09:10:00") }),
        ],
      }),
    ]);
    const meta = slot("row-meta", rowOf("v2")) as HTMLElement;
    expect(meta.querySelector('a[href="/people/u1"]')?.textContent).toContain(
      "Ada Example"
    );
    expect(meta.textContent).toContain(d.trigger.rollback);
    expect(meta.textContent).toContain("1m 30s");
    const plain = slot("row-meta", rowOf("v1")) as HTMLElement;
    expect(plain.querySelector("a")).toBeNull();
    expect(plain.textContent).toContain("Ada Example");
  });

  it("shows the deploying user's photo, or initials without one, and the auto user's avatar", async () => {
    // happy-dom reports an unloaded image as complete with no pixels, which
    // UserAvatar reads as a failed load.
    vi.spyOn(HTMLImageElement.prototype, "complete", "get").mockReturnValue(
      false
    );
    const photoId = "11111111-1111-4111-8111-111111111111";
    const photo = `/api/avatars/${photoId}/0123456789abcdef`;
    const autoId = "22222222-2222-4222-8222-222222222222";
    const autoPhoto = `/api/avatars/${autoId}/fedcba9876543210`;
    await mount([
      target({
        currentTag: "v3",
        currentStatus: "success",
        previousTag: "v2",
        recentBuilds: [
          build("v3", at("11:00:00")),
          build("v2", at("10:00:00")),
          build("v1", at("09:00:00")),
        ],
        recentDeployments: [
          {
            ...deployment("v3", "success", { createdAt: at("11:10:00") }),
            userId: photoId,
            userImage: photo,
          },
          {
            ...deployment("v2", "success", { createdAt: at("10:10:00") }),
            userId: "u2",
            userImage: null,
          },
          {
            ...deployment("v1", "success", {
              createdAt: at("09:10:00"),
              trigger: "auto",
            }),
            autoUser: { id: autoId, name: "Bot Example", image: autoPhoto },
            triggeredBy: "bot@example.com",
            userName: null,
          },
        ],
      }),
    ]);
    const withPhoto = slot("row-meta", rowOf("v3")) as HTMLElement;
    expect(withPhoto.querySelector("img")?.getAttribute("src")).toContain(
      photo
    );
    const noPhoto = slot("row-meta", rowOf("v2")) as HTMLElement;
    expect(noPhoto.querySelector("img")).toBeNull();
    expect(noPhoto.textContent).toContain("AE");
    const auto = slot("row-meta", rowOf("v1")) as HTMLElement;
    expect(auto.querySelector("svg")).not.toBeNull();
    expect(auto.querySelector("img")?.getAttribute("src")).toContain(autoPhoto);
    // The matched pusher links to their profile, like a manual deployer.
    const autoLink = auto.querySelector("a");
    expect(autoLink?.getAttribute("href")).toContain(`/people/${autoId}`);
    expect(autoLink?.textContent).toContain("Bot Example");
  });

  it("hides the shortened tag when it is just the sha, keeping the full tag for copy and screen readers", async () => {
    const sha = "1a2b3c4d5e6f";
    await mount([
      target({
        currentTag: "acme-dev-1a2b3c4",
        currentStatus: "success",
        recentBuilds: [
          { ...build("acme-dev-1a2b3c4", at("09:50:00")), commitSha: sha },
          {
            ...build("acme-dev-5d6e7f8", at("09:00:00")),
            commitSha: "5d6e7f8a9b0c",
          },
        ],
        recentDeployments: [
          deployment("acme-dev-1a2b3c4", "success", {
            createdAt: at("10:00:00"),
          }),
        ],
      }),
    ]);
    const row = [
      ...container.querySelectorAll<HTMLElement>('[data-slot="timeline-row"]'),
    ].find((r) => r.textContent?.includes("1a2b3c4")) as HTMLElement;
    const ids = slot("row-ids", row) as HTMLElement;
    expect(slot("row-tag", ids)).toBeNull();
    expect(ids.textContent).toContain("1a2b3c4");
    expect(ids.querySelector(".sr-only")?.textContent).toBe("acme-dev-1a2b3c4");
    expect(
      ids.querySelector('button[aria-label*="acme-dev-1a2b3c4"]')
    ).not.toBeNull();
  });

  it("keeps actor, trigger and duration on one line, truncating the actor", async () => {
    await mount([
      target({
        currentTag: "v2",
        currentStatus: "success",
        recentBuilds: [build("v2", at("09:50:00"))],
        recentDeployments: [
          deployment("v2", "success", {
            createdAt: at("10:00:00"),
            finishedAt: at("10:01:30"),
            trigger: "manual",
          }),
        ],
      }),
    ]);
    const meta = slot("row-meta", rowOf("v2")) as HTMLElement;
    expect(meta.className).not.toContain("flex-wrap");
    expect(meta.className).toContain("min-w-0");
    const actor = meta.querySelector('[data-slot="row-actor"]') as HTMLElement;
    // A flex container, so the inline-flex actor (UserName link, auto chip)
    // becomes a shrinkable flex item whose inner text truncates.
    expect(actor.className).toContain("flex");
    expect(actor.className).toContain("min-w-0");
  });

  it("timeline sources use logical properties only", () => {
    for (const file of [
      "timeline.tsx",
      "target-header.tsx",
      "row-menu.tsx",
      "deploys-pending.tsx",
      "deployment-parts.tsx",
    ]) {
      const source = readFileSync(join(process.cwd(), DIR, file), "utf8");
      expect(source, file).not.toMatch(
        /\b(?:ml|mr|pl|pr|left|right)-[\w[]|\btext-(?:left|right)\b/
      );
    }
  });

  it("renders right-to-left in ar", async () => {
    await mount([liveTarget()], "engineer", { locale: "ar" });
    const label = arMessages.deploys.rowActionsLabel.replace("{tag}", "v2");
    expect(
      container.querySelector(`button[aria-label="${label}"]`)
    ).not.toBeNull();
  });

  it("icon-only controls have accessible names", async () => {
    await mount([liveTarget()]);
    const unnamed = [...container.querySelectorAll("button, a")].filter(
      (el) => !el.textContent?.trim() && !el.getAttribute("aria-label")?.trim()
    );
    expect(unnamed).toEqual([]);
  });

  it("no positive tabIndex", async () => {
    await mount([liveTarget()]);
    const values = [...container.querySelectorAll("[tabindex]")].map((el) =>
      el.getAttribute("tabindex")
    );
    expect(values.length).toBeGreaterThan(0);
    for (const v of values) expect(["0", "-1"]).toContain(v);
  });

  it("refresh error shows an inline alert with Try again", async () => {
    const onRetry = vi.fn();
    await mount([liveTarget()], "engineer", { refreshFailed: true, onRetry });
    const alert = container.querySelector('[role="alert"]');
    expect(alert?.textContent).toContain(d.loadFailed);
    const retry = buttonIn(alert, messages.common.tryAgain);
    await act(async () => retry?.click());
    expect(onRetry).toHaveBeenCalledTimes(1);
  });

  it("Try again is disabled with a spinner while the refetch runs", async () => {
    await mount([liveTarget()], "engineer", {
      refreshFailed: true,
      onRetry: vi.fn(),
      retrying: true,
    });
    const alert = container.querySelector('[role="alert"]');
    const retry = buttonIn(alert, messages.common.tryAgain);
    expect(retry?.disabled).toBe(true);
    expect(retry?.querySelector(".animate-spin")).not.toBeNull();
  });

  it("pending skeleton is shaped like the cards", async () => {
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    await act(async () => root.render(<DeploysPending />));
    const cards = container.querySelectorAll('[data-slot="card"]');
    expect(cards).toHaveLength(2);
    for (const card of cards) {
      expect(
        card.querySelectorAll('[data-slot="timeline-row-skeleton"]')
      ).toHaveLength(5);
    }
    // Rows are two lines tall like the real ones.
    const row = container.querySelector('[data-slot="timeline-row-skeleton"]');
    expect(row?.querySelectorAll('[data-slot="skeleton"]')).toHaveLength(3);
  });

  it("moves focus to the first newly shown row after Show more", async () => {
    const builds = Array.from({ length: 12 }, (_, i) =>
      build(
        `t${String(i).padStart(2, "0")}`,
        at(`09:${String(59 - i).padStart(2, "0")}:00`)
      )
    );
    await mount([target({ recentBuilds: builds })]);
    const more = [...container.querySelectorAll("button")].find((b) =>
      b.textContent?.startsWith("Show ")
    );
    await act(async () => more?.click());
    await act(async () => Promise.resolve());
    const rows = container.querySelectorAll('[data-slot="timeline-row"]');
    expect(rows).toHaveLength(12);
    expect(document.activeElement).toBe(rows[10]);
    expect(rows[10]?.getAttribute("tabindex")).toBe("-1");
  });
});

import { expect, type Locator, type Page, test } from "@playwright/test";
import postgres from "postgres";
import { AUTH_FILE } from "./support";

test.use({ storageState: AUTH_FILE });

// The Deploys timeline (Stage 10c) on seeded builds and deployments: the live
// badge, the failed row with its log, the confirming menu deploy, and the
// mobile and Arabic (RTL) layouts. The UI only reads what is seeded here; no
// CI or target server is involved. The e2e server runs with DEPLOY_REGISTRY
// blank, so a confirmed deploy gets the API's 503 and nothing runs.

// Unique per run, so a reused server (E2E_REUSE_SERVER=1) takes a rerun.
const RUN = Math.random().toString(36).slice(2, 6);
const KEY = `DP${RUN.replace(/[0-9]/g, "X").toUpperCase()}`;
const COMPONENT = `falcon-${RUN}`;
const LONG_TAG = `v9-${"long-tag-".repeat(12)}`.slice(0, 120);
const LONG_MESSAGE = `Rework the release pipeline ${"with a very long commit message ".repeat(8)}`;
const FAILED_LOG = "e2e: health check failed";
const MINUTE_MS = 60_000;

let envSlug = "";
let envId = "";
let projectKeyId = "";
let serverIdShared = "";
// A second environment with two targets, for the service tabs.
const ALPHA = `alpha-${RUN}`;
const ZETA = `zeta-${RUN}`;
let tabsEnvSlug = "";
let tabsEnvId = "";
let sql: ReturnType<typeof postgres> | undefined;

test.beforeAll(async ({ request }) => {
  const project = await request.post("/api/project-catalog/add-project", {
    data: { data: { name: `E2E Deploys ${RUN}`, key: KEY } },
  });
  expect(project.ok()).toBe(true);
  const projectId = ((await project.json()) as { data: { id: string } }).data
    .id;
  const server = await request.post("/api/servers/create-server", {
    data: {
      data: {
        name: `E2E deploys server ${RUN}`,
        host: "192.0.2.30",
        username: "ops",
        password: "secret",
      },
    },
  });
  expect(server.ok()).toBe(true);
  const serverId = ((await server.json()) as { data: { id: string } }).data.id;
  const env = await request.post("/api/environments/create-environment", {
    data: {
      data: {
        projectId,
        name: "Staging",
        host: "192.0.2.30:8080",
        url: "https://staging.example.com",
        dbServerId: serverId,
        dbServiceType: "docker",
        dbServiceName: "db",
        dbType: "postgres",
        dbName: "app",
        dbBackupPath: "/backups",
        backendServerId: serverId,
        backendServiceType: "docker",
        backendServiceName: "api",
        frontendServerId: serverId,
        frontendServiceType: "docker",
        frontendServiceName: "web",
      },
    },
  });
  expect(env.ok()).toBe(true);
  const body = (await env.json()) as {
    data: { id: string; slug: string };
  };
  envSlug = body.data.slug;
  envId = body.data.id;
  projectKeyId = projectId;
  serverIdShared = serverId;

  const db = postgres(process.env.DATABASE_URL ?? "", {
    max: 1,
    onnotice: () => {},
  });
  sql = db;
  const ago = (minutes: number) => new Date(Date.now() - minutes * MINUTE_MS);

  const [conn] = await db<{ id: string }[]>`
    insert into ci_connections (name, provider, forge, base_url)
    values (${`E2E CI ${RUN}`}, 'woodpecker', 'bitbucket', 'https://ci.example.com')
    returning id`;
  await db`
    insert into app_components
      (component_key, ci_connection_id, repo_full_name, bundle_image, notify_secret)
    values
      (${COMPONENT}, ${conn?.id ?? ""}, ${`acme/${COMPONENT}`}, ${`${COMPONENT}-deploy`}, 'e2e-not-a-secret')`;
  const [target] = await db<{ id: string }[]>`
    insert into deploy_targets
      (environment_id, component_key, server_id, source_branch, kind, deploy_dir, services)
    values
      (${envId}, ${COMPONENT}, ${serverId}, 'main', 'compose', '/srv/falcon', ${["web"]})
    returning id`;
  const targetId = target?.id ?? "";

  const builds: [tag: string, minutesAgo: number, message: string][] = [
    ["v1", 300, "Initial release"],
    ["v2", 200, "Fix the login redirect"],
    ["v3", 100, "Add the audit export"],
    [LONG_TAG, 400, LONG_MESSAGE],
  ];
  const buildIds = new Map<string, string>();
  for (const [i, [tag, minutesAgo, message]] of builds.entries()) {
    // Its own commit per tag: the index, padded to a 40-character sha.
    const commitSha = `${i + 1}`.padStart(40, "c");
    const [row] = await db<{ id: string }[]>`
      insert into builds
        (component_key, branch, tag, commit_sha, pipeline_url, commit_message, received_at)
      values
        (${COMPONENT}, 'main', ${tag}, ${commitSha},
         ${tag === "v3" ? "https://ci.example.com/p/3" : null}, ${message}, ${ago(minutesAgo)})
      returning id`;
    buildIds.set(tag, row?.id ?? "");
  }

  async function deployment(
    tag: string,
    status: "success" | "failed",
    minutesAgo: number,
    scriptStarted: boolean,
    output: string
  ) {
    const [run] = await db<{ id: string }[]>`
      insert into runs (environment_id, description, status, kind, output, run_at, completed_at)
      values (${envId}, ${`Deploy ${tag}`}, ${status}, 'deploy', ${output},
              ${ago(minutesAgo)}, ${ago(minutesAgo - 1)})
      returning id`;
    await db`
      insert into deployments
        (target_id, environment_id, run_id, tag, trigger, status, build_id,
         created_at, started_at, script_started_at, finished_at)
      values
        (${targetId}, ${envId}, ${run?.id ?? ""}, ${tag}, 'manual', ${status},
         ${buildIds.get(tag) ?? null}, ${ago(minutesAgo)}, ${ago(minutesAgo)},
         ${scriptStarted ? ago(minutesAgo) : null}, ${ago(minutesAgo - 1)})`;
  }
  await deployment("v1", "success", 290, true, "ok");
  await deployment("v2", "success", 190, true, "ok");
  // Failed before the script started: the server never ran v3, so v2 stays live.
  await deployment("v3", "failed", 90, false, FAILED_LOG);

  // Two targets in their own environment: alpha has a live deploy, zeta none.
  const tabsEnv = await request.post("/api/environments/create-environment", {
    data: {
      data: {
        projectId: projectKeyId,
        name: "Production",
        host: "192.0.2.30:8081",
        url: "https://production.example.com",
        dbServerId: serverIdShared,
        dbServiceType: "docker",
        dbServiceName: "db",
        dbType: "postgres",
        dbName: "app",
        dbBackupPath: "/backups",
        backendServerId: serverIdShared,
        backendServiceType: "docker",
        backendServiceName: "api",
        frontendServerId: serverIdShared,
        frontendServiceType: "docker",
        frontendServiceName: "web",
      },
    },
  });
  expect(tabsEnv.ok()).toBe(true);
  const tabsBody = (await tabsEnv.json()) as {
    data: { id: string; slug: string };
  };
  tabsEnvSlug = tabsBody.data.slug;
  tabsEnvId = tabsBody.data.id;
  for (const key of [ALPHA, ZETA]) {
    await db`
      insert into app_components
        (component_key, ci_connection_id, repo_full_name, bundle_image, notify_secret)
      values
        (${key}, ${conn?.id ?? ""}, ${`acme/${key}`}, ${`${key}-deploy`}, 'e2e-not-a-secret')`;
  }
  const tabTargets = new Map<string, string>();
  for (const key of [ALPHA, ZETA]) {
    const [row] = await db<{ id: string }[]>`
      insert into deploy_targets
        (environment_id, component_key, server_id, source_branch, kind, deploy_dir, services)
      values
        (${tabsEnvId}, ${key}, ${serverIdShared}, 'main', 'compose', ${`/srv/${key}`}, ${["web"]})
      returning id`;
    tabTargets.set(key, row?.id ?? "");
  }
  const [alphaBuild] = await db<{ id: string }[]>`
    insert into builds (component_key, branch, tag, commit_sha, commit_message, received_at)
    values (${ALPHA}, 'main', 'a1', ${"a".repeat(40)}, 'Alpha release', ${ago(60)})
    returning id`;
  const [alphaRun] = await db<{ id: string }[]>`
    insert into runs (environment_id, description, status, kind, output, run_at, completed_at)
    values (${tabsEnvId}, 'Deploy a1', 'success', 'deploy', 'ok', ${ago(50)}, ${ago(49)})
    returning id`;
  await db`
    insert into deployments
      (target_id, environment_id, run_id, tag, trigger, status, build_id,
       created_at, started_at, script_started_at, finished_at)
    values
      (${tabTargets.get(ALPHA) ?? ""}, ${tabsEnvId}, ${alphaRun?.id ?? ""}, 'a1', 'manual', 'success',
       ${alphaBuild?.id ?? null}, ${ago(50)}, ${ago(50)}, ${ago(50)}, ${ago(49)})`;
});

test.afterAll(async () => {
  // beforeAll may have failed before it connected: nothing seeded to remove.
  if (!sql) return;
  try {
    // Deleting the environment cascades to its targets, deployments and
    // runs; the component (and its builds) and the connection go after it.
    if (envId) await sql`delete from environments where id = ${envId}`;
    if (tabsEnvId) {
      await sql`delete from environments where id = ${tabsEnvId}`;
    }
    await sql`delete from app_components where component_key in (${COMPONENT}, ${ALPHA}, ${ZETA})`;
    await sql`delete from ci_connections where name = ${`E2E CI ${RUN}`}`;
  } finally {
    await sql.end();
  }
});

const deploysUrl = (locale: string) => `/${locale}/${KEY}/${envSlug}/deploys`;
const tabsUrl = (query = "") => `/en/${KEY}/${tabsEnvSlug}/deploys${query}`;
const rowFor = (page: Page, tag: string) =>
  page
    .locator('[data-slot="timeline-row"]')
    .filter({ has: page.locator('[data-slot="row-tag"]', { hasText: tag }) });

/** Whether `inner`'s box center sits left of `outer`'s. */
async function isLeftOf(inner: Locator, outer: Locator) {
  const [a, b] = await Promise.all([inner.boundingBox(), outer.boundingBox()]);
  if (!a || !b) throw new Error("element not rendered");
  return a.x + a.width / 2 < b.x + b.width / 2;
}

test("live badge, failed row and its log", async ({ page }) => {
  await page.goto(deploysUrl("en"));
  const live = page.locator('[data-slot="timeline-row"][data-status="live"]');
  await expect(live).toHaveCount(1);
  await expect(live).toContainText("v2");
  await expect(live).toContainText("Live");
  await expect(rowFor(page, "v3")).toHaveAttribute("data-status", "failed");

  const failure = page.locator('[data-slot="deploy-failure"]');
  await expect(failure).toContainText("Last deploy of v3 failed");
  await failure.getByRole("button", { name: "View log" }).click();
  // The failed deploy's run page, with its log.
  await expect(page).toHaveURL(
    new RegExp(`/en/${KEY}/${envSlug}/history/[0-9a-f-]{36}$`)
  );
  await expect(page.locator("#main-content")).toContainText(FAILED_LOG);
});

test("menu deploy asks for confirmation first", async ({ page }) => {
  await page.goto(deploysUrl("en"));
  await page.getByRole("button", { name: "Actions for v1" }).click();
  await page.getByRole("menuitem", { name: "Deploy this version" }).click();
  const confirm = page.getByRole("alertdialog", { name: "Deploy v1?" });
  await expect(confirm).toBeVisible();
  await confirm.getByRole("button", { name: /^Deploy/ }).click();
  await expect(
    page.getByText(
      /Deploying is disabled: .* has no deploy registry configured\./
    )
  ).toBeVisible();
});

test("mobile: no horizontal page scroll with a long tag and message", async ({
  page,
}) => {
  await page.setViewportSize({ width: 360, height: 800 });
  await page.goto(deploysUrl("en"));
  const longRow = rowFor(page, LONG_TAG.slice(0, 20));
  await expect(longRow).toBeVisible();
  await expect(longRow.locator('[data-slot="row-title"]')).toBeVisible();
  await expect(longRow).toContainText("Rework the release pipeline");

  const overflow = await page.evaluate(() => {
    const el = document.scrollingElement;
    return el ? el.scrollWidth - el.clientWidth : 0;
  });
  expect(overflow).toBeLessThanOrEqual(1);

  // The row menu is on screen and opens.
  const trigger = longRow.getByRole("button", {
    name: `Actions for ${LONG_TAG}`,
  });
  await trigger.scrollIntoViewIfNeeded();
  const box = await trigger.boundingBox();
  if (!box) throw new Error("row menu trigger not rendered");
  expect(box.x).toBeGreaterThanOrEqual(0);
  expect(box.x + box.width).toBeLessThanOrEqual(360);
  await trigger.click();
  await expect(page.getByRole("menu")).toBeVisible();
});

test("ar: the row menu opens and is RTL, mirrored against LTR", async ({
  page,
}) => {
  await page.goto(deploysUrl("en"));
  const ltrRow = page.locator('[data-slot="timeline-row"]').first();
  await expect(ltrRow).toBeVisible();
  const ltrTrigger = ltrRow.locator('button[aria-haspopup="menu"]');
  // LTR: the menu trigger sits at the row's inline-end, the right.
  expect(await isLeftOf(ltrTrigger, ltrRow)).toBe(false);

  await page.goto(deploysUrl("ar"));
  await expect(page.locator("html")).toHaveAttribute("dir", "rtl");
  const row = page.locator('[data-slot="timeline-row"]').first();
  await expect(row).toBeVisible();
  const trigger = row.locator('button[aria-haspopup="menu"]');
  // RTL: it mirrors to the left, visually opposite to LTR.
  expect(await isLeftOf(trigger, row)).toBe(true);
  await trigger.click();
  await expect(page.getByRole("menu")).toBeVisible();
});

test("two targets: a tab per service with its status, the first one open", async ({
  page,
}) => {
  await page.goto(tabsUrl());
  const tabs = page.getByRole("tab");
  await expect(tabs).toHaveCount(2);
  await expect(tabs.nth(0)).toContainText(ALPHA);
  await expect(tabs.nth(0)).toContainText("Live");
  await expect(tabs.nth(1)).toContainText(ZETA);
  await expect(tabs.nth(1)).toContainText("Not deployed");
  await expect(tabs.nth(0)).toHaveAttribute("aria-selected", "true");
});

test("?service= opens that service's tab and clicking a tab updates the URL", async ({
  page,
}) => {
  await page.goto(tabsUrl(`?service=${ZETA}`));
  await expect(
    page.getByRole("tab", { name: new RegExp(ZETA) })
  ).toHaveAttribute("aria-selected", "true");

  await page.getByRole("tab", { name: new RegExp(ALPHA) }).click();
  await expect(page).toHaveURL(new RegExp(`service=${ALPHA}`));
  await expect(
    page.getByRole("tab", { name: new RegExp(ALPHA) })
  ).toHaveAttribute("aria-selected", "true");
});

test("one target: no tab list", async ({ page }) => {
  await page.goto(deploysUrl("en"));
  await expect(rowFor(page, "v2")).toBeVisible();
  await expect(page.getByRole("tablist")).toHaveCount(0);
});

test("lock deploys without a reason, then see who locked and until when", async ({
  page,
}) => {
  await page.goto(tabsUrl());
  await page.getByRole("button", { name: "Lock deploys" }).click();
  const dialog = page.getByRole("dialog", { name: "Lock deploys" });
  await expect(dialog.getByLabel("Reason (optional)")).toHaveValue("");
  await dialog.getByRole("button", { name: "Lock deploys" }).click();
  await expect(page.getByText("Deploys locked.")).toBeVisible();
  try {
    await expect(
      page.getByRole("button", { name: "Locked", exact: true })
    ).toBeVisible();
    // The disabled Deploy hint reads "Locked by <name> until <time>".
    await expect(
      page.locator('[data-slot="deploy-actions-reason"]').first()
    ).toContainText(/^Locked by .+ until /);
  } finally {
    await page.getByRole("button", { name: "Unlock", exact: true }).click();
    await expect(page.getByText("Deploys unlocked.")).toBeVisible();
  }
});

test("lock dialog: deciding field first, reason last, first field focused", async ({
  page,
}) => {
  await page.goto(tabsUrl());
  await page.getByRole("button", { name: "Lock deploys" }).focus();
  await page.keyboard.press("Enter");
  const dialog = page.getByRole("dialog", { name: "Lock deploys" });
  await expect(dialog).toBeVisible();
  const lockEnds = await dialog
    .getByRole("group", { name: "Lock ends" })
    .boundingBox();
  const reason = await dialog.getByLabel("Reason (optional)").boundingBox();
  expect(lockEnds?.y).toBeLessThan(reason?.y ?? Number.NaN);
  await expect(
    dialog.getByRole("button", { name: "Date" }).first()
  ).toBeFocused();
});

// The app reads the day limits from the browser clock (startOfToday), so the
// clock is frozen at local noon on a month start, a mid-month day and a month
// end; the last one puts today + 7 and today + 8 in the next month.
const LOCK_CLOCK_DAYS = [
  { label: "first day of a month", year: 2026, month: 5, day: 1 },
  { label: "mid-month", year: 2026, month: 5, day: 15 },
  { label: "last day of a month", year: 2026, month: 5, day: 30 },
];

for (const frozen of LOCK_CLOCK_DAYS) {
  test(`lock dialog: the calendar opens fully, in 24-hour time, up to 7 days ahead (${frozen.label})`, async ({
    page,
  }) => {
    const today = new Date(frozen.year, frozen.month, frozen.day, 12);
    await page.clock.setFixedTime(today);
    await page.goto(tabsUrl());
    await page.getByRole("button", { name: "Lock deploys" }).click();
    const dialog = page.getByRole("dialog", { name: "Lock deploys" });
    const ends = dialog.getByRole("group", { name: "Lock ends" });
    // No native datetime-local input: hour and minute are plain 24-hour boxes.
    await expect(dialog.locator('input[type="datetime-local"]')).toHaveCount(0);
    await expect(ends.getByLabel("Hour")).toHaveValue(/^\d{2}$/);
    await ends.getByRole("button", { name: "Date" }).click();
    const calendar = page.locator('[data-slot="calendar"]');
    await expect(calendar).toBeVisible();
    const box = await calendar.boundingBox();
    const viewport = page.viewportSize();
    expect(box?.y).toBeGreaterThanOrEqual(0);
    expect((box?.y ?? 0) + (box?.height ?? 0)).toBeLessThanOrEqual(
      viewport?.height ?? 0
    );
    // Yesterday is closed, today and today + 7 are open, today + 8 is closed.
    // The grid shows one month, so step to the neighbouring month when needed.
    const dayButton = async (offset: number) => {
      const date = new Date(today);
      date.setDate(date.getDate() + offset);
      // Same formatting as the calendar's data-day attribute.
      const stamp = await page.evaluate(
        (ms) => new Date(ms).toLocaleDateString(),
        date.getTime()
      );
      const button = calendar.locator(`button[data-day="${stamp}"]`);
      if ((await button.count()) === 0) {
        const nav = offset < 0 ? "Previous Month" : "Next Month";
        await calendar
          .getByRole("button", { name: new RegExp(nav, "i") })
          .click();
      }
      return button;
    };
    await expect(await dayButton(-1)).toBeDisabled();
    await expect(await dayButton(0)).toBeEnabled();
    await expect(await dayButton(7)).toBeEnabled();
    await expect(await dayButton(8)).toBeDisabled();
    await page.keyboard.press("Escape");
  });
}

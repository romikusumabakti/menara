import { expect, test } from "@playwright/test";
import postgres from "postgres";
import { AUTH_FILE } from "./support";

test.use({ storageState: AUTH_FILE });

// The environment dashboard's Services card and KPI strip on a seeded
// environment: a service row per bound service, with the deploy that supplies
// it. The placeholder server never answers, so runtime status stays unknown;
// the rows and deploy info do not depend on it.

const RUN = Math.random().toString(36).slice(2, 6);
const KEY = `DB${RUN.replace(/[0-9]/g, "X").toUpperCase()}`;
const COMPONENT = `heron-${RUN}`;
const TAG = "v7";
// Long enough to overflow any row: the description must end in an ellipsis,
// both for a name the browser may break at hyphens and for one it can't.
const LONG_SERVICE_NAME = `api-${"long-".repeat(40)}`;
const UNBROKEN_SERVICE_NAME = `db_${"unbroken".repeat(25)}`;
const COMMIT = "d".repeat(40);

let envSlug = "";
let envId = "";
let sql: ReturnType<typeof postgres> | undefined;

test.beforeAll(async ({ request }) => {
  const project = await request.post("/api/project-catalog/add-project", {
    data: { data: { name: `E2E Dashboard ${RUN}`, key: KEY } },
  });
  expect(project.ok()).toBe(true);
  const projectId = ((await project.json()) as { data: { id: string } }).data
    .id;
  const server = await request.post("/api/servers/create-server", {
    data: {
      data: {
        name: `E2E dashboard server ${RUN}`,
        host: "192.0.2.40",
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
        host: "192.0.2.40:8080",
        url: "https://staging.example.com",
        dbServerId: serverId,
        dbServiceType: "docker",
        dbServiceName: UNBROKEN_SERVICE_NAME,
        dbType: "postgres",
        dbName: "app",
        dbBackupPath: "/backups",
        backendServerId: serverId,
        backendServiceType: "docker",
        backendServiceName: LONG_SERVICE_NAME,
        frontendServerId: serverId,
        frontendServiceType: "docker",
        frontendServiceName: "web",
      },
    },
  });
  expect(env.ok()).toBe(true);
  const body = (await env.json()) as { data: { id: string; slug: string } };
  envSlug = body.data.slug;
  envId = body.data.id;

  const db = postgres(process.env.DATABASE_URL ?? "", {
    max: 1,
    onnotice: () => {},
  });
  sql = db;
  const [conn] = await db<{ id: string }[]>`
    insert into ci_connections (name, provider, forge, base_url)
    values (${`E2E CI ${RUN}`}, 'woodpecker', 'bitbucket', 'https://ci.example.com')
    returning id`;
  await db`
    insert into app_components
      (component_key, ci_connection_id, repo_full_name, bundle_image, notify_secret)
    values
      (${COMPONENT}, ${conn?.id ?? ""}, ${`acme/${COMPONENT}`}, ${`${COMPONENT}-deploy`}, 'e2e-not-a-secret')`;
  // A compose target restarting "web": it matches the frontend service row.
  const [target] = await db<{ id: string }[]>`
    insert into deploy_targets
      (environment_id, component_key, server_id, source_branch, kind, deploy_dir, services)
    values
      (${envId}, ${COMPONENT}, ${serverId}, 'main', 'compose', '/srv/heron', ${["web"]})
    returning id`;
  const [build] = await db<{ id: string }[]>`
    insert into builds (component_key, branch, tag, commit_sha, commit_message, received_at)
    values (${COMPONENT}, 'main', ${TAG}, ${COMMIT}, 'Release seven', now() - interval '60 minutes')
    returning id`;
  const [run] = await db<{ id: string }[]>`
    insert into runs (environment_id, description, status, kind, output, run_at, completed_at)
    values (${envId}, ${`Deploy ${TAG}`}, 'success', 'deploy', 'ok',
            now() - interval '50 minutes', now() - interval '49 minutes')
    returning id`;
  await db`
    insert into deployments
      (target_id, environment_id, run_id, tag, trigger, status, build_id,
       created_at, started_at, script_started_at, finished_at)
    values
      (${target?.id ?? ""}, ${envId}, ${run?.id ?? ""}, ${TAG}, 'manual', 'success', ${build?.id ?? null},
       now() - interval '50 minutes', now() - interval '50 minutes',
       now() - interval '50 minutes', now() - interval '49 minutes')`;
});

test.afterAll(async () => {
  if (!sql) return;
  try {
    if (envId) await sql`delete from environments where id = ${envId}`;
    await sql`delete from app_components where component_key = ${COMPONENT}`;
    await sql`delete from ci_connections where name = ${`E2E CI ${RUN}`}`;
  } finally {
    await sql.end();
  }
});

test("the Services card lists the services and the matched deploy", async ({
  page,
}) => {
  await page.goto(`/en/${KEY}/${envSlug}`);
  const rows = page.locator('[data-slot="service-row"]');
  await expect(rows).toHaveCount(3);
  await expect(rows.filter({ hasText: "api" })).toHaveCount(1);
  await expect(rows.filter({ hasText: "db" })).not.toHaveCount(0);

  const web = rows.filter({ hasText: "web" });
  const line = web.locator('[data-slot="deploy-line"]');
  await expect(line).toContainText(COMPONENT);
  await expect(line).toContainText(TAG);
  await expect(line.locator('[data-slot="commit"]')).toHaveText(
    COMMIT.slice(0, 7)
  );
  const link = line.getByRole("link", { name: `Deploys of ${COMPONENT}` });
  await expect(link).toHaveAttribute(
    "href",
    new RegExp(`/deploys\\?service=${COMPONENT}$`)
  );
  await link.click();
  await expect(page).toHaveURL(new RegExp(`/deploys\\?service=${COMPONENT}`));
});

test("the KPI strip renders its items", async ({ page }) => {
  await page.goto(`/en/${KEY}/${envSlug}`);
  const items = page.locator('[data-slot="kpi-item"]');
  await expect(items).toHaveCount(4);
  await expect(items.first()).toBeVisible();
  await expect(page.getByText("Last backup")).toBeVisible();
});

test("the Services card header-to-first-row gap matches the Recent activity card", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(`/en/${KEY}/${envSlug}`);
  const gap = (cardTitle: string, rowSelector: string) =>
    page
      .locator('[data-slot="card"]')
      .filter({
        has: page.locator('[data-slot="card-title"]', { hasText: cardTitle }),
      })
      .evaluate((card, sel) => {
        const header = card.querySelector('[data-slot="card-header"]');
        const row = card.querySelector(sel);
        if (!(header && row)) throw new Error("card parts missing");
        // Down to the first visible icon or text, not the row box, so the
        // row's own padding and the icon's alignment count.
        const walker = document.createTreeWalker(row, NodeFilter.SHOW_ELEMENT);
        let top = row.getBoundingClientRect().top;
        for (let n = walker.nextNode(); n; n = walker.nextNode()) {
          const el = n as HTMLElement;
          const r = el.getBoundingClientRect();
          const hasOwnText = [...el.childNodes].some(
            (c) => c.nodeType === Node.TEXT_NODE && c.textContent?.trim()
          );
          if (r.height > 0 && (hasOwnText || el.localName === "svg")) {
            top = r.top;
            break;
          }
        }
        return top - header.getBoundingClientRect().bottom;
      }, rowSelector);
  await expect(page.locator('[data-slot="service-row"]').first()).toBeVisible();
  await expect(
    page.locator('[data-slot="card-content"] li').first()
  ).toBeVisible();
  const services = await gap("Services", '[data-slot="service-row"]');
  const activity = await gap("Recent activity", "li");
  expect(Math.abs(services - activity)).toBeLessThanOrEqual(8);
});

for (const [label, name] of [
  ["a long service name", LONG_SERVICE_NAME],
  ["an unbroken service name", UNBROKEN_SERVICE_NAME],
] as const) {
  test(`${label} ends in an ellipsis on one line`, async ({ page }) => {
    await page.goto(`/en/${KEY}/${envSlug}`);
    const description = page
      .locator('[data-slot="service-row"]')
      .filter({ hasText: name.slice(0, 12) })
      .locator('[data-slot="item-description"]');
    await expect(description).toBeVisible();
    const m = await description.evaluate((el) => {
      const style = getComputedStyle(el);
      return {
        clipped:
          el.scrollWidth > el.clientWidth || el.scrollHeight > el.clientHeight,
        // Line-height may be "normal", so compare with the font size instead:
        // one line is well under two font sizes tall.
        oneLine: el.clientHeight < 2 * Number.parseFloat(style.fontSize),
        // A line clamp ends a hyphenated name in "…" but cuts an unbroken
        // one mid-word; only a one-line text-overflow ellipsis covers both.
        textOverflow: style.textOverflow,
        whiteSpace: style.whiteSpace,
        overflow: style.overflow,
        docOverflow:
          document.documentElement.scrollWidth >
          document.documentElement.clientWidth,
      };
    });
    expect(m).toEqual({
      clipped: true,
      oneLine: true,
      textOverflow: "ellipsis",
      whiteSpace: "nowrap",
      overflow: "hidden",
      docOverflow: false,
    });
  });
}

test("the project's Environments page shows the version each one runs", async ({
  page,
}) => {
  for (const width of [1280, 390]) {
    await page.setViewportSize({ width, height: 800 });
    await page.goto(`/en/${KEY}`);
    const row = page.locator("#main-content li").filter({ hasText: "Staging" });
    const running = row.locator('[data-slot="running"]');
    await expect(running).toHaveText(TAG);
    await expect(running.getByRole("img", { name: "Live" })).toBeVisible();
    // One line on wide screens, and never wider than its row.
    const box = await row.boundingBox();
    const cell = await running.boundingBox();
    if (!box || !cell) throw new Error("no row");
    expect(cell.x + cell.width).toBeLessThanOrEqual(box.x + box.width);
    if (width === 1280) expect(box.height).toBeLessThan(50);
  }
  // The tooltip lists each service with its version and status.
  await page.setViewportSize({ width: 1280, height: 800 });
  const running = page.locator('[data-slot="running"]');
  await running.hover();
  await expect(page.getByText(`${COMPONENT} · ${TAG} · Live`)).toBeVisible();
  await running.click();
  await expect(page).toHaveURL(new RegExp(`/en/${KEY}/${envSlug}$`));
});

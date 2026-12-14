import { type APIRequestContext, expect, test } from "@playwright/test";
import postgres from "postgres";
import { runHref } from "../lib/nav-path";
import { ADMIN, AUTH_FILE } from "./support";

test.use({ storageState: AUTH_FILE });

// A run's own page (/KEY/env/history/<runId>) and the History rows that open
// it. The runs are written straight into the database as finished runs: no
// server is reached.

const RUN = Math.random().toString(36).slice(2, 6);
const KEY = `RP${RUN.replace(/[0-9]/g, "X").toUpperCase()}`;
const HIDDEN_KEY = `RH${RUN.replace(/[0-9]/g, "X").toUpperCase()}`;
const DESCRIPTION = `Backup database app ${RUN}`;
const BACKUP_FILE = "app_2026-12-14T00-00-00-000Z.sql.gz";
const HIDDEN_DESCRIPTION = `Backup database hidden ${RUN}`;
const OUTSIDER_EMAIL = `outsider-${RUN}@example.com`;

let envSlug = "";
let envId = "";
let runId = "";
let hiddenEnvId = "";
let hiddenRunId = "";
let projectIds: string[] = [];
let outsiderId = "";
let sql: ReturnType<typeof postgres> | undefined;

async function seedEnvironment(
  request: APIRequestContext,
  name: string,
  key: string
): Promise<{ projectId: string; id: string; slug: string }> {
  const project = await request.post("/api/project-catalog/add-project", {
    data: { data: { name, key } },
  });
  expect(project.ok()).toBe(true);
  const projectId = ((await project.json()) as { data: { id: string } }).data
    .id;
  const server = await request.post("/api/servers/create-server", {
    data: {
      data: {
        name: `${name} server`,
        host: "192.0.2.70",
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
        host: "192.0.2.70:8080",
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
  const body = (await env.json()) as { data: { id: string; slug: string } };
  return { projectId, id: body.data.id, slug: body.data.slug };
}

test.beforeAll(async ({ request }) => {
  const visible = await seedEnvironment(request, `E2E Run page ${RUN}`, KEY);
  const hidden = await seedEnvironment(
    request,
    `E2E Run hidden ${RUN}`,
    HIDDEN_KEY
  );
  envSlug = visible.slug;
  envId = visible.id;
  hiddenEnvId = hidden.id;
  projectIds = [visible.projectId, hidden.projectId];

  const db = postgres(process.env.DATABASE_URL ?? "", {
    max: 1,
    onnotice: () => {},
  });
  sql = db;
  const [admin] = await db<{ id: string }[]>`
    select id from users where email = ${ADMIN.email}`;
  const [run] = await db<{ id: string }[]>`
    insert into runs (environment_id, user_id, description, status, kind, output, run_at, completed_at)
    values (${envId}, ${admin?.id ?? null}, ${DESCRIPTION}, 'success', 'backup',
            ${"[01:00:00] dump started\n[01:00:09] done\n"},
            now() - interval '20 minutes', now() - interval '19 minutes')
    returning id`;
  runId = run?.id ?? "";
  await db`
    insert into database_backups (environment_id, file_name, database_name, run_id)
    values (${envId}, ${BACKUP_FILE}, 'app', ${runId})`;
  const [hiddenRun] = await db<{ id: string }[]>`
    insert into runs (environment_id, description, status, kind, output, run_at, completed_at)
    values (${hiddenEnvId}, ${HIDDEN_DESCRIPTION}, 'success', 'backup', 'ok',
            now() - interval '10 minutes', now() - interval '9 minutes')
    returning id`;
  hiddenRunId = hiddenRun?.id ?? "";
  // An engineer on the visible project only: the hidden one is outside it.
  const [outsider] = await db<{ id: string }[]>`
    insert into users (id, name, email, email_verified, role)
    values (gen_random_uuid(), ${`Outsider ${RUN}`}, ${OUTSIDER_EMAIL}, true, 'engineer')
    returning id`;
  outsiderId = outsider?.id ?? "";
  await db`
    insert into project_members (project_id, user_id)
    values (${visible.projectId}, ${outsiderId})`;
});

test.afterAll(async () => {
  if (!sql) return;
  try {
    if (outsiderId) await sql`delete from users where id = ${outsiderId}`;
    for (const id of [envId, hiddenEnvId]) {
      if (id) await sql`delete from environments where id = ${id}`;
    }
    for (const id of projectIds) {
      await sql`delete from projects where id = ${id}`;
    }
  } finally {
    await sql.end();
  }
});

const runPath = () => `/en${runHref(`/${KEY}/${envSlug}`, runId)}`;

test("run page loads by URL and after reload", async ({ page }) => {
  await page.goto(runPath());
  const title = page.getByRole("heading", { level: 1, name: DESCRIPTION });
  await expect(title).toBeVisible();
  const main = page.locator("main");
  await expect(main.getByText("Success").first()).toBeVisible();
  // The log streams in, finished.
  await expect(main.getByText("dump started")).toBeVisible();
  // Title and status show once, in the page header; the log card has no
  // header of its own.
  const logCard = main
    .locator('[data-slot="card"]')
    .filter({ hasText: "dump started" });
  await expect(logCard).toHaveCount(1);
  await expect(logCard).not.toContainText(DESCRIPTION);
  await expect(logCard).not.toContainText("Success");

  await page.reload();
  await expect(page).toHaveURL(new RegExp(`${runPath()}$`));
  await expect(title).toBeVisible();
  await expect(main.getByText("Success").first()).toBeVisible();
  await expect(main.getByText("dump started")).toBeVisible();
});

test("a backup run's page names its file with a copy button", async ({
  page,
}) => {
  await page.goto(runPath());
  const file = page.locator("main [data-backup-file]");
  await expect(file).toContainText(BACKUP_FILE);
  await expect(
    file.getByRole("button", { name: "Copy file name" })
  ).toBeVisible();
});

test("History row opens the run page", async ({ page }) => {
  const history = `/en/${KEY}/${envSlug}/history`;
  await page.goto(history);
  const row = page.locator("tbody tr", { hasText: DESCRIPTION });
  await row.getByText(DESCRIPTION).click();
  await expect(page).toHaveURL(new RegExp(`${runPath()}$`));
  await expect(
    page.getByRole("heading", { level: 1, name: DESCRIPTION })
  ).toBeVisible();

  // Keyboard: Enter on the focused row does the same.
  await page.goto(history);
  await row.focus();
  await page.keyboard.press("Enter");
  await expect(page).toHaveURL(new RegExp(`${runPath()}$`));
});

test("breadcrumb shows History", async ({ page }) => {
  await page.goto(runPath());
  const crumbs = page.getByRole("navigation", { name: "Breadcrumb" });
  await expect(crumbs).toContainText(`E2E Run page ${RUN}`);
  await expect(crumbs).toContainText("Staging");
  const history = crumbs.getByRole("link", { name: "History" });
  await expect(history).toHaveAttribute(
    "href",
    `/en/${KEY}/${envSlug}/history`
  );
  await expect(crumbs).toContainText(DESCRIPTION);

  await history.click();
  await expect(page).toHaveURL(new RegExp(`/en/${KEY}/${envSlug}/history$`));
});

test("a run outside the caller's projects shows not-found", async ({
  browser,
  baseURL,
}) => {
  // The admin sees every project, so the page is opened as an engineer of
  // the visible project only.
  const context = await browser.newContext({ storageState: AUTH_FILE });
  try {
    const page = await context.newPage();
    const impersonate = await page.request.post(
      "/api/auth/admin/impersonate-user",
      { data: { userId: outsiderId }, headers: { origin: baseURL ?? "" } }
    );
    expect(impersonate.ok()).toBe(true);

    // Their own project's run opens.
    await page.goto(runPath());
    await expect(
      page.getByRole("heading", { level: 1, name: DESCRIPTION })
    ).toBeVisible();

    // A run of a project they can't see, under an environment they can.
    await page.goto(`/en${runHref(`/${KEY}/${envSlug}`, hiddenRunId)}`);
    await expect(
      page.getByRole("heading", { name: "Page not found" })
    ).toBeVisible();
    await expect(page.getByText(HIDDEN_DESCRIPTION)).toHaveCount(0);

    // An unknown id and a malformed one are the same page.
    for (const id of ["0197f3a0-1b2c-7def-8000-0000000000ff", "not-a-run"]) {
      await page.goto(`/en${runHref(`/${KEY}/${envSlug}`, id)}`);
      await expect(
        page.getByRole("heading", { name: "Page not found" })
      ).toBeVisible();
    }
  } finally {
    await context.close();
  }
});

test("a running run opens its page from the header indicator and Home", async ({
  page,
}) => {
  const running = `Backup database live ${RUN}`;
  const [row] = await (sql as NonNullable<typeof sql>)<{ id: string }[]>`
    insert into runs (environment_id, description, status, kind, output, run_at)
    values (${envId}, ${running}, 'started', 'backup', '', now())
    returning id`;
  const id = row?.id ?? "";
  const href = `/en${runHref(`/${KEY}/${envSlug}`, id)}`;
  try {
    await page.goto("/en");
    // Home's running rail.
    const railLink = page.getByRole("link", { name: new RegExp(running) });
    await expect(railLink).toHaveAttribute("href", href);
    await railLink.click();
    await expect(page).toHaveURL(new RegExp(`${href}$`));
    await expect(
      page.getByRole("heading", { level: 1, name: running })
    ).toBeVisible();

    // The header's active-runs indicator, from another page.
    await page.goto(`/en/${KEY}/${envSlug}/history`);
    await page.getByRole("button", { name: /running task/ }).click();
    const item = page
      .locator('[data-slot="popover-content"]')
      .getByRole("link", { name: new RegExp(running) });
    await expect(item).toHaveAttribute("href", href);
    await item.click();
    await expect(page).toHaveURL(new RegExp(`${href}$`));
    // The popover closed behind it; no run dialog opened.
    await expect(page.getByRole("dialog")).toHaveCount(0);
  } finally {
    // A started run left behind would show in other specs' indicators.
    await (sql as NonNullable<typeof sql>)`delete from runs where id = ${id}`;
  }
});

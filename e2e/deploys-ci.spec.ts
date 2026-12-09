import { expect, type Page, test } from "@playwright/test";
import postgres from "postgres";
import { AUTH_FILE } from "./support";
import {
  type StubPipeline,
  startWoodpeckerStub,
  type WoodpeckerStub,
} from "./woodpecker-stub";

test.use({ storageState: AUTH_FILE });
// One stub whose pipelines the restart changes, and which the last test
// stops: the tests run in order.
test.describe.configure({ mode: "serial" });

// The "In CI" group on a deploy target card (batch 16, spec D): the branch's
// pipelines that never became a registered build, read from a local
// Woodpecker stub, with Cancel and Restart for whoever runs deploys.

// Unique per run, so a reused server (E2E_REUSE_SERVER=1) takes a rerun.
const RUN = Math.random().toString(36).slice(2, 6);
const KEY = `CI${RUN.replace(/[0-9]/g, "X").toUpperCase()}`;
const COMPONENT = `heron-${RUN}`;
const REPO_ID = 41;
const PIPELINE_URL = (n: number) =>
  `https://ci.example.test/repos/${REPO_ID}/pipeline/${n}`;
const REGISTERED_SHA = "a".repeat(40);
const REGISTERED_TAG = `main-${"a".repeat(7)}`;
const OBSERVER_EMAIL = `observer-${RUN}@example.com`;

let stub: WoodpeckerStub;
let sql: ReturnType<typeof postgres> | undefined;
let envSlug = "";
let envId = "";
let observerId = "";

const nowS = () => Math.floor(Date.now() / 1000);

function pipelines(): StubPipeline[] {
  const now = nowS();
  return [
    {
      number: 12,
      status: "running",
      commit: "c".repeat(40),
      message: "Add the export button\n\nLonger body.",
      author: "builder",
      created: now - 120,
      started: now - 90,
      workflows: [
        {
          id: 120,
          name: "build",
          state: "running",
          children: [
            {
              id: 121,
              pid: 1,
              name: "clone",
              state: "success",
              exit_code: 0,
            },
            {
              id: 122,
              pid: 2,
              name: "compile",
              state: "running",
              exit_code: 0,
            },
          ],
        },
      ],
    },
    {
      number: 11,
      status: "failure",
      commit: "b".repeat(40),
      message: "Fix the date filter",
      author: "builder",
      created: now - 900,
      started: now - 890,
      finished: now - 800,
      workflows: [
        {
          id: 110,
          name: "build",
          state: "failure",
          children: [
            {
              id: 111,
              pid: 1,
              name: "build",
              state: "failure",
              exit_code: 2,
            },
          ],
        },
      ],
    },
    {
      number: 10,
      status: "success",
      commit: REGISTERED_SHA,
      message: "Registered change",
      author: "builder",
      created: now - 3600,
      started: now - 3590,
      finished: now - 3500,
    },
  ];
}

test.beforeAll(async ({ request }) => {
  stub = await startWoodpeckerStub([]);
  stub.setPipelines(REPO_ID, pipelines());

  const project = await request.post("/api/project-catalog/add-project", {
    data: { data: { name: `E2E Deploys CI ${RUN}`, key: KEY } },
  });
  expect(project.ok()).toBe(true);
  const projectId = ((await project.json()) as { data: { id: string } }).data
    .id;
  const server = await request.post("/api/servers/create-server", {
    data: {
      data: {
        name: `E2E deploys CI server ${RUN}`,
        host: "192.0.2.31",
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
        host: "192.0.2.31:8080",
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
  envSlug = body.data.slug;
  envId = body.data.id;

  const db = postgres(process.env.DATABASE_URL ?? "", {
    max: 1,
    onnotice: () => {},
  });
  sql = db;
  // CI connections come from the installer (no UI creates one): insert the
  // row, then give it the stub's URL and a token through the admin API,
  // which encrypts the token.
  const [conn] = await db<{ id: string }[]>`
    insert into ci_connections (name, provider, forge, base_url)
    values (${`E2E CI ${RUN}`}, 'woodpecker', 'bitbucket', ${stub.baseUrl})
    returning id`;
  const patched = await request.patch(`/api/ci-connections/${conn?.id}`, {
    data: { baseUrl: stub.baseUrl, apiToken: "e2e-woodpecker-token" },
  });
  expect(patched.ok()).toBe(true);
  await db`
    insert into app_components
      (component_key, ci_connection_id, ci_repo_id, repo_full_name, bundle_image, notify_secret)
    values
      (${COMPONENT}, ${conn?.id ?? ""}, ${String(REPO_ID)}, ${`acme/${COMPONENT}`},
       ${`${COMPONENT}-deploy`}, 'e2e-not-a-secret')`;
  await db`
    insert into deploy_targets
      (environment_id, component_key, server_id, source_branch, kind, deploy_dir, services)
    values
      (${envId}, ${COMPONENT}, ${serverId}, 'main', 'compose', '/srv/heron', ${["web"]})`;
  // Pipeline #10 became this build; its stored URL gives the CI links.
  await db`
    insert into builds
      (component_key, branch, tag, commit_sha, pipeline_url, commit_message, received_at)
    values
      (${COMPONENT}, 'main', ${REGISTERED_TAG}, ${REGISTERED_SHA}, ${PIPELINE_URL(10)},
       'Registered change', ${new Date(Date.now() - 55 * 60_000)})`;
  // An observer: deploy:view on every project, no deploy:run.
  const [observer] = await db<{ id: string }[]>`
    insert into users (id, name, email, email_verified, role)
    values (gen_random_uuid(), ${`Observer ${RUN}`}, ${OBSERVER_EMAIL}, true, 'observer')
    returning id`;
  observerId = observer?.id ?? "";
});

test.afterAll(async () => {
  await stub?.close();
  if (!sql) return;
  try {
    if (observerId) await sql`delete from users where id = ${observerId}`;
    if (envId) await sql`delete from environments where id = ${envId}`;
    await sql`delete from app_components where component_key = ${COMPONENT}`;
    await sql`delete from ci_connections where name = ${`E2E CI ${RUN}`}`;
  } finally {
    await sql.end();
  }
});

const deploysUrl = () => `/en/${KEY}/${envSlug}/deploys`;
const inCi = (page: Page) => page.getByRole("region", { name: "In CI" });
const pipelineRow = (page: Page, number: number) =>
  inCi(page).locator(`[data-slot="ci-pipeline-row"][data-number="${number}"]`);

test("lists the unregistered pipelines with their state, not the registered one", async ({
  page,
}) => {
  await page.goto(deploysUrl());
  const rows = inCi(page).locator('[data-slot="ci-pipeline-row"]');
  await expect(rows).toHaveCount(2);
  // Newest first.
  await expect(rows.nth(0)).toHaveAttribute("data-number", "12");
  await expect(rows.nth(1)).toHaveAttribute("data-number", "11");

  const running = pipelineRow(page, 12);
  await expect(running).toContainText("Building");
  await expect(running).toContainText("compile");
  await expect(running).toContainText("#12");
  await expect(running).toContainText("Add the export button");
  await expect(running).not.toContainText("Longer body");
  await expect(running).toContainText("ccccccc");
  await expect(running).toContainText("builder");

  const failed = pipelineRow(page, 11);
  await expect(failed).toContainText("Failed");
  await expect(failed).toContainText("build (exit 2)");
  await expect(pipelineRow(page, 10)).toHaveCount(0);

  // The ⋯ menu offers what the state allows, plus the Woodpecker link.
  await running
    .getByRole("button", { name: "Actions for pipeline #12" })
    .click();
  let menu = page.getByRole("menu");
  await expect(menu.getByRole("menuitem", { name: "Cancel" })).toBeVisible();
  await expect(menu.getByRole("menuitem", { name: "Restart" })).toHaveCount(0);
  await expect(
    menu.getByRole("menuitem", { name: /Open in Woodpecker/ })
  ).toHaveAttribute("href", PIPELINE_URL(12));
  await page.keyboard.press("Escape");
  await expect(page.getByRole("menu")).toHaveCount(0);
  await failed
    .getByRole("button", { name: "Actions for pipeline #11" })
    .click();
  menu = page.getByRole("menu");
  await expect(menu.getByRole("menuitem", { name: "Restart" })).toBeVisible();
  await expect(menu.getByRole("menuitem", { name: "Cancel" })).toHaveCount(0);
  await page.keyboard.press("Escape");
  await expect(page.getByRole("menu")).toHaveCount(0);

  // A row opens its pipeline through the URL (the sheet reads `ci`).
  await failed.getByRole("button", { name: "Show pipeline #11" }).click();
  await expect(page).toHaveURL(/[?&]ci=[0-9a-f-]{36}%3A11(&|$)/);
});

test("a viewer sees the pipelines without Cancel or Restart", async ({
  browser,
  baseURL,
}) => {
  const context = await browser.newContext({ storageState: AUTH_FILE });
  try {
    const page = await context.newPage();
    const impersonate = await page.request.post(
      "/api/auth/admin/impersonate-user",
      { data: { userId: observerId }, headers: { origin: baseURL ?? "" } }
    );
    expect(impersonate.ok()).toBe(true);
    await page.goto(deploysUrl());
    for (const number of [12, 11]) {
      const row = pipelineRow(page, number);
      await expect(row).toBeVisible();
      await row
        .getByRole("button", { name: `Actions for pipeline #${number}` })
        .click();
      const menu = page.getByRole("menu");
      await expect(
        menu.getByRole("menuitem", { name: /Open in Woodpecker/ })
      ).toBeVisible();
      await expect(menu.getByRole("menuitem", { name: "Cancel" })).toHaveCount(
        0
      );
      await expect(menu.getByRole("menuitem", { name: "Restart" })).toHaveCount(
        0
      );
      await page.keyboard.press("Escape");
      await expect(page.getByRole("menu")).toHaveCount(0);
    }
  } finally {
    await context.close();
  }
});

test("restart a failed pipeline, then cancel the new run", async ({ page }) => {
  await page.goto(deploysUrl());
  await pipelineRow(page, 11)
    .getByRole("button", { name: "Actions for pipeline #11" })
    .click();
  await page.getByRole("menuitem", { name: "Restart" }).click();
  await expect(page.getByText("Build #11 restarted as #13")).toBeVisible();
  const restarted = pipelineRow(page, 13);
  await expect(restarted).toContainText("Building");
  expect(stub.calls).toContain(`POST /api/repos/${REPO_ID}/pipelines/11`);

  // Cancel stops the new run.
  await restarted
    .getByRole("button", { name: "Actions for pipeline #13" })
    .click();
  await page.getByRole("menuitem", { name: "Cancel" }).click();
  await expect(page.getByText("Build #13 canceled")).toBeVisible();
  await expect(restarted).toContainText("Canceled");
});

test("CI down: the card says so and the build timeline still shows", async ({
  page,
}) => {
  await stub.close();
  await page.goto(deploysUrl());
  await expect(inCi(page)).toContainText("CI is unreachable");
  await expect(inCi(page).locator('[data-slot="ci-pipeline-row"]')).toHaveCount(
    0
  );
  await expect(
    page
      .locator('[data-slot="timeline-row"]')
      .filter({ hasText: "Registered change" })
  ).toBeVisible();
});

import { expect, type Page, test } from "@playwright/test";
import postgres from "postgres";
import { AUTH_FILE } from "./support";

test.use({ storageState: AUTH_FILE });

// Project > Sources: the default branch is picked from the repository's
// branches. The branch list endpoint is stubbed; no forge is contacted.

// Unique per run, so a reused server (E2E_REUSE_SERVER=1) takes a rerun.
const RUN = Math.random().toString(36).slice(2, 6);
const KEY = `BC${RUN.replace(/[0-9]/g, "X").toUpperCase()}`;
const COMPONENT = `acme-web-${RUN}`;

let sql: ReturnType<typeof postgres> | undefined;
let sourcesPath = "";

test.beforeAll(async ({ request }) => {
  const project = await request.post("/api/project-catalog/add-project", {
    data: { data: { name: "Branch picker", key: KEY } },
  });
  expect(project.ok()).toBe(true);
  const projectId = ((await project.json()) as { data: { id: string } }).data
    .id;

  const db = postgres(process.env.DATABASE_URL ?? "", {
    max: 1,
    onnotice: () => {},
  });
  sql = db;
  // CI connections come from the installer (no UI creates one).
  const [conn] = await db<{ id: string }[]>`
    insert into ci_connections (name, provider, forge, base_url)
    values (${`E2E branches ${RUN}`}, 'woodpecker', 'bitbucket', 'https://ci.example.test')
    returning id`;
  await db`
    insert into app_components
      (component_key, ci_connection_id, ci_repo_id, repo_full_name, bundle_image, notify_secret)
    values
      (${COMPONENT}, ${conn?.id ?? ""}, '51', ${`acme/${COMPONENT}`},
       ${`${COMPONENT}-deploy`}, 'e2e-not-a-secret')`;
  const added = await request.post("/api/project-sources/add-project-source", {
    data: { input: { projectId, componentKey: COMPONENT } },
  });
  expect(added.ok()).toBe(true);
  sourcesPath = `/en/${KEY}/settings?tab=sources`;
});

test.afterAll(async () => {
  // The rows stay: the e2e database is reset per run, and the names are unique.
  await sql?.end();
});

const branchesRoute = "**/api/ci-connections/*/branches*";

async function openSources(page: Page) {
  await page.goto(sourcesPath);
  await expect(page.getByText(`acme/${COMPONENT}`)).toBeVisible();
}

test("pick a default branch from the repository's branches", async ({
  page,
}) => {
  await page.route(branchesRoute, (route) =>
    route.fulfill({
      json: { branches: ["main", "development", "feature/acme"] },
    })
  );
  await openSources(page);
  await page.locator('[data-slot="combobox-trigger"]').first().click();
  await page.getByPlaceholder("Search branches").fill("feat");
  const items = page.locator('[data-slot="combobox-item"]');
  await expect(items).toHaveCount(1);
  await items.first().click();
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect(page.getByText("Default branch saved")).toBeVisible();

  await page.reload();
  await expect(
    page.locator('[data-slot="combobox-trigger"]').first()
  ).toHaveText("feature/acme");
});

test("an unavailable branch list falls back to a text input", async ({
  page,
}) => {
  await page.route(branchesRoute, (route) =>
    route.fulfill({ status: 409, json: { code: "branchListUnavailable" } })
  );
  await openSources(page);
  await page.locator('[data-slot="combobox-trigger"]').first().click();
  await expect(
    page.getByText("Branch list unavailable — the name is not checked")
  ).toBeVisible();
  await expect(
    page.getByRole("textbox", { name: "Default branch" })
  ).toBeVisible();
});

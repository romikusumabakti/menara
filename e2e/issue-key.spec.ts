import { expect, test } from "@playwright/test";
import postgres from "postgres";
import { AUTH_FILE } from "./support";

test.use({ storageState: AUTH_FILE });

// /issues/key/<KEY> opens the issue a Menara key or a mirrored Jira key names.

const KEY = `K${Date.now().toString(36).slice(-5).toUpperCase()}`;
const JIRA_KEY = `BETA${Date.now().toString(36).slice(-3).toUpperCase()}-7`;

test.beforeAll(async ({ browser, baseURL }) => {
  const context = await browser.newContext({
    baseURL,
    storageState: AUTH_FILE,
  });
  try {
    const project = await context.request.post(
      "/api/project-catalog/add-project",
      { data: { data: { name: `E2E ${KEY}`, key: KEY } } }
    );
    expect(project.ok()).toBe(true);
    const projectId = ((await project.json()) as { data: { id: string } }).data
      .id;
    const issue = await context.request.post("/api/issues/create-issue", {
      data: { data: { projectId, title: "Key target" } },
    });
    expect(issue.ok()).toBe(true);
  } finally {
    await context.close();
  }
  const sql = postgres(process.env.DATABASE_URL ?? "", { max: 1 });
  try {
    await sql`update issues set jira_key = ${JIRA_KEY}, jira_synced_at = now()
      where project_id = (select id from projects where key = ${KEY}) and number = 1`;
  } finally {
    await sql.end();
  }
});

test("a Menara key opens its issue", async ({ page }) => {
  await page.goto(`/en/issues/key/${KEY.toLowerCase()}-1`);
  await expect(page).toHaveURL(new RegExp(`/en/${KEY}/issues/1$`));
  await expect(
    page.getByRole("heading", { level: 1, name: `${KEY}-1` })
  ).toBeVisible();
});

test("a mirrored Jira key opens its issue", async ({ page }) => {
  await page.goto(`/en/issues/key/${JIRA_KEY}`);
  await expect(page).toHaveURL(new RegExp(`/en/${KEY}/issues/1$`));
});

test("an unknown key shows the not-found page", async ({ page }) => {
  await page.goto("/en/issues/key/NOPE-1");
  await expect(page).toHaveURL(/\/en\/issues\/key\/NOPE-1$/);
  await expect(page.getByText("Key target")).toHaveCount(0);
  await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
});

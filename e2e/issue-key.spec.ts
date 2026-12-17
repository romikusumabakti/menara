import { expect, test } from "@playwright/test";
import postgres from "postgres";
import { AUTH_FILE } from "./support";

test.use({ storageState: AUTH_FILE });

// /issues/key/<KEY> opens the issue a Menara key or a mirrored Jira key names.

const KEY = `K${Date.now().toString(36).slice(-5).toUpperCase()}`;
const JIRA_KEY = `BETA${Date.now().toString(36).slice(-3).toUpperCase()}-7`;

// The issue's key is the breadcrumb's current page; the h1 is its title (an
// input for a writer, so its value is read, not its text).
const currentCrumb = (page: import("@playwright/test").Page) =>
  page.locator('nav[aria-label="Breadcrumb"] span[aria-current="page"]');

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
    // Number 2 stays Menara-only (no Jira key).
    const own = await context.request.post("/api/issues/create-issue", {
      data: { data: { projectId, title: "Menara-only target" } },
    });
    expect(own.ok()).toBe(true);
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

test("a Menara key opens its issue, shown by its Jira key when mirrored", async ({
  page,
}) => {
  await page.goto(`/en/issues/key/${KEY.toLowerCase()}-1`);
  await expect(page).toHaveURL(new RegExp(`/en/${KEY}/issues/1$`));
  await expect(currentCrumb(page)).toHaveText(JIRA_KEY);
  await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
  await expect(page.getByLabel("Title")).toHaveValue("Key target");
});

test("a Menara key of an unmirrored issue shows that key", async ({ page }) => {
  await page.goto(`/en/issues/key/${KEY}-2`);
  await expect(page).toHaveURL(new RegExp(`/en/${KEY}/issues/2$`));
  await expect(currentCrumb(page)).toHaveText(`${KEY}-2`);
  await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
  await expect(page.getByLabel("Title")).toHaveValue("Menara-only target");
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

test("a key in a comment links to its issue; other tokens stay text", async ({
  page,
}) => {
  const sql = postgres(process.env.DATABASE_URL ?? "", { max: 1 });
  let issueId = "";
  try {
    const [row] =
      await sql`select i.id from issues i join projects p on p.id = i.project_id
      where p.key = ${KEY} and i.number = 1`;
    issueId = row?.id;
  } finally {
    await sql.end();
  }
  const added = await page.request.post("/api/issues/add-comment", {
    data: { issueId, body: `Same as ${KEY}-1, saved as UTF-8.` },
  });
  expect(added.ok()).toBe(true);
  await page.goto(`/en/${KEY}/issues/1`);
  const link = page.getByRole("link", { name: `${KEY}-1`, exact: true });
  await expect(link).toHaveAttribute("href", `/en/issues/key/${KEY}-1`);
  await expect(page.getByRole("link", { name: "UTF-8" })).toHaveCount(0);
});

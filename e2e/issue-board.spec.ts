import { expect, test } from "@playwright/test";
import { AUTH_FILE } from "./support";

test.use({ storageState: AUTH_FILE, viewport: { width: 1440, height: 900 } });

// A card dragged to another status column takes that status, and keeps it.

const KEY = `D${Date.now().toString(36).slice(-5).toUpperCase()}`;
const TITLE = `Drag me ${KEY}`;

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
      data: { data: { projectId, title: TITLE } },
    });
    expect(issue.ok()).toBe(true);
  } finally {
    await context.close();
  }
});

test("drags a card to another column and keeps it there after reload", async ({
  page,
}) => {
  const openBoard = () =>
    page.getByRole("button", { name: "Board" }).click();
  await page.goto(`/en/${KEY}/issues`);
  await openBoard();
  const column = (status: string) =>
    page.locator(`[data-board-column="${status}"]`);
  const card = page.locator("[data-board-card]", { hasText: TITLE });
  await expect(
    column("open").locator("[data-board-card]", { hasText: TITLE })
  ).toBeVisible();

  await card.dragTo(column("in_progress"));
  await expect(
    column("in_progress").locator("[data-board-card]", { hasText: TITLE })
  ).toBeVisible();

  await page.reload();
  await openBoard();
  await expect(
    column("in_progress").locator("[data-board-card]", { hasText: TITLE })
  ).toBeVisible();
});

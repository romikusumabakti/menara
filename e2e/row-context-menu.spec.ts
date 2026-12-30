import { expect, type Page, test } from "@playwright/test";
import { ADMIN, AUTH_FILE } from "./support";

test.use({ storageState: AUTH_FILE, viewport: { width: 1536, height: 743 } });

// A right-click on a row offers what its ⋯ menu does. The parts a DOM emulator
// cannot show: where the menus open, and the browser's own menu left alone.

const KEY = `R${Date.now().toString(36).slice(-5).toUpperCase()}`;
const TITLE = `Right-click me ${KEY}`;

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

const row = (page: Page) =>
  page.getByRole("row").filter({ hasText: TITLE }).first();

/** Records, on `window`, whether each right-click kept the browser's menu. */
async function watchNativeMenu(page: Page) {
  await page.evaluate(() => {
    const seen: boolean[] = [];
    Object.assign(window, { nativeMenus: seen });
    // Read once every listener has run.
    window.addEventListener(
      "contextmenu",
      (event) => setTimeout(() => seen.push(!event.defaultPrevented)),
      true
    );
  });
  return () =>
    page.evaluate(
      () => (window as unknown as { nativeMenus: boolean[] }).nativeMenus
    );
}

test("a right-click on an issue row opens its menu at the pointer and sets the status", async ({
  page,
}) => {
  await page.goto(`/en/${KEY}/issues?view=list`);
  await expect(row(page)).toBeVisible();
  const box = await row(page).boundingBox();
  if (!box) throw new Error("row has no box");
  const at = { x: Math.round(box.width / 2), y: Math.round(box.height / 2) };
  await row(page).click({ button: "right", position: at });

  const menu = page.getByRole("menu").first();
  await expect(menu).toBeVisible();
  const opened = await menu.boundingBox();
  expect(Math.abs((opened?.x ?? 0) - (box.x + at.x))).toBeLessThan(12);
  await expect(
    menu.getByRole("menuitem", { name: "Open in new tab" })
  ).toHaveAttribute("href", new RegExp(`/${KEY}/issues/1$`));

  await menu.getByRole("menuitem", { name: "Status" }).click();
  await page.getByRole("menuitemradio", { name: "In progress" }).click();
  await expect(row(page)).toContainText("In progress");
});

test("selected text in a row keeps the browser's own menu", async ({
  page,
}) => {
  await page.goto(`/en/${KEY}/issues?view=list`);
  const title = row(page).getByText(TITLE).first();
  await expect(title).toBeVisible();
  const nativeMenus = await watchNativeMenu(page);
  await title.evaluate((el) => window.getSelection()?.selectAllChildren(el));
  await title.click({ button: "right" });
  await expect.poll(nativeMenus).toEqual([true]);
  await expect(page.getByRole("menu")).toHaveCount(0);
});

test("a board card's ⋯ menu opens at its button, its right-click menu at the pointer", async ({
  page,
}) => {
  await page.goto(`/en/${KEY}/issues?view=board`);
  const card = page.locator("[data-board-card]").filter({ hasText: TITLE });
  await card.hover();
  const button = card.getByRole("button", { name: /issue actions/i });
  await button.click();
  const menu = page.getByRole("menu").first();
  await expect(menu).toBeVisible();
  const buttonBox = await button.boundingBox();
  const menuBox = await menu.boundingBox();
  if (!buttonBox || !menuBox) throw new Error("no box");
  expect(
    Math.abs(menuBox.x + menuBox.width - (buttonBox.x + buttonBox.width))
  ).toBeLessThan(12);
  await page.keyboard.press("Escape");
  await expect(menu).toHaveCount(0);

  await card.click({ button: "right", position: { x: 20, y: 50 } });
  await expect(page.getByRole("menuitem", { name: "Move to" })).toBeVisible();
  const cardBox = await card.boundingBox();
  const opened = await page.getByRole("menu").first().boundingBox();
  expect(Math.abs((opened?.x ?? 0) - ((cardBox?.x ?? 0) + 20))).toBeLessThan(
    12
  );
});

test("a row's ⋯ menu takes a press, drag and release", async ({ page }) => {
  await page.goto("/en/admin/users");
  const admin = page.getByRole("row").filter({ hasText: ADMIN.email });
  await admin.getByRole("button", { name: "Open menu" }).hover();
  await page.mouse.down();
  const item = page.getByRole("menuitem", { name: "Jira account" });
  await expect(item).toBeVisible();
  await item.hover();
  // Base UI takes a release for a plain click during the first 200 ms.
  await page.waitForTimeout(300);
  await page.mouse.up();
  await expect(page.getByRole("menu")).toHaveCount(0);
  await expect(page.getByRole("alertdialog")).toBeVisible();
});

test("a right-click outside closes the menu without the browser's", async ({
  page,
}) => {
  await page.goto(`/en/${KEY}/issues?view=list`);
  await expect(row(page)).toBeVisible();
  const nativeMenus = await watchNativeMenu(page);
  await row(page).click({ button: "right" });
  await expect(page.getByRole("menu")).toBeVisible();
  await page.mouse.click(700, 700, { button: "right" });
  await expect(page.getByRole("menu")).toHaveCount(0);
  expect(await nativeMenus()).toEqual([false, false]);
});

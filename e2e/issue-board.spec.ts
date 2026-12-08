import { expect, type Page, test } from "@playwright/test";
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
  const openBoard = () => page.getByRole("button", { name: "Board" }).click();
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

// A long Open column scrolls inside itself; the page and the other columns
// stay put, and a drag near a column's edge scrolls that column.

const LONG_KEY = `L${Date.now().toString(36).slice(-5).toUpperCase()}`;
const WIP_TITLE = `Under way ${LONG_KEY}`;

test.describe("long board", () => {
  test.beforeAll(async ({ browser, baseURL }) => {
    const context = await browser.newContext({
      baseURL,
      storageState: AUTH_FILE,
    });
    try {
      const project = await context.request.post(
        "/api/project-catalog/add-project",
        { data: { data: { name: `E2E ${LONG_KEY}`, key: LONG_KEY } } }
      );
      expect(project.ok()).toBe(true);
      const projectId = ((await project.json()) as { data: { id: string } })
        .data.id;
      const create = async (title: string) => {
        const res = await context.request.post("/api/issues/create-issue", {
          data: { data: { projectId, title } },
        });
        expect(res.ok()).toBe(true);
        return ((await res.json()) as { data: { id: string } }).data.id;
      };
      for (let i = 1; i <= 60; i++) {
        await create(`Open item ${String(i).padStart(2, "0")} ${LONG_KEY}`);
      }
      const wip = await create(WIP_TITLE);
      const moved = await context.request.post("/api/issues/set-issue-status", {
        data: { id: wip, status: "in_progress" },
      });
      expect(moved.ok()).toBe(true);
    } finally {
      await context.close();
    }
  });

  const column = (page: Page, status: string) =>
    page.locator(`[data-board-column="${status}"]`);

  test.beforeEach(async ({ page }) => {
    await page.goto(`/en/${LONG_KEY}/issues`);
    await page.getByRole("button", { name: "Board" }).click();
    await expect(column(page, "open").locator("[data-board-card]")).toHaveCount(
      60
    );
  });

  test("board columns scroll independently", async ({ page }) => {
    const open = column(page, "open");
    const wipCard = column(page, "in_progress")
      .locator("[data-board-card]")
      .first();
    const header = page.getByText("In progress", { exact: true }).first();
    const before = {
      card: (await wipCard.boundingBox())?.y,
      header: (await header.boundingBox())?.y,
    };

    const box = await open.boundingBox();
    if (!box) throw new Error("no open column");
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await page.mouse.wheel(0, 1500);
    await expect
      .poll(() => open.evaluate((el) => el.scrollTop))
      .toBeGreaterThan(0);

    expect((await wipCard.boundingBox())?.y).toBe(before.card);
    expect((await header.boundingBox())?.y).toBe(before.header);
  });

  test("the page itself does not scroll in board view", async ({ page }) => {
    const fits = await page.evaluate(() => {
      const root = document.scrollingElement;
      return root ? root.scrollHeight <= window.innerHeight + 1 : false;
    });
    expect(fits).toBe(true);
  });

  test("auto-scroll while dragging", async ({ page }) => {
    const open = column(page, "open");
    const card = open.locator("[data-board-card]").first();
    const from = await card.boundingBox();
    const box = await open.boundingBox();
    if (!from || !box) throw new Error("no card or column");
    expect(await open.evaluate((el) => el.scrollTop)).toBe(0);

    await page.mouse.move(from.x + 20, from.y + 10);
    await page.mouse.down();
    // Native drag starts after a few moves; then park near the bottom edge.
    await page.mouse.move(from.x + 30, from.y + 30, { steps: 5 });
    const x = box.x + box.width / 2;
    const y = box.y + box.height - 8;
    await page.mouse.move(x, y, { steps: 10 });
    // Keep nudging so each browser keeps firing dragover events.
    for (let i = 0; i < 20; i++) {
      await page.mouse.move(x + (i % 2), y, { steps: 1 });
      await page.waitForTimeout(50);
    }
    const scrolled = await open.evaluate((el) => el.scrollTop);
    await page.mouse.up();
    expect(scrolled).toBeGreaterThan(0);
  });

  test("the all-issues board scrolls per column too", async ({ page }) => {
    await page.goto("/en/issues?view=board");
    const open = column(page, "open");
    await expect(open.locator("[data-board-card]").first()).toBeVisible();
    // 60+ open cards overflow the Open column, not the page.
    expect(
      await open.evaluate((el) => el.scrollHeight > el.clientHeight + 100)
    ).toBe(true);
    const fits = await page.evaluate(() => {
      const root = document.scrollingElement;
      return root ? root.scrollHeight <= window.innerHeight + 1 : false;
    });
    expect(fits).toBe(true);
  });

  // Runs last: it moves a card out of Open.
  test("drop onto an empty column", async ({ page }) => {
    const resolved = column(page, "resolved");
    await expect(resolved.locator("[data-board-card]")).toHaveCount(0);
    const card = column(page, "open").locator("[data-board-card]").first();
    const title = (await card.locator("a").nth(1).textContent()) ?? "";
    await card.dragTo(resolved);
    await expect(
      resolved.locator("[data-board-card]", { hasText: title })
    ).toBeVisible();
  });
});

test("the Move to menu works by keyboard", async ({ page }) => {
  await page.goto(`/en/${KEY}/issues`);
  await page.getByRole("button", { name: "Board" }).click();
  const card = page.locator("[data-board-card]", { hasText: TITLE });
  await expect(card).toBeVisible();
  // The first test left it in In progress: the menu offers Open, Resolved,
  // Closed. Open keeps it on the default "Active" board (Resolved and Closed
  // drop out of it on the next refetch, and so would this project's only
  // card, the board with it).
  const target = "Open";

  // Into the card from its key link, then Tab to the menu button.
  await card.getByRole("link").first().focus();
  await page.keyboard.press("Tab");
  await expect(
    card.getByRole("button", { name: /issue actions/i })
  ).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(page.getByRole("menuitem", { name: "Move to" })).toBeFocused();
  await page.keyboard.press("ArrowRight");
  await expect(
    page.getByRole("menuitem", { name: "Open", exact: true })
  ).toBeFocused();
  await page.keyboard.press("ArrowDown");
  await expect(
    page.getByRole("menuitem", { name: "Resolved", exact: true })
  ).toBeFocused();
  await page.keyboard.press("ArrowUp");
  await expect(
    page.getByRole("menuitem", { name: target, exact: true })
  ).toBeFocused();
  await page.keyboard.press("Enter");

  await expect(
    page
      .locator('[data-board-column="open"]')
      .locator("[data-board-card]", { hasText: TITLE })
  ).toBeVisible();
  await expect(page.locator("[data-board-live]")).toHaveText(
    `Moved to ${target}`
  );
});

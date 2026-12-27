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
  const openBoard = () => page.getByRole("radio", { name: "Board" }).click();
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
// stay put, and a drag near a column's edge scrolls that column. Each column
// loads 50 cards at a time and counts from the server; Resolved and Closed
// start collapsed.

const LONG_KEY = `L${Date.now().toString(36).slice(-5).toUpperCase()}`;
const WIP_TITLE = `Under way ${LONG_KEY}`;
const OPEN_COUNT = 120;
const WIP_COUNT = 55;

test.describe("long board", () => {
  test.beforeAll(async ({ browser, baseURL }) => {
    test.setTimeout(180_000);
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
      const create = async (title: string, status?: string) => {
        const res = await context.request.post("/api/issues/create-issue", {
          data: { data: { projectId, title } },
        });
        expect(res.ok()).toBe(true);
        const id = ((await res.json()) as { data: { id: string } }).data.id;
        if (status) {
          const moved = await context.request.post(
            "/api/issues/set-issue-status",
            { data: { id, status } }
          );
          expect(moved.ok()).toBe(true);
        }
      };
      // Oldest first: the column lists the most recently updated on top.
      for (let i = 1; i <= WIP_COUNT - 1; i++) {
        await create(
          `Work item ${String(i).padStart(3, "0")} ${LONG_KEY}`,
          "in_progress"
        );
      }
      await create(WIP_TITLE, "in_progress");
      for (let i = 1; i <= OPEN_COUNT; i++) {
        await create(`Open item ${String(i).padStart(3, "0")} ${LONG_KEY}`);
      }
      await create(`Done item ${LONG_KEY}`, "resolved");
    } finally {
      await context.close();
    }
  });

  const column = (page: Page, status: string) =>
    page.locator(`[data-board-column="${status}"]`);
  const header = (page: Page, status: string) =>
    page.locator(`[data-board-header="${status}"]`);

  test.beforeEach(async ({ page }) => {
    await page.goto(`/en/${LONG_KEY}/issues`);
    await page.getByRole("radio", { name: "Board" }).click();
    await expect(
      column(page, "open").locator("[data-board-card]").first()
    ).toBeVisible();
  });

  test("each column renders only the cards in view and counts from the server", async ({
    page,
  }) => {
    for (const [status, total] of [
      ["open", OPEN_COUNT],
      ["in_progress", WIP_COUNT],
    ] as const) {
      // A page holds 50 cards; mounting them all made the view switch slow.
      expect(
        await column(page, status).locator("[data-board-card]").count()
      ).toBeLessThan(30);
      await expect(header(page, status)).toContainText(String(total));
    }
  });

  test("scrolling a column to its end loads the rest", async ({ page }) => {
    const open = column(page, "open");
    const oldest = open.locator("[data-board-card]", {
      hasText: `Open item 001 ${LONG_KEY}`,
    });
    // Each scroll to the bottom brings the next page into reach.
    await expect
      .poll(
        async () => {
          await open.evaluate((el) => {
            el.scrollTop = el.scrollHeight;
          });
          return oldest.count();
        },
        { timeout: 15_000 }
      )
      .toBe(1);
    await expect(oldest).toBeVisible();
    // Only the cards in view are rendered.
    expect(await open.locator("[data-board-card]").count()).toBeLessThan(
      OPEN_COUNT
    );
    await expect(header(page, "open")).toContainText(String(OPEN_COUNT));
  });

  test("Resolved and Closed start collapsed, and expanding is remembered", async ({
    page,
  }) => {
    const strip = page.locator('[data-board-collapsed="resolved"]');
    await expect(strip).toContainText("Resolved");
    await expect(strip).toContainText("1");
    await expect(page.locator('[data-board-collapsed="closed"]')).toBeVisible();
    await strip
      .getByRole("button", { name: "Expand Resolved (1)", exact: true })
      .click();
    await expect(
      column(page, "resolved").locator("[data-board-card]", {
        hasText: `Done item ${LONG_KEY}`,
      })
    ).toBeVisible();

    await page.reload();
    await expect(
      column(page, "resolved").locator("[data-board-card]", {
        hasText: `Done item ${LONG_KEY}`,
      })
    ).toBeVisible();
    await expect(page.locator('[data-board-collapsed="resolved"]')).toHaveCount(
      0
    );
    await expect(page.locator('[data-board-collapsed="closed"]')).toBeVisible();
  });

  test("board columns scroll independently", async ({ page }) => {
    const open = column(page, "open");
    const wipCard = column(page, "in_progress")
      .locator("[data-board-card]")
      .first();
    const wipHeader = header(page, "in_progress");
    const before = {
      card: (await wipCard.boundingBox())?.y,
      header: (await wipHeader.boundingBox())?.y,
    };

    const box = await open.boundingBox();
    if (!box) throw new Error("no open column");
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await page.mouse.wheel(0, 1500);
    await expect
      .poll(() => open.evaluate((el) => el.scrollTop))
      .toBeGreaterThan(0);

    expect((await wipCard.boundingBox())?.y).toBe(before.card);
    expect((await wipHeader.boundingBox())?.y).toBe(before.header);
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
    // 120+ open issues overflow the Open column, not the page.
    expect(
      await open.evaluate((el) => el.scrollHeight > el.clientHeight + 100)
    ).toBe(true);
    const fits = await page.evaluate(() => {
      const root = document.scrollingElement;
      return root ? root.scrollHeight <= window.innerHeight + 1 : false;
    });
    expect(fits).toBe(true);
  });

  // The next two run last: they move cards out of Open.
  test("a drag into a column with unloaded pages moves both counts and the card once", async ({
    page,
  }) => {
    const title = `Open item ${String(OPEN_COUNT).padStart(3, "0")} ${LONG_KEY}`;
    const card = column(page, "open").locator("[data-board-card]", {
      hasText: title,
    });
    const inProgress = column(page, "in_progress");
    const moved = inProgress.locator("[data-board-card]", { hasText: title });
    await card.dragTo(inProgress);
    await expect(header(page, "open")).toContainText(String(OPEN_COUNT - 1));
    await expect(header(page, "in_progress")).toContainText(
      String(WIP_COUNT + 1)
    );
    await expect(moved).toHaveCount(1);
    // Once the server has it and the rest of the column is loaded, it is
    // still there exactly once.
    await expect
      .poll(
        async () => {
          await inProgress.evaluate((el) => {
            el.scrollTop = el.scrollHeight;
          });
          return inProgress
            .locator("[data-board-card]", {
              hasText: `Work item 001 ${LONG_KEY}`,
            })
            .count();
        },
        { timeout: 15_000 }
      )
      .toBe(1);
    await inProgress.evaluate((el) => {
      el.scrollTop = 0;
    });
    await expect(moved).toHaveCount(1);
    await expect(header(page, "in_progress")).toContainText(
      String(WIP_COUNT + 1)
    );
  });

  test("drop onto a collapsed column", async ({ page }) => {
    const card = column(page, "open").locator("[data-board-card]").first();
    const title = (await card.locator("a").nth(1).textContent()) ?? "";
    const closed = column(page, "closed");
    await expect(page.locator('[data-board-collapsed="closed"]')).toContainText(
      "0"
    );
    await card.dragTo(closed);
    await expect(page.locator('[data-board-collapsed="closed"]')).toContainText(
      "1"
    );
    await page
      .getByRole("button", { name: "Expand Closed (1)", exact: true })
      .click();
    await expect(
      column(page, "closed").locator("[data-board-card]", { hasText: title })
    ).toBeVisible();
  });
});

test("the Move to menu works by keyboard", async ({ page }) => {
  await page.goto(`/en/${KEY}/issues`);
  await page.getByRole("radio", { name: "Board" }).click();
  const card = page.locator("[data-board-card]", { hasText: TITLE });
  await expect(card).toBeVisible();
  // The first test left it in In progress: the menu offers Open, Resolved,
  // Closed. Open keeps it in a column that starts expanded.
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

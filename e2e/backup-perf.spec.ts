import { expect, type Page, test } from "@playwright/test";
import { AUTH_FILE, seedDatabaseEnvironment } from "./support";

test.use({ storageState: AUTH_FILE });

// A long backup list (412 files, as on a real instance) must not freeze the
// app when the Backup tab opens or when the user leaves it. The lists are
// stubbed at the API, as in databases.spec.ts. Long tasks (main-thread work
// over 50 ms) are only reported by Chromium, so the timing assertions run
// there; the functional checks run in every browser.

const BACKUPS = 412;
/** The longest main-thread task allowed while the tab opens or closes. */
const MAX_LONG_TASK_MS = 200;

type LongTasks = { longest: number; total: number; count: number };

declare global {
  interface Window {
    __longTasks?: number[];
  }
}

async function stub(page: Page, { delayMs = 0 }: { delayMs?: number } = {}) {
  const author = { id: "u1", name: "Demo Admin", image: null };
  const now = Date.now();
  const hour = 36e5;
  const backups = Array.from({ length: BACKUPS }, (_, i) => ({
    name: `app_${String(i).padStart(4, "0")}.sql.gz`,
    size: 400_000_000 + i,
    modifiedAt: new Date(now - (i + 1) * hour).toISOString(),
    note: i % 5 === 0 ? `nightly snapshot ${i}` : null,
    createdBy: i % 3 === 0 ? null : author,
    recorded: i % 3 !== 0,
  }));
  await page.route("**/api/backups/get-backup-list**", async (route) => {
    if (delayMs > 0) await new Promise((r) => setTimeout(r, delayMs));
    await route.fulfill({ json: { success: true, data: backups } });
  });
  await page.route("**/api/databases/get-database-list**", (route) =>
    route.fulfill({
      json: {
        success: true,
        data: [
          {
            name: "app",
            isDefault: true,
            sizeBytes: 1024,
            hasPreviousCopy: false,
            hasUnrecordedPreviousCopy: false,
          },
        ],
        orphanedCopies: [],
      },
    })
  );
}

/** Collects every long task from the first script on, across client navigations. */
async function observeLongTasks(page: Page) {
  await page.addInitScript(() => {
    window.__longTasks = [];
    try {
      new PerformanceObserver((list) => {
        for (const entry of list.getEntries()) {
          window.__longTasks?.push(entry.duration);
        }
      }).observe({ type: "longtask", buffered: true });
    } catch {
      // No long-task timing in this browser.
    }
  });
}

/** Waits until the main thread has been idle, then drains the long tasks seen so far. */
async function takeLongTasks(page: Page): Promise<LongTasks> {
  await page.evaluate(
    () =>
      new Promise<void>((resolve) => {
        const idle = () =>
          requestIdleCallback(() => setTimeout(resolve, 100), {
            timeout: 3000,
          });
        requestAnimationFrame(() => requestAnimationFrame(idle));
      })
  );
  const tasks = await page.evaluate(() => window.__longTasks?.splice(0) ?? []);
  return {
    longest: Math.round(Math.max(0, ...tasks)),
    total: Math.round(tasks.reduce((sum, d) => sum + d, 0)),
    count: tasks.length,
  };
}

const sidebarLink = (page: Page, name: string) =>
  page
    .locator('[data-slot="sidebar"]')
    .getByRole("link", { name, exact: true })
    .first();

test("backup tab stays responsive with 412 backups", async ({
  page,
  browserName,
}, testInfo) => {
  const data = await seedDatabaseEnvironment(page);
  await stub(page);
  await observeLongTasks(page);
  await page.goto(`/en/${data.key}/${data.slug}`);
  await expect(sidebarLink(page, "Databases")).toBeVisible();
  await takeLongTasks(page);

  // Open: a client-side navigation to Databases, whose first tab is Backup.
  await sidebarLink(page, "Databases").click();
  await expect(page.locator('[data-slot="table-count"]')).toHaveText(
    `${BACKUPS} backups`
  );
  await expect(page.getByRole("tab", { name: "Backup" })).toHaveAttribute(
    "aria-selected",
    "true"
  );
  const open = await takeLongTasks(page);

  // Leave: back to the environment dashboard.
  await sidebarLink(page, "Dashboard").click();
  await expect(page).toHaveURL(new RegExp(`/${data.slug}$`));
  await expect(page.getByRole("table", { name: "Backups" })).toHaveCount(0);
  const leave = await takeLongTasks(page);

  testInfo.annotations.push({
    type: "perf",
    description: `${browserName} open ${JSON.stringify(open)} leave ${JSON.stringify(leave)}`,
  });
  if (browserName !== "chromium") return;
  expect(open.longest).toBeLessThan(MAX_LONG_TASK_MS);
  expect(leave.longest).toBeLessThan(MAX_LONG_TASK_MS);
});

test("a slow backup list shows the skeleton before the rows", async ({
  page,
}) => {
  const data = await seedDatabaseEnvironment(page);
  await stub(page, { delayMs: 1500 });
  await page.goto(`/en/${data.key}/${data.slug}`);
  await expect(sidebarLink(page, "Databases")).toBeVisible();

  await sidebarLink(page, "Databases").click();
  const card = page.locator('main [data-slot="card"]').first();
  await expect(card.locator('[data-slot="skeleton"]').first()).toBeVisible();
  await expect(page.locator('[data-slot="table-count"]')).toHaveCount(0);
  await expect(page.locator('[data-slot="table-count"]')).toHaveText(
    `${BACKUPS} backups`
  );
});

test("the page scrolls through every backup with only a window mounted", async ({
  page,
}) => {
  const data = await seedDatabaseEnvironment(page);
  await stub(page);
  await page.goto(`/en/${data.key}/${data.slug}/databases?tab=backup`);
  await expect(page.locator('[data-slot="table-count"]')).toHaveText(
    `${BACKUPS} backups`
  );
  const rows = page.locator("table tbody tr[aria-rowindex]");
  await expect(rows.first()).toContainText("app_0000.sql.gz");
  expect(await rows.count()).toBeLessThan(80);

  // The oldest backup is the last row; the footer follows the table.
  await page.locator("#main-content").evaluate((main) => {
    main.scrollTop = main.scrollHeight;
  });
  const last = page.getByRole("row").filter({ hasText: "app_0411.sql.gz" });
  await expect(last).toBeInViewport();
  await expect(page.locator("[data-backup-footer]")).toBeInViewport();
  expect(await rows.count()).toBeLessThan(80);

  // Halfway down, the row at the top of the screen is the one the scroll
  // position says, with no gap or overlap from the content above the table.
  await page.locator("#main-content").evaluate((main) => {
    main.scrollTop = main.scrollHeight / 2;
  });
  await expect(rows.first()).not.toContainText("app_0000.sql.gz");
  const gaps = await page.locator("table tbody").evaluate((body) => {
    const shown = [...body.querySelectorAll<HTMLElement>("tr[aria-rowindex]")];
    const out: number[] = [];
    for (let i = 1; i < shown.length; i++) {
      const prev = shown[i - 1]?.getBoundingClientRect();
      const next = shown[i]?.getBoundingClientRect();
      if (prev && next) out.push(Math.round(next.top - prev.bottom));
    }
    return out;
  });
  expect(gaps.every((gap) => gap === 0)).toBe(true);
  // And the screen shows rows, not the blank spacer standing in for them.
  const covered = await page.locator("#main-content").evaluate((main) => {
    const box = main.getBoundingClientRect();
    const probe = (y: number) =>
      document
        .elementFromPoint(box.left + box.width / 2, y)
        ?.closest("tr[aria-rowindex]") != null;
    return [box.top + 40, box.top + box.height / 2, box.bottom - 40].map(probe);
  });
  expect(covered).toEqual([true, true, true]);
});

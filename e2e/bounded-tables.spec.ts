import { expect, type Page, test } from "@playwright/test";
import {
  AUTH_FILE,
  expectNoPageScroll,
  seedDatabaseEnvironment,
} from "./support";

test.use({ storageState: AUTH_FILE });

// On a bounded page only the table's rows scroll: the page scroller
// (#main-content) stays put, and the header, tabs and toolbar stay in view.
// Lists are stubbed at the API, as in backup-perf.spec.ts.

const BACKUPS = 412;
const GiB = 1024 ** 3;

async function stubBackups(page: Page) {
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
  await page.route("**/api/backups/get-backup-list**", (route) =>
    route.fulfill({ json: { success: true, data: backups } })
  );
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

// The environment's database server reports its backup folder almost full, so
// the disk banner shows above the tabs.
async function lowDisk(page: Page) {
  await page.route(
    "**/api/environments/get-environment-by-id**",
    async (route) => {
      const response = await route.fetch();
      const body = await response.json();
      for (const service of body.data?.services ?? body.services ?? []) {
        if (service.role !== "db") continue;
        service.dbBackupPath = "/backups";
        service.server.disk = {
          checkedAt: new Date().toISOString(),
          status: "critical",
          mounts: [
            {
              mount: "/",
              paths: ["/backups"],
              totalBytes: 66 * GiB,
              freeBytes: 3 * GiB,
              checkedAt: new Date().toISOString(),
            },
          ],
        };
      }
      await route.fulfill({ response, json: body });
    }
  );
}

async function expectOnlyTableScrolls(page: Page) {
  await expect(page.locator('[data-slot="table-count"]')).toHaveText(
    new RegExp(`^${BACKUPS} backups · `)
  );
  await expect(
    page.getByRole("row").filter({ hasText: "app_0000.sql.gz" })
  ).toBeVisible();
  await expectNoPageScroll(page);

  const scroller = page.locator('[data-slot="table-container"]').first();
  await scroller.evaluate((el) => {
    el.scrollTop = el.scrollHeight;
  });
  await expect
    .poll(() => scroller.evaluate((el) => el.scrollTop))
    .toBeGreaterThan(0);
  await expect(
    page.getByRole("row").filter({ hasText: "app_0411.sql.gz" })
  ).toBeInViewport();
  expect(
    await page.locator("#main-content").evaluate((main) => main.scrollTop)
  ).toBe(0);
  // The tabs and the toolbar stay put while the rows scroll.
  await expect(page.getByRole("tab", { name: "Backup" })).toBeInViewport();
  await expect(page.locator('[data-slot="table-count"]')).toBeInViewport();
}

test("Backups tab: only the table scrolls", async ({ page }) => {
  const data = await seedDatabaseEnvironment(page);
  await stubBackups(page);
  await page.goto(`/en/${data.key}/${data.slug}/databases?tab=backup`);
  await expectOnlyTableScrolls(page);
});

test("Backups tab with the disk banner: only the table scrolls", async ({
  page,
}) => {
  const data = await seedDatabaseEnvironment(page);
  await stubBackups(page);
  await lowDisk(page);
  await page.goto(`/en/${data.key}/${data.slug}/databases?tab=backup`);
  await expect(page.locator("[data-disk-banner]")).toBeVisible();
  await expectOnlyTableScrolls(page);
});

test.describe("1280x600", () => {
  test.use({ viewport: { width: 1280, height: 600 } });

  test("Backups tab: only the table scrolls on a short window", async ({
    page,
  }) => {
    const data = await seedDatabaseEnvironment(page);
    await stubBackups(page);
    await page.goto(`/en/${data.key}/${data.slug}/databases?tab=backup`);
    await expectOnlyTableScrolls(page);
  });
});

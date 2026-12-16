import { expect, test } from "@playwright/test";
import { AUTH_FILE, seedDatabaseEnvironment } from "./support";

test.use({ storageState: AUTH_FILE, viewport: { width: 390, height: 844 } });

// Below the md breakpoint the bounded table layout gives way to the page
// scroll: a phone-height table region would leave only a few rows, so the
// table grows with its content and the page (#main-content) scrolls.

const BACKUPS = 60;
const VARIABLES = 40;

test("Backups tab: the page scrolls and the table grows", async ({ page }) => {
  const data = await seedDatabaseEnvironment(page);
  const now = Date.now();
  const backups = Array.from({ length: BACKUPS }, (_, i) => ({
    name: `app_${String(i).padStart(4, "0")}.sql.gz`,
    size: 400_000_000 + i,
    modifiedAt: new Date(now - (i + 1) * 36e5).toISOString(),
    note: null,
    createdBy: null,
    recorded: false,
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
  await page.goto(`/en/${data.key}/${data.slug}/databases?tab=backup`);
  await expect(page.locator('[data-slot="table-count"]')).toBeVisible();

  const main = page.locator("#main-content");
  const sizes = await main.evaluate((el) => ({
    scrollHeight: el.scrollHeight,
    clientHeight: el.clientHeight,
  }));
  // The page scrolls, and the table is taller than the window's remainder.
  expect(sizes.scrollHeight).toBeGreaterThan(sizes.clientHeight + 100);
  const grid = page.locator('[data-slot="table-container"]').first();
  expect((await grid.boundingBox())?.height ?? 0).toBeGreaterThan(
    sizes.clientHeight
  );
  await main.evaluate((el) => {
    el.scrollTop = el.scrollHeight;
  });
  await expect
    .poll(() => main.evaluate((el) => el.scrollTop))
    .toBeGreaterThan(0);
});

test("Variables: the page scrolls and the table grows", async ({ page }) => {
  const data = await seedDatabaseEnvironment(page);
  for (let i = 0; i < VARIABLES; i++) {
    const put = await page.request.put(
      `/api/environments/${data.id}/variables/MOBILE_VARIABLE_${i}`,
      { data: { kind: "plain", value: `value-${i}` } }
    );
    expect(put.ok()).toBe(true);
  }
  await page.goto(`/en/${data.key}/${data.slug}/settings?tab=variables`);
  await expect(page.getByText(`${VARIABLES} variables`)).toBeVisible();

  const main = page.locator("#main-content");
  const sizes = await main.evaluate((el) => ({
    scrollHeight: el.scrollHeight,
    clientHeight: el.clientHeight,
  }));
  expect(sizes.scrollHeight).toBeGreaterThan(sizes.clientHeight + 100);
  const grid = page.locator('[data-slot="table-container"]').first();
  expect((await grid.boundingBox())?.height ?? 0).toBeGreaterThan(
    sizes.clientHeight
  );
  await main.evaluate((el) => {
    el.scrollTop = el.scrollHeight;
  });
  await expect
    .poll(() => main.evaluate((el) => el.scrollTop))
    .toBeGreaterThan(0);
});

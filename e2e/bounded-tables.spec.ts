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

// The Data tab's DB client calls are stubbed as in db-client.spec.ts. The
// stub there is local to that file, so a minimal copy answers what the grid
// needs: access, objects, table pages.
async function stubDataTab(page: Page) {
  await stubBackups(page);
  await page.route("**/api/db-client/**", async (route) => {
    const url = new URL(route.request().url());
    const path = url.pathname;
    if (path.endsWith("/access")) {
      return route.fulfill({
        json: {
          level: "full",
          login: "full",
          elevated: false,
          engine: "postgres",
          database: "app",
          databaseScope: { only: null, others: [] },
        },
      });
    }
    if (path.endsWith("/objects")) {
      return route.fulfill({
        json: {
          schemas: [
            {
              name: "public",
              objects: [
                {
                  name: "users",
                  type: "table",
                  rowEstimate: 2,
                  columns: [{ name: "id", type: "int4", nullable: false }],
                  primaryKey: ["id"],
                },
              ],
            },
          ],
          truncated: false,
        },
      });
    }
    if (path.endsWith("/table")) {
      return route.fulfill({
        json: {
          columns: [
            { name: "id", type: "integer", nullable: false },
            { name: "email", type: "text", nullable: true },
          ],
          primaryKey: ["id"],
          paging: "keyset",
          rows: Array.from({ length: 80 }, (_, i) => [
            i + 1,
            `u${i}@example.com`,
          ]),
          truncatedCells: [],
          next: null,
          inTransaction: false,
        },
      });
    }
    return route.fulfill({ json: [] });
  });
}

const ROLE_SENTENCE = "Your role may change the schema and the data.";

test("Data tab: one toolbar row and full-height panes", async ({ page }) => {
  await page.setViewportSize({ width: 1920, height: 1080 });
  const data = await seedDatabaseEnvironment(page);
  await stubDataTab(page);
  await page.goto(`/en/${data.key}/${data.slug}/databases?tab=data`);

  // No table picked: the picker and the badge sit in the sidebar head.
  const tree = page.getByRole("navigation", { name: "Tables and views" });
  await expect(tree.locator("#db-client-data-database")).toBeVisible();
  await expect(tree.locator('[data-slot="db-access-badge"]')).toBeVisible();

  await tree.getByRole("button", { name: /users/ }).click();
  await expect(page.getByText("u0@example.com")).toBeVisible();
  // One result: no tab strip.
  await expect(page.getByRole("tab", { name: "Result 1" })).toHaveCount(0);
  await expectNoPageScroll(page);

  const grid = page.locator('[data-slot="table-container"]').first();
  expect((await grid.boundingBox())?.height).toBeGreaterThanOrEqual(700);

  // Table name, Filters, Refresh, Add row and the badge share one row (same
  // vertical center: their heights differ).
  const badge = page.locator('[data-slot="db-access-badge"]');
  await expect(badge).toHaveCount(1);
  const ys = await Promise.all(
    [
      page.getByRole("heading", { name: "public.users" }),
      page.getByRole("button", { name: /Filters/ }),
      page.getByRole("button", { name: "Refresh" }),
      page.getByRole("button", { name: "Add row" }),
      badge,
    ].map(async (locator) => {
      const box = await locator.boundingBox();
      return box ? box.y + box.height / 2 : Number.NaN;
    })
  );
  for (const y of ys) expect(Math.abs(y - ys[0]!)).toBeLessThanOrEqual(4);

  // The sentence lives in a tooltip, not on the page.
  await expect(page.getByText(ROLE_SENTENCE)).toBeHidden();
  await badge.hover();
  await expect(page.locator('[data-slot="tooltip-content"]')).toHaveText(
    ROLE_SENTENCE
  );

  await expect(page.getByText(/rows? loaded/)).toHaveCount(1);
});

test.describe("Data tab on 1280x600", () => {
  test.use({ viewport: { width: 1280, height: 600 } });

  test("keeps the sidebar search and the first row in view", async ({
    page,
  }) => {
    const data = await seedDatabaseEnvironment(page);
    await stubDataTab(page);
    await page.goto(`/en/${data.key}/${data.slug}/databases?tab=data`);
    const tree = page.getByRole("navigation", { name: "Tables and views" });
    await expect(tree.locator("#db-client-data-database")).toBeInViewport();
    await expect(
      tree.locator('[data-slot="db-access-badge"]')
    ).toBeInViewport();
    await tree.getByRole("button", { name: /users/ }).click();
    await expect(tree.getByRole("searchbox")).toBeInViewport();
    await expect(page.getByText("u0@example.com")).toBeInViewport();
    await expectNoPageScroll(page);
  });
});

// The SQL tab: the results fill the space below the editor, so a taller
// window shows more rows and the page itself never scrolls.
async function stubSqlRun(page: Page) {
  await stubDataTab(page);
  await page.route("**/api/db-client/run", (route) => {
    const { script } = route.request().postDataJSON() as { script: string };
    const statements = script.split(";").filter((part) => part.trim() !== "");
    return route.fulfill({
      json: {
        runId: "run-1",
        inTransaction: false,
        results: statements.map((_, index) => ({
          index,
          kind: "read",
          start: 0,
          end: 22,
          batch: 0,
          columns: [
            { name: "id", type: "int4" },
            { name: "email", type: "text" },
          ],
          rows: Array.from({ length: 200 }, (_, i) => [
            i + 1,
            `u${i}@example.com`,
          ]),
          rowCount: 200,
          rowsAffected: null,
          truncated: false,
          truncatedBy: null,
          moreResultSets: false,
          durationMs: 7,
          cursorId: null,
          truncatedCells: [],
        })),
      },
    });
  });
}

test("SQL tab: the results fill the height and only the rows scroll", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 720 });
  const data = await seedDatabaseEnvironment(page);
  await stubSqlRun(page);
  await page.goto(`/en/${data.key}/${data.slug}/databases?tab=sql`);

  const content = page.locator(".cm-content");
  await content.click();
  await page.keyboard.insertText("SELECT id, email FROM users");
  await page.keyboard.press("ControlOrMeta+Enter");
  await expect(page.getByText("u0@example.com")).toBeVisible();
  await expectNoPageScroll(page);

  const grid = page.locator('[data-slot="table-container"]').first();
  const small = (await grid.boundingBox())?.height ?? 0;
  expect(small).toBeGreaterThanOrEqual(200);

  await page.setViewportSize({ width: 1280, height: 1080 });
  await expect
    .poll(async () => (await grid.boundingBox())?.height ?? 0)
    .toBeGreaterThan(small + 100);
  await expectNoPageScroll(page);

  // The handle between the editor and the results: ArrowDown grows the
  // editor.
  const editorBox = page.locator('[data-slot="resizable-panel"]').first();
  const before = (await editorBox.boundingBox())?.height ?? 0;
  await page.getByRole("separator", { name: /Resize the editor/ }).focus();
  for (let i = 0; i < 5; i++) await page.keyboard.press("ArrowDown");
  await expect
    .poll(async () => (await editorBox.boundingBox())?.height ?? 0)
    .toBeGreaterThan(before);
  await expectNoPageScroll(page);

  // The grid scrolls inside; the page does not.
  await grid.evaluate((el) => {
    el.scrollTop = el.scrollHeight;
  });
  await expect
    .poll(() => grid.evaluate((el) => el.scrollTop))
    .toBeGreaterThan(0);
  expect(
    await page.locator("#main-content").evaluate((main) => main.scrollTop)
  ).toBe(0);
});

test("Data tab: data values, column names and table names are mono", async ({
  page,
}) => {
  const data = await seedDatabaseEnvironment(page);
  await stubDataTab(page);
  await page.goto(`/en/${data.key}/${data.slug}/databases?tab=data`);
  const tree = page.getByRole("navigation", { name: "Tables and views" });
  const mono = (el: Element) => /mono/i.test(getComputedStyle(el).fontFamily);
  await expect(tree.getByText("users", { exact: true })).toBeVisible();
  expect(await tree.getByText("users", { exact: true }).evaluate(mono)).toBe(
    true
  );
  await tree.getByRole("button", { name: /users/ }).click();
  const cell = page.getByText("u0@example.com");
  await expect(cell).toBeVisible();
  expect(await cell.evaluate(mono)).toBe(true);
  const header = page.locator('[data-slot="data-column-header"]').first();
  expect(await header.evaluate(mono)).toBe(true);
});

test("SQL tab: two statements keep their result tabs", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 720 });
  const data = await seedDatabaseEnvironment(page);
  await stubSqlRun(page);
  await page.goto(`/en/${data.key}/${data.slug}/databases?tab=sql`);
  await page.locator(".cm-content").click();
  await page.keyboard.insertText("SELECT 1; SELECT 2");
  await page.keyboard.press("ControlOrMeta+Enter");
  await expect(page.getByRole("tab", { name: "Result 1" })).toBeVisible();
  await expect(page.getByRole("tab", { name: "Result 2" })).toBeVisible();
  await expect(page.getByText("u0@example.com")).toBeVisible();
  await expectNoPageScroll(page);
});

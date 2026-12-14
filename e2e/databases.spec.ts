import { expect, type Page, test } from "@playwright/test";
import { AUTH_FILE, seedDatabaseEnvironment } from "./support";

test.use({ storageState: AUTH_FILE });

// The Databases page with the SSH-backed lists stubbed at the API (a real run
// needs a database host the e2e app can't reach).

const VIEWPORTS = [
  { width: 1440, height: 800 },
  { width: 1920, height: 1080 },
];

const LONG_NOTE = Array.from({ length: 60 }, (_, i) => `word${i + 1}`).join(
  " "
);

async function stub(
  page: Page,
  { databases = 1, tables = 0 }: { databases?: number; tables?: number } = {}
) {
  const author = { id: "u1", name: "Demo Admin", image: null };
  const now = Date.now();
  const day = 864e5;
  const backups = [
    {
      name: "app_20261207_101500.sql.gz",
      size: 523_456_789,
      modifiedAt: new Date(now - day).toISOString(),
      note: LONG_NOTE,
      createdBy: author,
      recorded: true,
      database: "app",
    },
    {
      name: "app_20261206_220000.sql.gz",
      size: 512_345_678,
      modifiedAt: new Date(now - 2 * day).toISOString(),
      note: null,
      createdBy: author,
      recorded: true,
      database: "app",
    },
    {
      name: "app_20261201_080000_before_migration_v42.sql.gz",
      size: 498_765_432,
      modifiedAt: new Date(now - 7 * day).toISOString(),
      note: "before the V42 migration rollout",
      createdBy: null,
      recorded: false,
      database: "app",
    },
  ];
  // Enough older files that the list is taller than the viewport.
  for (let i = 0; i < 30; i++) {
    backups.push({
      name: `app_202611${String(30 - i).padStart(2, "0")}_000000.sql.gz`,
      size: 400_000_000 + i,
      modifiedAt: new Date(now - (10 + i) * day).toISOString(),
      note: null,
      createdBy: author,
      recorded: true,
      database: "app",
    });
  }
  await page.route("**/api/backups/get-backup-list**", (route) =>
    route.fulfill({ json: { success: true, data: backups } })
  );
  await page.route("**/api/databases/get-database-list**", (route) =>
    route.fulfill({
      json: {
        success: true,
        data: Array.from({ length: databases }, (_, i) => ({
          name: i === 0 ? "app" : `app_copy_${i}`,
          isDefault: i === 0,
          sizeBytes: 1024,
          hasPreviousCopy: false,
          hasUnrecordedPreviousCopy: false,
        })),
        orphanedCopies: [],
      },
    })
  );
  // The Data and SQL tabs open a database session; they only need to mount.
  await page.route("**/api/db-client/**", (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path.endsWith("/access")) {
      return route.fulfill({
        json: {
          level: "full",
          login: "full",
          elevated: true,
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
              objects: Array.from({ length: tables }, (_, i) => ({
                name: `table_${String(i).padStart(3, "0")}`,
                type: "table",
                rowEstimate: i,
                columns: [{ name: "id", type: "int4", nullable: false }],
                primaryKey: ["id"],
              })),
            },
          ],
          truncated: false,
        },
      });
    }
    if (path.endsWith("/history")) {
      return route.fulfill({ json: { entries: [], nextBefore: null } });
    }
    if (path.endsWith("/saved-queries")) return route.fulfill({ json: [] });
    return route.abort("failed");
  });
}

// The environment's database server reports its backup folder almost full.
async function lowDisk(page: Page) {
  const GiB = 1024 ** 3;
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

// The tabs fill the page column; no card wraps them.
const tabs = (page: Page) => page.locator('main [data-slot="tabs"]').first();

test.describe("900x900", () => {
  test.use({ viewport: { width: 900, height: 900 } });

  test("a narrow page scrolls the backups table sideways instead of squeezing the name", async ({
    page,
  }) => {
    const data = await seedDatabaseEnvironment(page);
    await stub(page);
    await page.goto(`/en/${data.key}/${data.slug}/databases?tab=backup`);
    const name = page.locator("[data-backup-name]").first();
    await expect(name).toBeVisible();
    const width = await name.evaluate(
      (el) => (el.closest("td") as HTMLElement).getBoundingClientRect().width
    );
    expect(width).toBeGreaterThanOrEqual(200);
  });
});

for (const viewport of VIEWPORTS) {
  test.describe(`${viewport.width}x${viewport.height}`, () => {
    test.use({ viewport });

    test("the tabs keep one width on every tab", async ({ page }) => {
      const data = await seedDatabaseEnvironment(page);
      await stub(page);
      await page.goto(`/en/${data.key}/${data.slug}/databases`);
      await expect(
        page.getByRole("tab", { name: "Backups", exact: true })
      ).toBeVisible();
      await expect(page.locator('main [data-slot="card"]')).toHaveCount(0);

      // The tabs fill their container's content box (the page column).
      const container = await tabs(page).evaluate((el) => {
        const parent = el.parentElement;
        if (!parent) return 0;
        const style = getComputedStyle(parent);
        return (
          parent.clientWidth -
          Number.parseFloat(style.paddingLeft) -
          Number.parseFloat(style.paddingRight)
        );
      });
      const widths: number[] = [];
      for (const name of ["Backups", "Data", "SQL", "Manage"]) {
        await page.getByRole("tab", { name, exact: true }).click();
        await expect(
          page.getByRole("tab", { name, exact: true })
        ).toHaveAttribute("aria-selected", "true");
        widths.push((await tabs(page).boundingBox())?.width ?? 0);
      }
      expect(widths).toHaveLength(4);
      for (const width of widths) {
        expect(Math.abs(width - container)).toBeLessThanOrEqual(1);
      }
    });

    test("the tabs run Backups, Data, SQL, Manage", async ({ page }) => {
      const data = await seedDatabaseEnvironment(page);
      await stub(page);
      await page.goto(`/en/${data.key}/${data.slug}/databases`);
      await expect(page.getByRole("tab", { name: "Backups" })).toBeVisible();
      await expect(page.getByRole("tab")).toHaveText([
        "Backups",
        "Data",
        "SQL",
        "Manage",
      ]);
      // The tab strip is as wide as its tabs, at the start of the page.
      const [list, main] = await Promise.all([
        page.getByRole("tablist").boundingBox(),
        tabs(page).boundingBox(),
      ]);
      if (!(list && main)) throw new Error("tabs not laid out");
      expect(list.width).toBeLessThan(main.width / 2);
      expect(Math.abs(list.x - main.x)).toBeLessThanOrEqual(1);
    });

    test("the backup count, Columns and Run backup share one toolbar row", async ({
      page,
    }) => {
      const data = await seedDatabaseEnvironment(page);
      await stub(page);
      await page.goto(`/en/${data.key}/${data.slug}/databases?tab=backup`);
      const count = page.locator('[data-slot="table-count"]');
      const columns = page.getByRole("button", { name: "Columns" });
      const run = page.getByRole("button", { name: "Run backup" });
      await expect(count).toHaveText(/backups · /);
      const [c, col, r] = await Promise.all(
        [count, columns, run].map((l) => l.boundingBox())
      );
      if (!(c && col && r)) throw new Error("toolbar items not laid out");
      const overlapsVertically = (a: typeof c, b: typeof c) =>
        a.y < b.y + b.height && b.y < a.y + a.height;
      expect(overlapsVertically(c, col)).toBe(true);
      expect(overlapsVertically(col, r)).toBe(true);
      // Count on the start side, then Columns, then Run backup.
      expect(c.x).toBeLessThan(col.x);
      expect(col.x).toBeLessThan(r.x);
      // No separate "Backups" heading row above the table.
      await expect(
        page.getByRole("heading", { name: "Backups", exact: true })
      ).toHaveCount(0);
      await expect(page.getByRole("region", { name: "Backups" })).toBeVisible();
    });

    test("the last backup row is reachable without a nested scroller", async ({
      page,
    }) => {
      const data = await seedDatabaseEnvironment(page);
      await stub(page);
      await page.goto(`/en/${data.key}/${data.slug}/databases?tab=backup`);
      const footer = page.locator("tbody tr").last();
      await footer.scrollIntoViewIfNeeded();
      await expect(footer).toBeVisible();
      const result = await footer.evaluate((el) => {
        const box = el.getBoundingClientRect();
        const clippedBy: string[] = [];
        // Only the page (main) may scroll; a nested scroller means the tab
        // scrolls inside itself.
        const nestedScrollers: string[] = [];
        for (
          let parent = el.parentElement;
          parent;
          parent = parent.parentElement
        ) {
          const style = getComputedStyle(parent);
          if (
            /auto|scroll/.test(style.overflowY) &&
            parent.scrollHeight > parent.clientHeight &&
            parent.tagName !== "MAIN"
          ) {
            nestedScrollers.push(`${parent.tagName}.${parent.className}`);
          }
          if (style.overflowX === "visible" && style.overflowY === "visible") {
            continue;
          }
          const bounds = parent.getBoundingClientRect();
          if (box.bottom > bounds.bottom + 0.5 || box.top < bounds.top - 0.5) {
            clippedBy.push(`${parent.tagName}.${parent.className}`);
          }
        }
        return {
          visible: el.checkVisibility(),
          inViewport:
            box.top >= 0 &&
            box.bottom <= window.innerHeight &&
            box.left >= 0 &&
            box.right <= window.innerWidth,
          clippedBy,
          nestedScrollers,
        };
      });
      expect(result).toEqual({
        visible: true,
        inViewport: true,
        clippedBy: [],
        nestedScrollers: [],
      });
    });

    test("a long backups list ends above the page's bottom padding", async ({
      page,
    }) => {
      const data = await seedDatabaseEnvironment(page);
      await stub(page);
      await page.goto(`/en/${data.key}/${data.slug}/databases?tab=backup`);
      await expect(page.getByRole("table")).toBeVisible();
      const layout = await page.locator("#main-content").evaluate((main) => {
        main.scrollTop = main.scrollHeight;
        const tabsRoot = main.querySelector('[data-slot="tabs"]');
        const rows = main.querySelectorAll("tbody tr");
        const last = rows[rows.length - 1];
        if (!(tabsRoot instanceof HTMLElement && last)) return null;
        // The lowest painted box of the tabs, whether or not it overflows
        // its parents.
        let contentBottom = 0;
        for (const el of tabsRoot.querySelectorAll("*")) {
          contentBottom = Math.max(
            contentBottom,
            el.getBoundingClientRect().bottom
          );
        }
        const mainBottom = main.getBoundingClientRect().bottom;
        return {
          pageScrolls: main.scrollHeight > main.clientHeight,
          // The tabs are as tall as their content: nothing spills out.
          tabsOverflow: tabsRoot.scrollHeight - tabsRoot.clientHeight,
          gapBelowLastRow: mainBottom - last.getBoundingClientRect().bottom,
          gapBelowContent: mainBottom - contentBottom,
        };
      });
      if (!layout) throw new Error("backups list not laid out");
      expect(layout.pageScrolls).toBe(true);
      expect(layout.tabsOverflow).toBeLessThanOrEqual(1);
      expect(layout.gapBelowLastRow).toBeGreaterThanOrEqual(20);
      // The page's 24px bottom padding stays below the content.
      expect(layout.gapBelowContent).toBeGreaterThanOrEqual(20);
    });

    test("the backups table does not scroll sideways", async ({ page }) => {
      const data = await seedDatabaseEnvironment(page);
      await stub(page);
      await page.goto(`/en/${data.key}/${data.slug}/databases?tab=backup`);
      await expect(page.getByRole("table")).toBeVisible();
      const overflow = await page.getByRole("table").evaluate((table) => {
        const container = table.parentElement;
        return container
          ? container.scrollWidth - container.clientWidth
          : Number.NaN;
      });
      expect(overflow).toBeLessThanOrEqual(0);
    });

    test("a backup name stays on one line, full on hover, beside its copy button; the note's edit button ends its column", async ({
      page,
    }) => {
      const data = await seedDatabaseEnvironment(page);
      await stub(page);
      await page.goto(`/en/${data.key}/${data.slug}/databases?tab=backup`);
      const name = "app_20261201_080000_before_migration_v42.sql.gz";
      const text = page.locator("[data-backup-name]", { hasText: name });
      const nameCell = page.locator("td", { has: text });
      await expect(nameCell).toBeVisible();
      const layout = await nameCell.evaluate((td) => {
        const text = td.querySelector("[data-backup-name]") as HTMLElement;
        const button = td.querySelector("button") as HTMLElement;
        return {
          height: text.getBoundingClientRect().height,
          lineHeight: Number.parseFloat(getComputedStyle(text).lineHeight),
          textRight: text.getBoundingClientRect().right,
          buttonLeft: button.getBoundingClientRect().left,
          buttonRight: button.getBoundingClientRect().right,
          cellRight: td.getBoundingClientRect().right,
        };
      });
      // One line, and the copy button neither overlaps it nor overflows.
      expect(layout.height).toBeLessThanOrEqual(layout.lineHeight + 1);
      expect(layout.buttonLeft).toBeGreaterThanOrEqual(layout.textRight);
      expect(layout.buttonRight).toBeLessThanOrEqual(layout.cellRight);
      await expect(
        nameCell.getByRole("button", { name: `Copy ${name}` })
      ).toBeVisible();
      await text.hover();
      await expect(page.locator('[data-slot="tooltip-content"]')).toContainText(
        name
      );

      const row = page.getByRole("row").nth(1);
      const noteCell = row.locator("td", {
        has: page.getByRole("button", { name: "Edit note" }),
      });
      const { gap } = await noteCell.evaluate((td) => {
        const button = td.querySelector("button") as HTMLElement;
        const padding = Number.parseFloat(getComputedStyle(td).paddingRight);
        return {
          gap:
            td.getBoundingClientRect().right -
            padding -
            button.getBoundingClientRect().right,
        };
      });
      expect(Math.abs(gap)).toBeLessThanOrEqual(1);
    });

    test("a note shows one line with the full text on hover", async ({
      page,
    }) => {
      const data = await seedDatabaseEnvironment(page);
      await stub(page);
      await page.goto(`/en/${data.key}/${data.slug}/databases?tab=backup`);
      const note = page.locator("[data-backup-note]").first();
      await expect(note).toBeVisible();
      const { height, lineHeight } = await note.evaluate((el) => ({
        height: el.getBoundingClientRect().height,
        lineHeight: Number.parseFloat(getComputedStyle(el).lineHeight),
      }));
      expect(height).toBeLessThanOrEqual(lineHeight + 1);
      await note.hover();
      const tooltip = page.locator('[data-slot="tooltip-content"]');
      await expect(tooltip).toBeVisible();
      await expect(tooltip).toContainText(LONG_NOTE);
    });

    test("modified shows an absolute 24-hour time", async ({ page }) => {
      const data = await seedDatabaseEnvironment(page);
      await stub(page);
      await page.goto(`/en/${data.key}/${data.slug}/databases?tab=backup`);
      await expect(page.locator("[data-backup-modified]").first()).toHaveText(
        /\d{4}, \d{2}:\d{2}$/
      );
      // The longest date fits its column with room before Size.
      const fit = await page.locator("tbody tr").evaluateAll((rows) =>
        rows.map((row) => {
          const time = row.querySelector("[data-backup-modified]");
          const cell = time?.closest("td");
          if (!(time && cell)) return 0;
          const padding = Number.parseFloat(
            getComputedStyle(cell).paddingRight
          );
          return (
            cell.getBoundingClientRect().right -
            padding -
            time.getBoundingClientRect().right
          );
        })
      );
      expect(Math.min(...fit)).toBeGreaterThanOrEqual(0);
    });

    test("on a low disk, Select older backups keeps each database's newest", async ({
      page,
    }) => {
      const data = await seedDatabaseEnvironment(page);
      await stub(page);
      await lowDisk(page);
      await page.goto(`/en/${data.key}/${data.slug}/databases?tab=backup`);
      await page.getByRole("button", { name: "Select older backups" }).click();
      // 33 stubbed files of the one database "app": all but the newest.
      await expect(page.getByText("32 rows selected")).toBeVisible();
      await expect(
        page
          .getByRole("row", { name: /app_20261207_101500/ })
          .getByRole("checkbox")
      ).not.toBeChecked();
    });

    test("the object tree and the database list scroll on their own", async ({
      page,
    }) => {
      const data = await seedDatabaseEnvironment(page);
      await stub(page, { databases: 60, tables: 300 });
      const rem = await page.evaluate(
        () =>
          Number.parseFloat(
            getComputedStyle(document.documentElement).fontSize
          ) || 16
      );
      for (const [tab, list] of [
        ["data", "nav[aria-label] ul"],
        ["manage", '[data-slot="tabs-content"] ul.divide-y'],
      ] as const) {
        await page.goto(`/en/${data.key}/${data.slug}/databases?tab=${tab}`);
        const scroller = page
          .locator(list)
          .first()
          .locator(
            "xpath=ancestor-or-self::*[contains(@class,'overflow-y-auto')][1]"
          );
        await expect(scroller).toBeVisible();
        const sizes = await scroller.evaluate((el) => ({
          scrollHeight: el.scrollHeight,
          clientHeight: el.clientHeight,
        }));
        expect(sizes.scrollHeight).toBeGreaterThan(sizes.clientHeight);
        expect(sizes.clientHeight).toBeLessThanOrEqual(32 * rem + 1);
        // The page itself still reaches the bottom of the tabs.
        const reachable = await tabs(page).evaluate((el) => {
          el.scrollIntoView({ block: "end" });
          return el.getBoundingClientRect().bottom <= window.innerHeight;
        });
        expect(reachable).toBe(true);
      }
    });
  });
}

test("on the Data tab the page is the only vertical scroller", async ({
  page,
}) => {
  // Short enough that the Data tab is taller than the page.
  await page.setViewportSize({ width: 1440, height: 600 });
  const data = await seedDatabaseEnvironment(page);
  await stub(page, { databases: 60, tables: 300 });
  await page.goto(`/en/${data.key}/${data.slug}/databases?tab=data`);
  const content = page.locator('[data-slot="tabs-content"]:visible');
  await expect(content.locator("nav[aria-label] ul").first()).toBeVisible();
  const result = await content.evaluate((el) => {
    const main = el.closest("#main-content") as HTMLElement;
    // Between the tab's content and the page: nothing scrolls vertically.
    const nestedScrollers: string[] = [];
    for (
      let node: HTMLElement | null = el as HTMLElement;
      node && node !== main;
    ) {
      if (node.scrollHeight > node.clientHeight + 1) {
        const style = getComputedStyle(node);
        if (/auto|scroll|hidden|clip/.test(style.overflowY)) {
          nestedScrollers.push(`${node.tagName}.${node.className}`);
        }
      }
      node = node.parentElement;
    }
    return {
      pageScrolls: main.scrollHeight > main.clientHeight,
      nestedScrollers,
    };
  });
  expect(result).toEqual({ pageScrolls: true, nestedScrollers: [] });
});

test("starting a backup shows a toast and View log opens the run page", async ({
  page,
}) => {
  test.setTimeout(150_000);
  const data = await seedDatabaseEnvironment(page);
  await stub(page);
  await page.goto(`/en/${data.key}/${data.slug}/databases?tab=backup`);
  await page.getByRole("button", { name: "Run backup" }).click();
  // The real start request: it writes the run row the run page reads. The
  // job itself can't reach the documentation-range host, which is fine here.
  await page
    .getByRole("dialog", { name: "Backup database" })
    .getByRole("button", { name: "Backup", exact: true })
    .click();

  const toast = page
    .locator("[data-sonner-toast]")
    .filter({ hasText: "Backup database · app" });
  await expect(toast).toBeVisible();
  await toast.getByRole("button", { name: "View log" }).click();

  await expect(page).toHaveURL(
    new RegExp(`/en/${data.key}/${data.slug}/history/[0-9a-f-]{36}$`)
  );
  await expect(
    page.getByRole("heading", { name: "Backup database (app)" })
  ).toBeVisible();

  // The run ends while the user is on another page: the same toast comes back
  // with the result (the documentation-range host makes it fail on its SSH
  // timeout; a reachable one would succeed), found through the one running
  // stream.
  const result = page
    .locator("[data-sonner-toast]")
    .filter({ hasText: "Backup database · app" });
  await expect(result).toHaveAttribute("data-type", /^(success|error)$/, {
    timeout: 90_000,
  });
});

test("backup dialog: deciding fields first, note last, first field focused", async ({
  page,
}) => {
  const data = await seedDatabaseEnvironment(page);
  await stub(page);
  await page.goto(`/en/${data.key}/${data.slug}/databases?tab=backup`);
  await page.getByRole("button", { name: "Run backup" }).focus();
  await page.keyboard.press("Enter");
  const dialog = page.getByRole("dialog", { name: "Backup database" });
  await expect(dialog).toBeVisible();
  const database = await dialog
    .locator("#backup-database-picker")
    .boundingBox();
  const compress = await dialog
    .getByRole("checkbox", { name: "Compress backup" })
    .boundingBox();
  const note = await dialog.locator("#backup-note").boundingBox();
  expect(database?.y).toBeLessThan(compress?.y ?? Number.NaN);
  expect(compress?.y).toBeLessThan(note?.y ?? Number.NaN);
  await expect(dialog.locator("#backup-database-picker")).toBeFocused();
});

test("old restore links open Backups", async ({ page }) => {
  const data = await seedDatabaseEnvironment(page);
  await stub(page);
  for (const path of ["restore-database", "databases?tab=restore"]) {
    await page.goto(`/en/${data.key}/${data.slug}/${path}`);
    await expect(page).toHaveURL(/\/databases\?tab=backup$/);
    await expect(
      page.getByRole("tab", { name: "Backups", exact: true })
    ).toHaveAttribute("aria-selected", "true");
  }
});

test("row Restore opens the dialog with its database", async ({ page }) => {
  const data = await seedDatabaseEnvironment(page);
  await stub(page);
  // Two databases; the backup was taken from the non-default one.
  const backup = "portal_dev_20261205_093000.sql.gz";
  await page.route("**/api/databases/get-database-list**", (route) =>
    route.fulfill({
      json: {
        success: true,
        data: ["app", "portal_dev"].map((name, i) => ({
          name,
          isDefault: i === 0,
          sizeBytes: 1024,
          hasPreviousCopy: false,
          hasUnrecordedPreviousCopy: false,
        })),
        orphanedCopies: [],
      },
    })
  );
  await page.route("**/api/backups/get-backup-list**", (route) =>
    route.fulfill({
      json: {
        success: true,
        data: [
          {
            name: backup,
            size: 12_345_678,
            modifiedAt: new Date(Date.now() - 864e5).toISOString(),
            note: null,
            createdBy: null,
            recorded: false,
            database: "portal_dev",
            source: "external",
          },
        ],
      },
    })
  );
  const restores: string[] = [];
  await page.route("**/api/backups/restore-database-backup**", (route) => {
    restores.push(route.request().url());
    return route.abort("failed");
  });

  await page.goto(`/en/${data.key}/${data.slug}/databases?tab=backup`);
  const row = page.getByRole("row").filter({ hasText: backup });
  await row.getByRole("button", { name: "Restore", exact: true }).click();

  const dialog = page.getByRole("dialog", { name: "Restore database" });
  await expect(dialog).toBeVisible();
  await expect(dialog.locator("#restore-database-picker")).toContainText(
    "portal_dev"
  );
  await expect(dialog.getByText(`${backup} → portal_dev`)).toBeVisible();
  await dialog.getByRole("button", { name: "Cancel" }).click();
  await expect(dialog).toHaveCount(0);
  expect(restores).toEqual([]);
});

test("a pasted file name finds its backup, and Restore shows its note", async ({
  page,
}) => {
  const data = await seedDatabaseEnvironment(page);
  await stub(page, { databases: 2 });
  const backup = "app_copy_1_20261205_093000.sql.gz";
  await page.route("**/api/backups/get-backup-list**", (route) =>
    route.fulfill({
      json: {
        success: true,
        data: [
          "app_20261207_101500.sql.gz",
          backup,
          "app_20261201_080000.sql.gz",
        ].map((name, i) => ({
          name,
          size: 12_345_678,
          modifiedAt: new Date(Date.now() - (i + 1) * 864e5).toISOString(),
          note: name === backup ? "UAT round 1 data" : null,
          createdBy: null,
          recorded: false,
          database: name === backup ? "app_copy_1" : "app",
          source: "external",
        })),
      },
    })
  );

  await page.goto(`/en/${data.key}/${data.slug}/databases?tab=backup`);
  await page.getByPlaceholder("Search by file name…").fill(` ${backup} `);
  const rows = page.locator("tbody tr");
  await expect(rows).toHaveCount(1);
  await rows
    .first()
    .getByRole("button", { name: "Restore", exact: true })
    .click();

  const dialog = page.getByRole("dialog", { name: "Restore database" });
  await expect(dialog.locator("[data-restore-note]")).toHaveText(
    "Note: UAT round 1 data"
  );
  // Not the backend's database: the restart option stays, disabled, saying why.
  await expect(dialog.getByRole("checkbox")).toBeDisabled();
  await expect(
    dialog.getByText("Only for app, the database the backend uses.")
  ).toBeVisible();
});

test.describe("1254x700", () => {
  test.use({ viewport: { width: 1254, height: 700 } });

  test("search, filter, count and every toolbar button share one row", async ({
    page,
  }) => {
    // A second environment on the same engine: the ⋯ menu with "Restore
    // from another environment…" shows.
    await seedDatabaseEnvironment(page);
    const data = await seedDatabaseEnvironment(page);
    await stub(page, { databases: 2 });
    await page.goto(`/en/${data.key}/${data.slug}/databases?tab=backup`);
    const items = [
      page.getByPlaceholder("Search by file name…"),
      page.locator('[data-slot="combobox-trigger"]', { hasText: "Database" }),
      page.locator('[data-slot="table-count"]'),
      page.getByRole("button", { name: "Columns" }),
      page.getByRole("button", { name: "Run backup" }),
      page.getByRole("button", { name: "More backup actions" }),
    ];
    for (const item of items) await expect(item).toBeVisible();
    const boxes = await Promise.all(items.map((l) => l.boundingBox()));
    const centers = boxes.map((b) => {
      if (!b) throw new Error("toolbar item not laid out");
      return b.y + b.height / 2;
    });
    for (const y of centers)
      expect(Math.abs(y - (centers[0] ?? 0))).toBeLessThan(4);
    await page.getByRole("button", { name: "More backup actions" }).click();
    await page
      .getByRole("menuitem", { name: "Restore from another environment…" })
      .click();
    await expect(
      page.getByRole("dialog", { name: "Restore database" })
    ).toBeVisible();
  });
});

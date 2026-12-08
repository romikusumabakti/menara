import { expect, test } from "@playwright/test";
import { AUTH_FILE } from "./support";

test.use({ storageState: AUTH_FILE });

test("a short table hugs its rows and renders no pager", async ({ page }) => {
  const created = await page.request.post("/api/project-catalog/add-project", {
    data: { data: { name: "E2E Short Table", key: "ESHT" } },
  });
  const project = (await created.json()) as { data: { id: string } };
  for (const title of ["Short issue one", "Short issue two"]) {
    const res = await page.request.post("/api/issues/create-issue", {
      data: { data: { projectId: project.data.id, title } },
    });
    expect(res.ok()).toBe(true);
  }

  // Only this spec's own project, so earlier specs' issues cannot fill the list.
  await page.goto("/en/issues?iss_q=Short%20issue");
  await expect(
    page.getByRole("row", { name: /Short issue one/ })
  ).toBeVisible();
  await expect(page.locator('[data-slot="table-count"]')).toHaveText(
    "2 issues"
  );

  // The bordered box around the table is the scroll container's parent.
  const box = page
    .locator('[data-slot="table-container"]')
    .first()
    .locator("..");
  const viewportHeight = page.viewportSize()?.height ?? 720;
  const height = (await box.boundingBox())?.height ?? Number.POSITIVE_INFINITY;
  expect(height).toBeLessThan(viewportHeight * 0.6);

  await expect(page.getByText("Rows per page")).toHaveCount(0);
  await expect(page.getByText(/^Showing /)).toHaveCount(0);
});

const SEEDED = 120;

test("a long list is virtualised, loads on scroll and keeps a pinned header", async ({
  page,
}) => {
  test.setTimeout(180_000);
  const created = await page.request.post("/api/project-catalog/add-project", {
    data: { data: { name: "E2E Tables", key: "ETBL" } },
  });
  const project = (await created.json()) as { data: { id: string } };

  for (let i = 1; i <= SEEDED; i++) {
    const res = await page.request.post("/api/issues/create-issue", {
      data: {
        data: {
          projectId: project.data.id,
          title: `Seed issue ${String(i).padStart(3, "0")}`,
        },
      },
    });
    expect(res.ok()).toBe(true);
  }

  await page.goto("/en/issues");
  const count = page.locator('[data-slot="table-count"]');
  // Other specs seed issues too, so the total is at least what this one made.
  await expect(count).toHaveText(/^\d[\d,]* issues$/);
  const total = Number.parseInt(
    ((await count.textContent()) ?? "").replace(/,/g, ""),
    10
  );
  expect(total).toBeGreaterThanOrEqual(SEEDED);

  await expect(page.getByText("Rows per page")).toHaveCount(0);
  await expect(page.getByText(/^Showing /)).toHaveCount(0);
  await expect(page.getByText(/Page \d+ of \d+/)).toHaveCount(0);

  const scroller = page.locator('[data-slot="table-container"]').first();
  await expect(scroller).toBeVisible();
  const viewportHeight = page.viewportSize()?.height ?? 720;
  expect((await scroller.boundingBox())?.height ?? 0).toBeLessThan(
    viewportHeight
  );

  // Virtualised: only the rows near the viewport are in the DOM (spacer rows
  // carry no data-index). One page is 50 rows, so an unvirtualised render
  // would exceed the viewport capacity below.
  const rows = scroller.locator("tbody tr[data-index]");
  await expect(rows.first()).toBeVisible();
  const OVERSCAN = 10;
  const MARGIN = 4;
  const capacity = await scroller.evaluate((el, extra) => {
    const row = el.querySelector("tbody tr[data-index]");
    const rowHeight = row?.getBoundingClientRect().height || 1;
    return Math.ceil(el.clientHeight / rowHeight) + extra;
  }, OVERSCAN + MARGIN);
  const initial = await rows.count();
  expect(initial).toBeLessThan(50);
  expect(initial).toBeLessThanOrEqual(capacity);

  // Scroll to the bottom on every poll until the last seeded row renders,
  // which needs the later pages to arrive.
  const last = page.getByRole("link", { name: /Seed issue 001/ });
  await expect
    .poll(
      async () => {
        await scroller.evaluate((el) => {
          el.scrollTop = el.scrollHeight;
        });
        return last.count();
      },
      { timeout: 30_000 }
    )
    .toBeGreaterThan(0);
  await expect(last.first()).toBeVisible();
  // The window reached the very end of the list: the last row's index is the
  // last of all `total` rows (older issues from other specs may sort below
  // the first seeded one).
  await expect(rows.last()).toHaveAttribute("data-index", String(total - 1));

  // Windowing holds with every page loaded.
  const loaded = await rows.count();
  expect(loaded).toBeLessThan(total);
  expect(loaded).toBeLessThanOrEqual(capacity);

  const header = page.getByRole("columnheader").first();
  await expect(header).toBeInViewport();
  const scrollerTop = (await scroller.boundingBox())?.y ?? 0;
  const headerTop = (await header.boundingBox())?.y ?? -1;
  expect(Math.abs(headerTop - scrollerTop)).toBeLessThan(2);
});

test("global issues fit 1280px without horizontal scroll", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto("/en/issues");
  const scroller = page.locator('[data-slot="table-container"]').first();
  await expect(scroller).toBeVisible();
  // Below 2xl the title takes the room Project/Created/Updated would use.
  await expect(
    page.getByRole("columnheader", { name: /Assignee/ })
  ).toBeVisible();
  const overflow = await scroller.evaluate(
    (el) => el.scrollWidth - el.clientWidth
  );
  expect(overflow).toBeLessThanOrEqual(0);
});

test("issues table title fills the width at 1440", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto("/en/issues");
  const table = page.locator('[data-slot="table-container"] table').first();
  await expect(table).toBeVisible();
  const title = page.getByRole("columnheader", { name: /Title/ });
  await expect(title).toBeVisible();
  expect((await title.boundingBox())?.width ?? 0).toBeGreaterThanOrEqual(400);
  const widths = await page
    .getByRole("columnheader")
    .evaluateAll((els) => els.map((el) => el.getBoundingClientRect().width));
  const tableWidth = (await table.boundingBox())?.width ?? 0;
  const sum = widths.reduce((a, b) => a + b, 0);
  expect(Math.abs(sum - tableWidth)).toBeLessThanOrEqual(2);
});

test('status "In progress" is not clipped', async ({ page }) => {
  const created = await page.request.post("/api/project-catalog/add-project", {
    data: { data: { name: "E2E Status Width", key: "ESTW" } },
  });
  const project = (await created.json()) as { data: { id: string } };
  const issue = await page.request.post("/api/issues/create-issue", {
    data: {
      data: {
        projectId: project.data.id,
        title: "Status width probe",
        status: "in_progress",
      },
    },
  });
  expect(issue.ok()).toBe(true);

  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto("/en/issues?iss_q=Status%20width%20probe");
  const row = page.getByRole("row", { name: /Status width probe/ });
  await expect(row).toBeVisible();
  const cell = row.getByRole("cell").filter({ hasText: "In progress" });
  await expect(cell).toContainText("In progress");
  const [scroll, client] = await cell.evaluate((el) => [
    el.scrollWidth,
    el.clientWidth,
  ]);
  expect(scroll).toBeLessThanOrEqual(client);
});

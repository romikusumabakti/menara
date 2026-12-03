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

  await page.goto("/en/issues");
  await expect(
    page.getByRole("row", { name: /Short issue one/ })
  ).toBeVisible();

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

  // Virtualised: far fewer rows in the DOM than the 50 loaded, let alone all.
  const rows = scroller.locator("tbody tr");
  await expect(rows.first()).toBeVisible();
  expect(await rows.count()).toBeLessThan(SEEDED);

  // Scroll to the bottom until every page is loaded.
  await expect
    .poll(
      async () => {
        await scroller.evaluate((el) => {
          el.scrollTop = el.scrollHeight;
        });
        return scroller.evaluate(
          (el) => el.scrollHeight - el.scrollTop - el.clientHeight < 2
        );
      },
      { timeout: 30_000 }
    )
    .toBe(true);
  await expect(
    page.getByRole("link", { name: /Seed issue 001/ }).first()
  ).toBeVisible({ timeout: 30_000 });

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

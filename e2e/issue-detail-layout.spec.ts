import { expect, test } from "@playwright/test";
import { AUTH_FILE } from "./support";

test.use({ storageState: AUTH_FILE });

// The issue page while it scrolls, in a real browser: the properties sidebar
// stays in view, a compact header sticks to the top once the title is gone,
// a long description starts collapsed, and Comment / `c` focus the composer.

const KEY = `L${Date.now().toString(36).slice(-5).toUpperCase()}`;
const TITLE = "Checkout total shows the pre-discount amount after a voucher";
const DESCRIPTION = Array.from(
  { length: 40 },
  (_, i) =>
    `Step ${i + 1}: open the ACME storefront at https://example.com/cart and apply the voucher again.`
).join("\n\n");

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
      data: { data: { projectId, title: TITLE, description: DESCRIPTION } },
    });
    expect(issue.ok()).toBe(true);
    const issueId = ((await issue.json()) as { data: { id: string } }).data.id;
    for (const n of [1, 2, 3]) {
      const added = await context.request.post("/api/issues/add-comment", {
        data: { issueId, body: `Reproduced on attempt ${n}.` },
      });
      expect(added.ok()).toBe(true);
    }
  } finally {
    await context.close();
  }
});

test("sticky properties, compact header, collapsed description, quick comment", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto(`/en/${KEY}/issues/1`);
  await expect(page.getByLabel("Title")).toHaveValue(TITLE);

  const main = page.locator("#main-content");
  const bar = page.locator('[data-slot="issue-compact-bar"]');
  const aside = page.locator('aside[aria-label="Properties"]');
  const composer = page.locator('[data-slot="comment-composer"] .ProseMirror');
  await expect(composer).toBeVisible();

  // The title is in view: no compact header yet, and the sidebar sits at the
  // top of the layout beside the title (its sticky offset does not push it
  // down while the page is at the top).
  await expect(bar).toBeHidden();
  const layoutTop = (
    await page.locator('[data-slot="issue-layout"]').boundingBox()
  )?.y;
  const asideTop = (await aside.boundingBox())?.y;
  if (layoutTop === undefined || asideTop === undefined) {
    throw new Error("no layout boxes");
  }
  // The aside's -m-1 p-1 (focus rings clear of its scroll clip) puts its box
  // 4px above its content, which lines up with the layout's top.
  expect(Math.abs(asideTop + 4 - layoutTop)).toBeLessThanOrEqual(1);

  // Long description: collapsed at 480px with Show more.
  const toggle = page
    .locator('[data-slot="issue-description"]')
    .getByRole("button", { name: "Show more" });
  await expect(toggle).toHaveAttribute("aria-expanded", "false");
  const clip = page.locator('[data-slot="description-clip"]');
  expect((await clip.boundingBox())?.height).toBeLessThanOrEqual(481);
  await toggle.click();
  await expect(page.getByRole("button", { name: "Show less" })).toHaveAttribute(
    "aria-expanded",
    "true"
  );
  expect((await clip.boundingBox())?.height).toBeGreaterThan(480);

  // To the bottom: the sidebar is still in view under the compact header.
  await main.evaluate((el) => el.scrollTo({ top: el.scrollHeight }));
  await expect(bar).toBeVisible();
  await expect(bar).toContainText(`${KEY}-1`);
  await expect(bar.getByRole("button", { name: "Comments (3)" })).toBeVisible();
  const mainBox = await main.boundingBox();
  const barBox = await bar.boundingBox();
  const asideBox = await aside.boundingBox();
  if (!mainBox || !barBox || !asideBox) throw new Error("no layout boxes");
  expect(Math.abs(barBox.y - mainBox.y)).toBeLessThanOrEqual(1);
  expect(asideBox.y).toBeGreaterThanOrEqual(barBox.y + barBox.height);
  expect(Math.abs(asideBox.y - (mainBox.y + 64))).toBeLessThanOrEqual(1);
  expect(asideBox.y + asideBox.height).toBeLessThanOrEqual(800);

  // Back up to the description: Comment scrolls to and focuses the composer.
  await bar.getByRole("button", { name: "Description", exact: true }).click();
  await expect(composer).not.toBeInViewport();
  await expect(page.locator('[data-slot="issue-description"]')).toBeFocused();
  await bar
    .getByRole("button", { name: "Write a comment", exact: true })
    .click();
  await expect(composer).toBeFocused();
  await expect(composer).toBeInViewport();

  // `c` from the page (not a field) does the same, and types nothing.
  await composer.blur();
  await bar.getByRole("button", { name: "Description", exact: true }).click();
  await expect(composer).not.toBeInViewport();
  await page.keyboard.press("c");
  await expect(composer).toBeFocused();
  await expect(composer).toHaveText("");
});

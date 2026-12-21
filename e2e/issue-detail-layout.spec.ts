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

  // The title is in view: no compact header yet. The layout starts at the
  // scroller's content edge (no extra gap above the title), and the sidebar
  // already sits where it sticks: just under the compact bar's place (the
  // bar is 48px tall at the scroller's top).
  await expect(bar).toBeHidden();
  const mainTop = (await main.boundingBox())?.y;
  const layoutTop = (
    await page.locator('[data-slot="issue-layout"]').boundingBox()
  )?.y;
  const titleTop = (
    await page.locator('[data-slot="issue-main"]').boundingBox()
  )?.y;
  const asideTop = (await aside.boundingBox())?.y;
  if (
    mainTop === undefined ||
    layoutTop === undefined ||
    titleTop === undefined ||
    asideTop === undefined
  ) {
    throw new Error("no layout boxes");
  }
  // #main-content's py-6 puts its content 24px under its top.
  expect(Math.abs(layoutTop - (mainTop + 24))).toBeLessThanOrEqual(1);
  expect(Math.abs(titleTop - layoutTop)).toBeLessThanOrEqual(1);
  expect(Math.abs(asideTop - (mainTop + 48))).toBeLessThanOrEqual(1);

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
  // The bar spans the scroller (one seam under the app header, across both
  // columns); the sidebar sticks right under it.
  const scrollerWidth = () => main.evaluate((el) => el.clientWidth);
  expect(Math.abs(barBox.x - mainBox.x)).toBeLessThanOrEqual(1);
  expect(
    Math.abs(barBox.x + barBox.width - (mainBox.x + (await scrollerWidth())))
  ).toBeLessThanOrEqual(1);
  expect(Math.abs(asideBox.y - (barBox.y + barBox.height))).toBeLessThanOrEqual(
    1
  );
  expect(asideBox.y + asideBox.height).toBeLessThanOrEqual(800);

  // Wider than the layout's max-w-6xl: the bar still reaches the scroller's
  // end, not the layout's.
  await page.setViewportSize({ width: 1920, height: 800 });
  const wideMain = await main.boundingBox();
  const wideBar = await bar.boundingBox();
  if (!wideMain || !wideBar) throw new Error("no layout boxes");
  expect(
    Math.abs(wideBar.x + wideBar.width - (wideMain.x + (await scrollerWidth())))
  ).toBeLessThanOrEqual(1);
  // Its buttons end where the layout does, not at the far edge.
  const layoutBox = await page
    .locator('[data-slot="issue-layout"]')
    .boundingBox();
  const lastButton = await bar.getByRole("button").last().boundingBox();
  if (!layoutBox || !lastButton) throw new Error("no layout boxes");
  expect(lastButton.x + lastButton.width).toBeLessThanOrEqual(
    layoutBox.x + layoutBox.width + 1
  );
  await page.setViewportSize({ width: 1280, height: 800 });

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

// A sidebar taller than the viewport scrolls on its own and keeps a 24px
// margin under it (the test viewport is short enough to make it overflow).
test("tall sidebar keeps a bottom margin", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 320 });
  await page.goto(`/en/${KEY}/issues/1`);
  await expect(page.getByLabel("Title")).toHaveValue(TITLE);
  const aside = page.locator('aside[aria-label="Properties"]');
  await page
    .locator("#main-content")
    .evaluate((el) => el.scrollTo({ top: el.scrollHeight }));
  await expect(page.locator('[data-slot="issue-compact-bar"]')).toBeVisible();
  const box = await aside.boundingBox();
  if (!box) throw new Error("no aside box");
  expect(await aside.evaluate((el) => el.scrollHeight > el.clientHeight)).toBe(
    true
  );
  expect(Math.abs(box.y + box.height - (320 - 24))).toBeLessThanOrEqual(1);
});

// scrollIntoView scrolls every scrollable ancestor, `overflow: hidden` ones
// included: a jump to a section near the end (the scroller cannot bring it to
// the top) used to push the whole app frame up, header bar and all, and leave
// blank space at the bottom. Only #main-content may move.
test("header jumps keep the shell in place", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 800 });
  await page.goto(`/en/${KEY}/issues/1`);
  await expect(page.getByLabel("Title")).toHaveValue(TITLE);

  const main = page.locator("#main-content");
  const bar = page.locator('[data-slot="issue-compact-bar"]');
  const composer = page.locator('[data-slot="comment-composer"] .ProseMirror');
  await expect(composer).toBeVisible();

  /** Waits until no box under <body> has scrolled for 10 frames. */
  async function scrollSettled() {
    await page.evaluate(
      () =>
        new Promise<void>((resolve) => {
          const sample = () =>
            Array.from(
              document.querySelectorAll("body, body *"),
              (el) => el.scrollTop
            ).join();
          let last = sample();
          let still = 0;
          const tick = () => {
            const now = sample();
            still = now === last ? still + 1 : 0;
            last = now;
            if (still >= 10) resolve();
            else requestAnimationFrame(tick);
          };
          requestAnimationFrame(tick);
        })
    );
  }

  async function expectShellInPlace() {
    await scrollSettled();
    const shell = await page.evaluate(() => {
      const top = (selector: string) =>
        document.querySelector(selector)?.scrollTop ?? -1;
      // Any box above the scroller that moved, by its slot or tag.
      const scrolled: string[] = [];
      let el = document.getElementById("main-content")?.parentElement;
      for (; el; el = el.parentElement) {
        if (el.scrollTop !== 0 || el.scrollLeft !== 0) {
          scrolled.push(el.dataset.slot ?? el.tagName.toLowerCase());
        }
      }
      return {
        inset: top("[data-slot=sidebar-inset]"),
        wrapper: top("[data-slot=sidebar-wrapper]"),
        header:
          document.querySelector("[data-app-header]")?.getBoundingClientRect()
            .top ?? -1,
        scrolled,
      };
    });
    expect(shell).toEqual({ inset: 0, wrapper: 0, header: 0, scrolled: [] });
  }

  /**
   * The section's top sits just under the scroller's top (clear of the
   * compact bar), or the scroller is at its end: a section near the bottom
   * cannot be brought further up.
   */
  async function expectAtTop(selector: string) {
    await scrollSettled();
    const at = await page.evaluate((s) => {
      const section = document.querySelector(s);
      const scroller = document.getElementById("main-content");
      if (!section || !scroller) return null;
      return {
        offset:
          section.getBoundingClientRect().top -
          scroller.getBoundingClientRect().top,
        atEnd:
          scroller.scrollTop + scroller.clientHeight >=
          scroller.scrollHeight - 1,
      };
    }, selector);
    if (!at) throw new Error(`no ${selector} or #main-content`);
    expect(at.offset).toBeGreaterThanOrEqual(0);
    if (!at.atEnd) expect(at.offset).toBeLessThanOrEqual(80);
  }

  // Show the compact bar.
  await main.evaluate((el) => el.scrollTo({ top: el.scrollHeight / 2 }));
  await expect(bar).toBeVisible();

  await bar.getByRole("button", { name: "Comments (3)" }).click();
  await expectShellInPlace();
  await expectAtTop('[data-slot="issue-comments"]');

  // Comment centers the composer rather than putting it at the top.
  await bar
    .getByRole("button", { name: "Write a comment", exact: true })
    .click();
  await expect(composer).toBeFocused();
  await expectShellInPlace();
  await expect(composer).toBeInViewport();

  // Description last among the bar's jumps: at 1440 it brings the title back
  // into view, which hides the bar.
  await composer.blur();
  await bar.getByRole("button", { name: "Description", exact: true }).click();
  await expectShellInPlace();
  await expectAtTop('[data-slot="issue-description"]');

  await page.keyboard.press("c");
  await expect(composer).toBeFocused();
  await expectShellInPlace();
  await expect(composer).toBeInViewport();
});

// The header and sidebar cleanup: the editable title is the page's only h1,
// the meta line says who opened it, there is no "← Issues" button, the sidebar
// is 20rem wide and "Created" is gone from it; the priority is an icon with a
// name, in the issue list as well.
test("clean header and sidebar, priority icon", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto(`/en/${KEY}/issues/1`);
  await expect(page.getByLabel("Title")).toHaveValue(TITLE);

  await expect(page.locator("h1")).toHaveCount(1);
  await expect(page.locator("h1").getByLabel("Title")).toBeVisible();
  await expect(page.locator('[data-slot="issue-meta"]')).toContainText(
    "opened"
  );
  // No "← Issues" in the page (the breadcrumb in the app header keeps it).
  const content = page.locator("#main-content");
  await expect(
    content.getByRole("link", { name: "Issues", exact: true })
  ).toHaveCount(0);
  await expect(content.getByRole("button", { name: "Issues" })).toHaveCount(0);
  await expect(page.getByRole("link", { name: "Open in Jira" })).toHaveCount(0);

  const aside = page.locator('aside[aria-label="Properties"]');
  const width = (await aside.boundingBox())?.width ?? 0;
  // The track is 20rem; the aside's -m-1 p-1 (focus rings clear of its
  // scroll clip) leaves its box at the track width.
  expect(Math.abs(width - 320)).toBeLessThanOrEqual(10);
  await expect(aside).not.toContainText("Created");
  await expect(aside).toContainText("Updated");

  // A long property value wraps instead of cutting off on one line.
  const box = await aside.locator("button").first().boundingBox();
  expect(box?.width ?? 0).toBeLessThanOrEqual(320);

  // The issue list shows the same icon, named.
  await page.goto(`/en/${KEY}/issues`);
  await expect(
    page.locator('[data-slot="priority-icon"]').first()
  ).toBeVisible();
});

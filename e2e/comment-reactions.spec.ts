import { expect, test } from "@playwright/test";
import { AUTH_FILE } from "./support";

test.use({ storageState: AUTH_FILE });

// Emoji reactions on comments: the add-reaction button opens the emoji
// picker (lazy-loaded, its data served by Menara itself), a pick shows a
// pressed pill with the count, and clicking the pill takes the reaction
// back. Replies get the same row; the picker works from the keyboard.

const KEY = `X${Date.now().toString(36).slice(-5).toUpperCase()}`;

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
      data: { data: { projectId, title: "ACME checkout total is wrong" } },
    });
    expect(issue.ok()).toBe(true);
    const issueId = ((await issue.json()) as { data: { id: string } }).data.id;
    const comment = async (body: string, parentCommentId?: string) => {
      const res = await context.request.post("/api/issues/add-comment", {
        data: { issueId, body, parentCommentId },
      });
      expect(await res.json()).toMatchObject({ success: true });
    };
    await comment("Reaction root");
    const detail = await context.request.get(
      `/api/issues/get-issue-detail?projectKey=${KEY}&number=1`
    );
    const { comments } = (await detail.json()) as {
      comments: { id: string }[];
    };
    const root = comments[0];
    if (!root) throw new Error("no root comment");
    await comment("Reaction reply", root.id);
  } finally {
    await context.close();
  }
});

test("pick an emoji from the picker, then click its pill to take it back", async ({
  page,
}) => {
  await page.goto(`/en/${KEY}/issues/1`);
  const root = page
    .locator('[data-slot="comment"]')
    .filter({ hasText: "Reaction root" });
  await expect(root).toBeVisible();

  await root.getByRole("button", { name: "Add reaction" }).click();
  const picker = page.locator('[data-slot="emoji-picker"]');
  await expect(picker).toBeVisible();
  await picker.getByRole("searchbox").fill("party");
  await picker.getByRole("gridcell", { name: "party popper" }).click();
  await expect(picker).toBeHidden();

  const pill = root.getByRole("button", { name: /reacted with 🎉/ });
  await expect(pill).toHaveAttribute("aria-pressed", "true");
  await expect(pill).toHaveText("🎉1");
  await expect(pill).toHaveAccessibleName("E2E Admin reacted with 🎉");

  // Saved, not only drawn: a reload shows it.
  await page.reload();
  await expect(pill).toHaveAttribute("aria-pressed", "true");

  await pill.click();
  await expect(pill).toHaveCount(0);
  await page.reload();
  await expect(root).toBeVisible();
  await expect(pill).toHaveCount(0);
});

test("reacts to a reply from the keyboard", async ({ page }) => {
  await page.goto(`/en/${KEY}/issues/1`);
  const reply = page
    .locator('[data-slot="comment"]')
    .filter({ hasText: "Reaction reply" });
  await expect(reply).toBeVisible();

  const add = reply.getByRole("button", { name: "Add reaction" });
  await add.focus();
  await page.keyboard.press("Enter");
  const search = page
    .locator('[data-slot="emoji-picker"]')
    .getByRole("searchbox");
  await expect(search).toBeFocused();
  await page.keyboard.type("thumbs up");
  // The list filters as you type; Enter picks the first match once it shows.
  await expect(
    page.locator('[data-slot="emoji-picker"]').getByRole("gridcell").first()
  ).toHaveAccessibleName(/^thumbs up$/i);
  await page.keyboard.press("Enter");

  const pill = reply.getByRole("button", { name: /reacted with 👍/ });
  await expect(pill).toHaveAttribute("aria-pressed", "true");
  // Focus goes back to the button that opened the picker.
  await expect(add).toBeFocused();

  await pill.focus();
  await page.keyboard.press("Enter");
  await expect(pill).toHaveCount(0);
});

// The picker is lazy-loaded: until its chunk arrives the popover shows a
// spinner placeholder, which must be the picker's own size (8 emoji columns
// plus the scrollbar gutter, whatever this browser's scrollbars take) so the
// popover does not shrink when the picker replaces it.
test("the picker's loading placeholder is the picker's size", async ({
  page,
}) => {
  let release = () => {};
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route(/\/assets\/reaction-picker-[^/]*\.js$/, async (route) => {
    await held;
    await route.continue();
  });
  await page.goto(`/en/${KEY}/issues/1`);
  const root = page
    .locator('[data-slot="comment"]')
    .filter({ hasText: "Reaction root" });
  await root.getByRole("button", { name: "Add reaction" }).first().click();
  const popover = page.locator('[data-slot="popover-content"]');
  await expect(popover.locator('[data-slot="spinner"]').first()).toBeVisible();
  // Past the open animation (it scales the popup).
  await expect
    .poll(async () => (await popover.boundingBox())?.height)
    .toBeGreaterThan(300);
  const loading = await popover.boundingBox();
  release();
  await expect(
    page.locator('[data-slot="emoji-picker"]').getByRole("gridcell").first()
  ).toBeVisible();
  const loaded = await popover.boundingBox();
  if (!loading || !loaded) throw new Error("no popover box");
  expect(Math.abs(loaded.width - loading.width)).toBeLessThanOrEqual(1);
  expect(Math.abs(loaded.height - loading.height)).toBeLessThanOrEqual(1);
});

import { expect, type Page, test } from "@playwright/test";
import { AUTH_FILE } from "./support";

test.use({ storageState: AUTH_FILE });

// A comment's ⋯ menu on the issue page: inline edit of one's own comment
// (Ctrl/⌘+Enter saves and shows "(edited)", Escape cancels), delete behind a
// confirm dialog (a root with replies leaves "Comment deleted" and keeps its
// replies; a leaf is gone), and permalinks (`?comment=<id>`) that open a
// collapsed thread and focus the comment, or toast when it is gone. The
// project is not linked to Jira, so Open in Jira never shows here; the menu
// per role is covered in tests/issue-comment-menu.test.tsx.

const KEY = `E${Date.now().toString(36).slice(-5).toUpperCase()}`;
const ids: Record<string, string> = {};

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
    const comment = async (body: string, parent?: string) => {
      const res = await context.request.post("/api/issues/add-comment", {
        data: { issueId, body, parentCommentId: parent && ids[parent] },
      });
      expect(await res.json()).toMatchObject({ success: true });
      const detail = await context.request.get(
        `/api/issues/get-issue-detail?projectKey=${KEY}&number=1`
      );
      const { comments } = (await detail.json()) as {
        comments: { id: string; body: string }[];
      };
      const created = comments.find((c) => c.body === body);
      if (!created) throw new Error(`no comment "${body}"`);
      ids[body] = created.id;
    };
    await comment("Edit me");
    await comment("Delete me");
    await comment("Kept reply", "Delete me");
    await comment("Leaf to delete");
    await comment("Busy root");
    for (const n of [1, 2, 3, 4, 5])
      await comment(`Busy reply ${n}`, "Busy root");
  } finally {
    await context.close();
  }
});

const commentCard = (page: Page, text: string) =>
  page.locator('[data-slot="comment"]').filter({ hasText: text });

async function openMenu(page: Page, text: string) {
  await commentCard(page, text)
    .getByRole("button", { name: "Comment actions" })
    .click();
  return page.getByRole("menu");
}

test("edits one's own comment inline: Ctrl+Enter saves, Escape cancels", async ({
  page,
}) => {
  await page.goto(`/en/${KEY}/issues/1`);
  const card = commentCard(page, "Edit me");
  await expect(card).toBeVisible();
  await expect(card).not.toContainText("(edited)");

  const menu = await openMenu(page, "Edit me");
  await menu.getByRole("menuitem", { name: "Edit" }).click();
  const editor = card.locator('[data-slot="comment-edit"] .ProseMirror');
  await expect(editor).toBeFocused();
  await page.keyboard.press("ControlOrMeta+a");
  await page.keyboard.type("Edit me, total fixed on staging");
  await page.keyboard.press("ControlOrMeta+Enter");
  await expect(editor).toBeHidden();
  await expect(card).toContainText("Edit me, total fixed on staging");
  const edited = card.locator('[data-slot="comment-edited"]');
  await expect(edited).toHaveText("(edited)");
  await expect(edited).toHaveAttribute("title", /^Edited /);

  // Escape drops a half-typed change.
  await (await openMenu(page, "Edit me"))
    .getByRole("menuitem", { name: "Edit" })
    .click();
  await expect(editor).toBeFocused();
  await page.keyboard.type(" and more");
  await page.keyboard.press("Escape");
  await expect(editor).toBeHidden();
  await expect(card).not.toContainText("and more");

  // The change survives a reload.
  await page.reload();
  await expect(commentCard(page, "Edit me")).toContainText(
    "Edit me, total fixed on staging"
  );
  await expect(
    commentCard(page, "Edit me").locator('[data-slot="comment-edited"]')
  ).toBeVisible();
});

test("deletes after a confirm: a root with replies leaves a tombstone, a leaf is gone", async ({
  page,
}) => {
  await page.goto(`/en/${KEY}/issues/1`);
  const thread = page
    .locator('[data-slot="comment-thread"]')
    .filter({ hasText: "Kept reply" });

  await (await openMenu(page, "Delete me"))
    .getByRole("menuitem", { name: "Delete" })
    .click();
  const dialog = page.getByRole("alertdialog");
  await expect(dialog).toContainText("Delete this comment?");
  await expect(dialog).toContainText("Its replies stay");
  await dialog.getByRole("button", { name: "Delete comment" }).click();
  await expect(dialog).toBeHidden();

  const tombstone = thread.locator('[data-slot="comment"]').first();
  await expect(tombstone).toContainText("Comment deleted");
  await expect(tombstone).not.toContainText("Delete me");
  await expect(thread).toContainText("Kept reply");
  // No Reply and no reactions on a tombstone; its menu keeps Copy link only.
  await expect(
    tombstone.getByRole("button", { name: /^Reply to / })
  ).toHaveCount(0);
  await expect(
    tombstone.getByRole("button", { name: "Add reaction" })
  ).toHaveCount(0);
  await tombstone.getByRole("button", { name: "Comment actions" }).click();
  await expect(page.getByRole("menuitem")).toHaveText(["Copy link"]);
  await page.keyboard.press("Escape");

  // Cancel keeps the comment; confirming removes a leaf for good.
  await (await openMenu(page, "Leaf to delete"))
    .getByRole("menuitem", { name: "Delete" })
    .click();
  await page
    .getByRole("alertdialog")
    .getByRole("button", { name: "Cancel" })
    .click();
  await expect(commentCard(page, "Leaf to delete")).toBeVisible();
  await (await openMenu(page, "Leaf to delete"))
    .getByRole("menuitem", { name: "Delete" })
    .click();
  await page
    .getByRole("alertdialog")
    .getByRole("button", { name: "Delete comment" })
    .click();
  await expect(commentCard(page, "Leaf to delete")).toHaveCount(0);
});

test("a permalink opens the collapsed thread and focuses the comment", async ({
  page,
  browserName,
  context,
}) => {
  const target = ids["Busy reply 1"];
  await page.goto(`/en/${KEY}/issues/1?comment=${target}`);
  const reply = page.locator(`#comment-${target}`);
  await expect(reply).toContainText("Busy reply 1");
  await expect(reply).toBeFocused();
  await expect(reply).toHaveAttribute("data-highlighted", "");
  await expect(page.getByRole("button", { name: /more replies/ })).toHaveCount(
    0
  );
  await expect(reply).toBeInViewport();
  // The highlight fades after a moment.
  await expect(reply).not.toHaveAttribute("data-highlighted", {
    timeout: 5000,
  });

  // Copy link writes that same URL.
  if (browserName === "chromium") {
    await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  }
  await (await openMenu(page, "Busy reply 1"))
    .getByRole("menuitem", { name: "Copy link" })
    .click();
  await expect(page.getByText("Link copied")).toBeVisible();
  if (browserName === "chromium") {
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(
      new URL(`/en/${KEY}/issues/1?comment=${target}`, page.url()).href
    );
  }

  // A comment that is gone: a toast, and the page as usual.
  await page.goto(
    `/en/${KEY}/issues/1?comment=00000000-0000-7000-8000-000000000000`
  );
  await expect(page.getByText("That comment no longer exists.")).toBeVisible();
  await expect(commentCard(page, "Busy root")).toBeVisible();
});

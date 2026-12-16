import { expect, test } from "@playwright/test";
import { ADMIN, AUTH_FILE } from "./support";

test.use({ storageState: AUTH_FILE });

// Comment replies on the issue page: replies sit indented under their root,
// more than three collapse behind "Show N more replies", and Reply is a
// keyboard-reachable button opening a composer. The composer mentions the
// root's author, except when that is the viewer (as here: the admin wrote
// the roots); the prefill for someone else is covered in
// tests/issue-detail-page.test.tsx.

const KEY = `R${Date.now().toString(36).slice(-5).toUpperCase()}`;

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
      expect(res.ok()).toBe(true);
      expect(await res.json()).toMatchObject({ success: true });
    };
    await comment("Busy thread root");
    await comment("Quiet root");
    const detail = await context.request.get(
      `/api/issues/get-issue-detail?projectKey=${KEY}&number=1`
    );
    const { comments } = (await detail.json()) as {
      comments: { id: string; body: string }[];
    };
    const busy = comments.find((c) => c.body === "Busy thread root");
    if (!busy) throw new Error("no root comment");
    for (const n of [1, 2, 3, 4, 5]) await comment(`Reply ${n}`, busy.id);
  } finally {
    await context.close();
  }
});

test("replies indent under their root, collapse past three, and Reply opens a composer", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto(`/en/${KEY}/issues/1`);

  const threads = page.locator('[data-slot="comment-thread"]');
  const busy = threads.filter({ hasText: "Busy thread root" });
  const quiet = threads.filter({ hasText: "Quiet root" });
  await expect(threads).toHaveCount(2);

  // Five replies: the last one shows, the other four behind the button.
  const replies = busy.locator('[data-slot="comment-replies"] > li');
  await expect(replies).toHaveCount(1);
  await expect(replies).toContainText("Reply 5");
  const more = busy.getByRole("button", { name: "Show 4 more replies" });
  await expect(more).toBeVisible();
  // By keyboard: the button unmounts once pressed, so focus must move to the
  // first reply it revealed rather than drop to the page (WCAG 2.4.3).
  await more.focus();
  await page.keyboard.press("Enter");
  await expect(replies).toHaveCount(5);
  await expect(replies.first()).toContainText("Reply 1");
  await expect(more).toBeHidden();
  await expect(replies.first()).toBeFocused();
  expect(
    await busy.evaluate((thread) => thread.contains(document.activeElement))
  ).toBe(true);

  // Indented: a reply starts right of its root.
  const rootCard = busy.locator('[data-slot="comment"]').first();
  const replyCard = replies.first().locator('[data-slot="comment"]');
  const rootBox = await rootCard.boundingBox();
  const replyBox = await replyCard.boundingBox();
  if (!rootBox || !replyBox) throw new Error("no comment boxes");
  expect(replyBox.x).toBeGreaterThan(rootBox.x + 16);

  // Replies carry no Reply action of their own: one per root.
  await expect(page.getByRole("button", { name: /^Reply to / })).toHaveCount(2);

  // Reply is a real button reached by keyboard; Enter opens the composer
  // with focus in it, and no mention of the viewer's own comment.
  const reply = quiet.getByRole("button", { name: `Reply to ${ADMIN.name}` });
  await reply.focus();
  await expect(reply).toBeFocused();
  await expect(reply).toHaveAttribute("aria-expanded", "false");
  await page.keyboard.press("Enter");
  await expect(reply).toHaveAttribute("aria-expanded", "true");
  const composer = quiet.locator('[data-slot="reply-composer"] .ProseMirror');
  await expect(composer).toBeFocused();
  await expect(composer).not.toContainText(`@${ADMIN.name}`);

  // Escape closes it and gives focus back to Reply.
  await page.keyboard.press("Escape");
  await expect(composer).toBeHidden();
  await expect(reply).toBeFocused();

  // Post one: it lands indented under the quiet root.
  await page.keyboard.press("Enter");
  await expect(composer).toBeFocused();
  await page.keyboard.type("Looks fixed on staging");
  await quiet
    .locator('[data-slot="reply-composer"]')
    .getByRole("button", { name: "Reply", exact: true })
    .click();
  const quietReplies = quiet.locator('[data-slot="comment-replies"] > li');
  await expect(quietReplies).toHaveCount(1);
  await expect(quietReplies).toContainText("Looks fixed on staging");
  await expect(
    quietReplies.getByRole("link", { name: `@${ADMIN.name}` })
  ).toHaveCount(0);
  await expect(composer).toBeHidden();
});

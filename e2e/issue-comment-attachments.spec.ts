import { expect, type Page, test } from "@playwright/test";
import postgres from "postgres";
import { AUTH_FILE } from "./support";

test.use({ storageState: AUTH_FILE });

// Files in a comment: a screenshot pasted into the composer shows as an
// image, a PDF picked with "Attach file" as a file chip; once posted both
// show in the comment and in the issue's Attachments list with an "in a
// comment" link that brings the comment into view. A comment whose Jira
// push failed shows "Not sent to Jira · Retry", and Retry sends it again.
// Uploads need object storage: run with E2E_S3_* naming one (a local
// Garage), else the upload test is skipped. There is no Jira here (the
// project is not linked), so the push state is set in the database.

const KEY = `F${Date.now().toString(36).slice(-5).toUpperCase()}`;
let issueId = "";

// A 1×1 PNG.
const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64"
);
const PDF = Buffer.from(
  "%PDF-1.4\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF\n",
  "utf8"
);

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
    issueId = ((await issue.json()) as { data: { id: string } }).data.id;
  } finally {
    await context.close();
  }
});

/** Paste `bytes` as a file into the composer's editing surface. */
async function pasteFile(
  page: Page,
  name: string,
  type: string,
  bytes: Buffer
) {
  const surface = page
    .locator('[data-slot="comment-composer"] .ProseMirror')
    .first();
  await surface.click();
  await surface.evaluate(
    (el, file) => {
      const data = new DataTransfer();
      data.items.add(
        new File(
          [Uint8Array.from(atob(file.base64), (c) => c.charCodeAt(0))],
          file.name,
          {
            type: file.type,
          }
        )
      );
      // Firefox empties the clipboardData of a synthetic ClipboardEvent,
      // so the DataTransfer is attached by hand.
      const event = new Event("paste", { bubbles: true, cancelable: true });
      Object.defineProperty(event, "clipboardData", { value: data });
      el.dispatchEvent(event);
    },
    { name, type, base64: bytes.toString("base64") }
  );
}

test("pastes a screenshot and attaches a PDF to a comment; both show in Attachments", async ({
  page,
}) => {
  test.skip(
    !process.env.E2E_S3_ENDPOINT,
    "needs object storage (E2E_S3_ENDPOINT, E2E_S3_BUCKET, E2E_S3_ACCESS_KEY, E2E_S3_SECRET_KEY)"
  );
  await page.goto(`/en/${KEY}/issues/1`);
  const composer = page.locator('[data-slot="comment-composer"]');
  await expect(composer).toBeVisible();

  await pasteFile(page, "checkout.png", "image/png", PNG);
  await expect(
    composer.locator('.ProseMirror img[src^="/api/issues/attachments/"]')
  ).toBeVisible();

  const chooser = page.waitForEvent("filechooser");
  await composer.getByRole("button", { name: "Attach file" }).click();
  await (await chooser).setFiles({
    name: "spec.pdf",
    mimeType: "application/pdf",
    buffer: PDF,
  });
  await expect(
    composer.locator('.ProseMirror a[href^="/api/issues/attachments/"]')
  ).toContainText("spec.pdf");

  await composer.locator(".ProseMirror").first().click();
  await page.keyboard.type("Total is off by one");
  await composer.getByRole("button", { name: "Comment", exact: true }).click();

  const card = page
    .locator('[data-slot="comment"]')
    .filter({ hasText: "Total is off by one" });
  await expect(card).toBeVisible();
  const image = card.locator('img[src^="/api/issues/attachments/"]');
  await expect(image).toBeVisible();
  // The image really loads from storage (not a broken icon).
  await expect
    .poll(() => image.evaluate((img: HTMLImageElement) => img.naturalWidth))
    .toBe(1);
  await expect(card.locator("a[data-attachment-chip]")).toHaveText(/spec\.pdf/);

  // The issue's Attachments list names both, each "in a comment", without
  // a delete button (the file goes with its comment).
  await page.reload();
  const listed = page
    .locator("li")
    .filter({ has: page.locator('[data-slot="attachment-comment-link"]') });
  await expect(listed).toHaveCount(2);
  await expect(listed.filter({ hasText: "checkout.png" })).toBeVisible();
  await expect(listed.filter({ hasText: "spec.pdf" })).toBeVisible();
  await expect(
    listed.first().getByRole("button", { name: "Delete", exact: true })
  ).toHaveCount(0);

  await listed
    .filter({ hasText: "spec.pdf" })
    .locator('[data-slot="attachment-comment-link"]')
    .click();
  const posted = page
    .locator('[data-slot="comment"]')
    .filter({ hasText: "Total is off by one" });
  await expect(posted).toHaveAttribute("data-highlighted", "");
  await expect(posted).toBeFocused();
});

test("Comment waits while a file is still uploading (button and Ctrl+Enter)", async ({
  page,
}) => {
  // The upload hangs until released, then fails: no object storage needed.
  let release = () => {};
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route("**/comment-attachments", async (route) => {
    await held;
    await route.fulfill({ status: 502, json: { error: "unavailable" } });
  });
  let posted = 0;
  page.on("request", (r) => {
    if (r.url().endsWith("/api/issues/add-comment")) posted++;
  });

  await page.goto(`/en/${KEY}/issues/1`);
  const composer = page.locator('[data-slot="comment-composer"]');
  const surface = composer.locator(".ProseMirror").first();
  await surface.click();
  await page.keyboard.type("Posted only after the upload");
  const post = composer.getByRole("button", { name: "Comment", exact: true });
  await expect(post).toBeEnabled();

  await pasteFile(page, "slow.png", "image/png", PNG);
  await expect(post).toBeDisabled();
  await surface.press("Control+Enter");
  await page.waitForTimeout(500);
  expect(posted).toBe(0);

  release();
  await expect(post).toBeEnabled();
  expect(posted).toBe(0);
});

test("a comment whose Jira push failed offers Retry, and Retry sends it again", async ({
  page,
}) => {
  const res = await page.request.post("/api/issues/add-comment", {
    data: { issueId, body: "Waiting on Jira" },
  });
  expect(await res.json()).toMatchObject({ success: true });
  const { id } = (await res.json()) as { id: string };
  const sql = postgres(process.env.DATABASE_URL ?? "", { max: 1 });
  try {
    await sql`update issue_comments
      set push_state = 'failed', push_error = 'jiraAttachmentUploadFailed'
      where id = ${id}`;
  } finally {
    await sql.end();
  }

  await page.goto(`/en/${KEY}/issues/1`);
  const card = page
    .locator('[data-slot="comment"]')
    .filter({ hasText: "Waiting on Jira" });
  const badge = card.locator('[data-slot="comment-push-state"]');
  await expect(badge).toContainText("Not sent to Jira");
  await expect(badge).toHaveAttribute(
    "title",
    "A file could not be uploaded to Jira, so the comment was not sent there."
  );

  const retried = page.waitForRequest(
    (r) =>
      r.url().endsWith("/api/issues/retry-comment-push") &&
      r.method() === "POST"
  );
  await badge.getByRole("button", { name: "Retry" }).click();
  expect((await retried).postDataJSON()).toEqual({ commentId: id });
  // Queued again: no longer "Not sent" (pending, or cleared once the job ran
  // and found no Jira link).
  await expect(card.getByText("Not sent to Jira")).toHaveCount(0);
});

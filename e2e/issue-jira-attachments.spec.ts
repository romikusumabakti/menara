import { randomUUID } from "node:crypto";
import { PutObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { expect, test } from "@playwright/test";
import postgres from "postgres";
import { AUTH_FILE } from "./support";

test.use({ storageState: AUTH_FILE });

// A mirrored issue lists its Jira attachments next to Menara uploads, with a
// Jira badge, a preview for images and no delete. There is no Jira in e2e (the
// project is not linked), so loading the bytes fails and the page says so,
// unless Menara has its own copy of the file. That test needs object storage:
// run with E2E_S3_* naming one (a local Garage), else it is skipped.

const KEY = `J${Date.now().toString(36).slice(-5).toUpperCase()}`;
// Unique per run like KEY: jira_key is unique, and a CI retry reruns beforeAll.
const JIRA_KEY = `BETA${KEY}-7`;
let projectId = "";

// A 1×1 PNG.
const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64"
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
    projectId = ((await project.json()) as { data: { id: string } }).data.id;
    const issue = await context.request.post("/api/issues/create-issue", {
      data: { data: { projectId, title: "Mirrored issue" } },
    });
    expect(issue.ok()).toBe(true);
  } finally {
    await context.close();
  }
  const sql = postgres(process.env.DATABASE_URL ?? "", { max: 1 });
  try {
    await sql`update issues set jira_key = ${JIRA_KEY}, jira_synced_at = now()
      where project_id = ${projectId} and number = 1`;
    await sql`insert into issue_jira_attachments
        (issue_id, jira_attachment_id, filename, mime, size_bytes)
      select id, '910001', 'screenshot.png', 'image/png', 2048
      from issues where project_id = ${projectId} and number = 1`;
    // A comment the sync mirrored with a file chip and an inline image.
    await sql`insert into issue_comments (issue_id, body, jira_comment_id, origin)
      select id,
        '[📎 notes.xlsx](/api/issues/jira-attachments/910002/content?issue=' || id
          || ')' || chr(10) || chr(10)
          || '![screenshot.png](/api/issues/jira-attachments/910001/content?issue='
          || id || '&inline=1)',
        ${`${KEY}-c1`}, 'jira'
      from issues where project_id = ${projectId} and number = 1`;
  } finally {
    await sql.end();
  }
});

test("a mirrored issue lists its Jira attachment with a badge and a preview", async ({
  page,
}) => {
  await page.goto(`/en/${KEY}/issues/1`);
  const row = page.getByRole("listitem").filter({ hasText: "screenshot.png" });
  await expect(row).toBeVisible();
  await expect(row.getByText("Jira", { exact: true })).toBeVisible();
  await expect(row.getByRole("button", { name: "Delete" })).toHaveCount(0);
  await expect(row.getByRole("button", { name: "Preview" })).toBeVisible();

  // Downloaded through fetch, so the refusal shows as a toast.
  await row.getByRole("button", { name: "Download" }).click();
  await expect(
    page.getByText("Couldn't load this attachment from Jira.")
  ).toBeVisible();
});

test("a Jira image that cannot be loaded says so in the preview", async ({
  page,
}) => {
  await page.goto(`/en/${KEY}/issues/1`);
  const row = page.getByRole("listitem").filter({ hasText: "screenshot.png" });
  await row.getByRole("button", { name: "Preview" }).click();
  await expect(
    page
      .getByRole("dialog")
      .getByText("Couldn't load this attachment from Jira.")
  ).toBeVisible();
});

test("a synced comment shows its Jira file as a chip and its image inline", async ({
  page,
}) => {
  await page.goto(`/en/${KEY}/issues/1`);
  const chip = page.locator("a[data-attachment-chip]");
  await expect(chip).toHaveText("notes.xlsx");
  await expect(chip).toHaveAttribute("download", "");
  await expect(chip).toHaveAttribute(
    "href",
    /\/api\/issues\/jira-attachments\/910002\/content\?issue=/
  );
  await expect(
    page.getByRole("img", { name: "screenshot.png" })
  ).toHaveAttribute(
    "src",
    /\/api\/issues\/jira-attachments\/910001\/content\?issue=.+&inline=1/
  );
});

test("a file copied to Menara's storage previews with the project unlinked", async ({
  page,
}) => {
  const {
    E2E_S3_ENDPOINT: endpoint,
    E2E_S3_BUCKET: bucket,
    E2E_S3_ACCESS_KEY: accessKeyId = "",
    E2E_S3_SECRET_KEY: secretAccessKey = "",
  } = process.env;
  test.skip(
    !endpoint,
    "needs object storage (E2E_S3_ENDPOINT, E2E_S3_BUCKET, E2E_S3_ACCESS_KEY, E2E_S3_SECRET_KEY)"
  );
  const storageKey = `issues/${randomUUID()}`;
  await new S3Client({
    endpoint,
    region: "garage",
    forcePathStyle: true,
    credentials: { accessKeyId, secretAccessKey },
  }).send(
    new PutObjectCommand({
      Bucket: bucket,
      Key: storageKey,
      Body: PNG,
      ContentType: "image/png",
    })
  );
  const sql = postgres(process.env.DATABASE_URL ?? "", { max: 1 });
  try {
    await sql`insert into issue_jira_attachments
        (issue_id, jira_attachment_id, filename, mime, size_bytes, storage_key)
      select id, '910003', 'copied.png', 'image/png', ${PNG.byteLength}, ${storageKey}
      from issues where project_id = ${projectId} and number = 1`;
  } finally {
    await sql.end();
  }

  await page.goto(`/en/${KEY}/issues/1`);
  const row = page.getByRole("listitem").filter({ hasText: "copied.png" });
  await expect(row.getByText("Jira", { exact: true })).toBeVisible();
  await row.getByRole("button", { name: "Preview" }).click();
  const image = page.getByRole("dialog").getByRole("img");
  await expect(image).toBeVisible();
  // The image really loads from storage (not a broken icon).
  await expect
    .poll(() => image.evaluate((img: HTMLImageElement) => img.naturalWidth))
    .toBe(1);
});

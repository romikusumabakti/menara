import { expect, test } from "@playwright/test";
import postgres from "postgres";
import { AUTH_FILE } from "./support";

test.use({ storageState: AUTH_FILE, viewport: { width: 1440, height: 900 } });

// The edit page is a canvas: the title sits where the read view's title sits,
// and leaving with unsaved edits asks first. The unsaved-changes guard and the
// router's history handling only behave for real in a browser.

const COLLECTION = "e2e-canvas";
const FIRST = "e2e-canvas-first";
const SECOND = "e2e-canvas-second";

function db() {
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error("DATABASE_URL is not set");
  return postgres(url, { max: 1, onnotice: () => {} });
}

test.beforeAll(async () => {
  const sql = db();
  try {
    const [admin] = await sql`select id from users order by created_at limit 1`;
    const [col] = await sql`insert into knowledge_collections (name, rank)
      values (${COLLECTION}, 'a8') returning id`;
    for (const [slug, title] of [
      [FIRST, "Canvas first"],
      [SECOND, "Canvas second"],
    ] as const) {
      await sql`insert into knowledge_documents
        (collection_id, title, slug, content, content_text, rank, published_at, created_by_id)
        values (${col?.id}, ${title}, ${slug}, ${"Plain body text."}, ${"Plain body text."},
          ${`a${slug.length}`}, now(), ${admin?.id})`;
    }
  } finally {
    await sql.end();
  }
});

test.afterAll(async () => {
  const sql = db();
  try {
    await sql`delete from knowledge_collections where name = ${COLLECTION}`;
  } finally {
    await sql.end();
  }
});

/** Fails the test if the browser raises any native dialog (beforeunload included). */
function trapNativeDialogs(page: import("@playwright/test").Page) {
  const seen: string[] = [];
  page.on("dialog", async (dialog) => {
    seen.push(dialog.type());
    await dialog.dismiss();
  });
  return seen;
}

async function openEditor(page: import("@playwright/test").Page) {
  await page.goto(`/en/knowledge/${FIRST}/edit`);
  const title = page.getByRole("textbox", { name: "Title" });
  await expect(title).toHaveValue("Canvas first");
  return title;
}

async function makeDirty(page: import("@playwright/test").Page) {
  const title = page.getByRole("textbox", { name: "Title" });
  await title.click();
  await title.press("End");
  await title.pressSequentially(" edited");
  await expect(page.getByText("Unsaved changes")).toBeVisible();
}

const leaveDialog = (page: import("@playwright/test").Page) =>
  page.getByRole("alertdialog").or(page.getByRole("dialog"));

test("the title keeps its position from the read view to the edit view", async ({
  page,
}) => {
  await page.goto(`/en/knowledge/${FIRST}`);
  const heading = page.getByRole("heading", { level: 1, name: "Canvas first" });
  await expect(heading).toBeVisible();
  const readY = (await heading.boundingBox())?.y ?? Number.NaN;

  await page.locator(`a[href$="/edit"]`).first().click();
  const title = page.getByRole("textbox", { name: "Title" });
  await expect(title).toHaveValue("Canvas first");
  const editY = (await title.boundingBox())?.y ?? Number.NaN;

  expect(Math.abs(editY - readY)).toBeLessThanOrEqual(4);
});

test("typing shows the unsaved changes indicator", async ({ page }) => {
  await openEditor(page);
  await expect(page.getByText("Unsaved changes")).toHaveCount(0);
  await makeDirty(page);
});

test("a sidebar link asks first; Stay keeps the page, Leave navigates", async ({
  page,
}) => {
  const native = trapNativeDialogs(page);
  await openEditor(page);
  await makeDirty(page);

  await page.getByRole("link", { name: "Canvas second" }).first().click();
  const dialog = leaveDialog(page);
  await expect(dialog.getByText("Discard unsaved changes?")).toBeVisible();

  await dialog.getByRole("button", { name: "Stay" }).click();
  await expect(dialog).toHaveCount(0);
  await expect(page).toHaveURL(new RegExp(`${FIRST}/edit$`));
  await expect(page.getByText("Unsaved changes")).toBeVisible();

  await page.getByRole("link", { name: "Canvas second" }).first().click();
  await leaveDialog(page).getByRole("button", { name: "Leave" }).click();
  await expect(page).toHaveURL(new RegExp(`${SECOND}$`));
  expect(native).toEqual([]);
});

test("browser back while dirty asks exactly once and raises no native dialog", async ({
  page,
}) => {
  const native = trapNativeDialogs(page);
  await page.goto(`/en/knowledge/${FIRST}`);
  await page.locator(`a[href$="/edit"]`).first().click();
  await expect(page).toHaveURL(new RegExp(`${FIRST}/edit$`));
  await makeDirty(page);

  await page.goBack();
  const dialog = page.getByRole("alertdialog").or(page.getByRole("dialog"));
  await expect(dialog.getByText("Discard unsaved changes?")).toHaveCount(1);
  await expect(page.getByText("Discard unsaved changes?")).toHaveCount(1);

  // Stay: history is restored to the edit page and the edits are still there.
  await dialog.getByRole("button", { name: "Stay" }).click();
  await expect(page.getByText("Discard unsaved changes?")).toHaveCount(0);
  await expect(page).toHaveURL(new RegExp(`${FIRST}/edit$`));
  await expect(page.getByText("Unsaved changes")).toBeVisible();

  await page.goBack();
  await expect(page.getByText("Discard unsaved changes?")).toHaveCount(1);
  await dialog.getByRole("button", { name: "Leave" }).click();
  await expect(page).toHaveURL(new RegExp(`${FIRST}$`));
  await expect(page.getByText("Discard unsaved changes?")).toHaveCount(0);
  expect(native).toEqual([]);
});

test("Ctrl+S saves, clears the indicator and leaves without a dialog", async ({
  page,
}) => {
  const native = trapNativeDialogs(page);
  await openEditor(page);
  await makeDirty(page);

  await page.keyboard.press("ControlOrMeta+s");
  // Saving a new title also renames the slug, so only the "/edit" is dropped.
  await expect(page).toHaveURL(/\/knowledge\/canvas-first-edited$/);
  await expect(page.getByText("Discard unsaved changes?")).toHaveCount(0);
  await expect(
    page.getByRole("heading", { level: 1, name: "Canvas first edited" })
  ).toBeVisible();

  // The saved title is the new baseline: back in the editor it is clean, and
  // leaving needs no confirmation.
  await page.locator(`a[href$="/edit"]`).first().click();
  await expect(page.getByRole("textbox", { name: "Title" })).toHaveValue(
    "Canvas first edited"
  );
  await expect(page.getByText("Unsaved changes")).toHaveCount(0);
  await page.getByRole("link", { name: "Canvas second" }).first().click();
  await expect(page).toHaveURL(new RegExp(`${SECOND}$`));
  await expect(page.getByText("Discard unsaved changes?")).toHaveCount(0);
  expect(native).toEqual([]);
});

test("the new document page uses the canvas and asks before losing a title", async ({
  page,
}) => {
  await page.goto("/en/knowledge/new");
  const title = page.getByRole("textbox", { name: "Title" });
  await expect(title).toBeVisible();
  expect(await title.evaluate((el) => el.tagName)).toBe("TEXTAREA");
  await expect(page.getByText("Title", { exact: true })).toHaveCount(0);
  await expect(page.getByText("Unsaved changes")).toHaveCount(0);

  await title.fill("Draft only a title");
  await expect(page.getByText("Unsaved changes")).toBeVisible();

  await page.getByRole("link", { name: "Canvas second" }).first().click();
  await expect(
    leaveDialog(page).getByText("Discard unsaved changes?")
  ).toBeVisible();
  await leaveDialog(page).getByRole("button", { name: "Stay" }).click();
  await expect(page).toHaveURL(/\/knowledge\/new$/);
});

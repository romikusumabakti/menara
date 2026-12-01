import { expect, test } from "@playwright/test";
import postgres from "postgres";
import { AUTH_FILE } from "./support";

test.use({ storageState: AUTH_FILE, viewport: { width: 1440, height: 900 } });

// The document page's "On this page" rail stays on screen while the document
// scrolls, and follows the open document. jsdom has no layout, so sticky
// positioning can only be checked here.

const COLLECTION = "e2e-toc";

function db() {
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error("DATABASE_URL is not set");
  return postgres(url, { max: 1, onnotice: () => {} });
}

const body = (title: string) =>
  Array.from(
    { length: 6 },
    (_, i) =>
      `## ${title} section ${i + 1}\n\n${"Lorem ipsum dolor sit amet. ".repeat(40)}`
  ).join("\n\n");

test.beforeAll(async () => {
  const sql = db();
  try {
    const [admin] = await sql`select id from users order by created_at limit 1`;
    const [col] = await sql`insert into knowledge_collections (name, rank)
      values (${COLLECTION}, 'a9') returning id`;
    for (const [slug, title] of [
      ["e2e-toc-first", "Toc first"],
      ["e2e-toc-second", "Toc second"],
    ] as const) {
      await sql`insert into knowledge_documents
        (collection_id, title, slug, content, content_text, rank, published_at, created_by_id)
        values (${col?.id}, ${title}, ${slug}, ${body(title)}, ${body(title)},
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

test("the table of contents stays on screen while the document scrolls", async ({
  page,
}) => {
  await page.goto("/en/knowledge/e2e-toc-first");
  const toc = page.getByRole("navigation").filter({ hasText: "On this page" });
  await expect(toc).toBeInViewport();
  await page.mouse.move(900, 500);
  await page.mouse.wheel(0, 3000);
  await expect
    .poll(() =>
      page.evaluate(
        () =>
          document.getElementById("doc-body")?.closest("[data-scroll-shadow]")
            ?.scrollTop ?? 0
      )
    )
    .toBeGreaterThan(1000);
  await expect(toc).toBeInViewport();
});

test("the table of contents follows the open document", async ({ page }) => {
  await page.goto("/en/knowledge/e2e-toc-first");
  const toc = page.getByRole("navigation").filter({ hasText: "On this page" });
  await expect(toc.getByText("Toc first section 1")).toBeVisible();
  await page.getByRole("link", { name: "Toc second" }).first().click();
  await expect(page).toHaveURL(/e2e-toc-second$/);
  await expect(toc.getByText("Toc second section 1")).toBeVisible();
  await expect(toc.getByText("Toc first section 1")).toHaveCount(0);
});

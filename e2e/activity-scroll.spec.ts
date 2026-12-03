import { expect, test } from "@playwright/test";
import postgres from "postgres";
import { AUTH_FILE } from "./support";

test.use({ storageState: AUTH_FILE });

// A long Activity feed must scroll inside the app's scrolling <main>. An
// `overflow-hidden` flex child of <main> without `shrink-0` collapses to the
// viewport instead, which jsdom cannot see.

// More than one page (50), so a second page loads on scroll.
const ROWS = 60;
const MARK = "e2e-activity-scroll";

function db() {
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error("DATABASE_URL is not set");
  return postgres(url, { max: 1, onnotice: () => {} });
}

test.beforeAll(async () => {
  const sql = db();
  try {
    for (let i = 0; i < ROWS; i++) {
      await sql`insert into activity_log (action, data)
        values ('profile.updated', ${sql.json({ mark: MARK })})`;
    }
  } finally {
    await sql.end();
  }
});

test.afterAll(async () => {
  const sql = db();
  try {
    await sql`delete from activity_log where data->>'mark' = ${MARK}`;
  } finally {
    await sql.end();
  }
});

test("a long activity feed scrolls inside main", async ({ page }) => {
  await page.goto("/en/admin/activity");
  const main = page.locator("#main-content");
  const feed = main.locator("ul").first();
  await expect(feed.locator("li").first()).toBeVisible();

  const overflows = await main.evaluate(
    (el) => el.scrollHeight > el.clientHeight
  );
  expect(overflows).toBe(true);

  await expect(page.getByRole("button", { name: "Load more" })).toHaveCount(0);
  await expect(page.getByText(/^\d[\d,]* events$/)).toBeVisible();

  // Scrolling to the end loads the next page on its own (other specs add
  // rows too, so no exact count).
  await expect
    .poll(
      async () => {
        await main.evaluate((el) => el.scrollTo(0, el.scrollHeight));
        return feed.locator("li").count();
      },
      { timeout: 15_000 }
    )
    .toBeGreaterThan(50);
});

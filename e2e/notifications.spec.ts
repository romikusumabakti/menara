import { expect, test } from "@playwright/test";
import IORedis from "ioredis";
import postgres from "postgres";
import { ADMIN, AUTH_FILE } from "./support";

test.use({ storageState: AUTH_FILE });

// The live inbox, the Account → Notifications tab and the PWA files, in a real
// browser. Push permission and subscription are not covered here: headless
// Chromium has no push service, so unit tests cover them.

/**
 * A row for the admin written straight into the e2e database and announced on
 * the same Valkey channel the server publishes to. This is exactly what
 * another server process (or the worker) does when it creates a notification,
 * so the open page hears it through the real SSE stream. Creating a second
 * signed-in user is not possible here (sign-up is closed after setup).
 */
async function notifyAdminFromAnotherProcess(title: string) {
  const sql = postgres(process.env.DATABASE_URL ?? "", {
    max: 1,
    onnotice: () => {},
  });
  const redis = new IORedis(process.env.REDIS_URL ?? "");
  try {
    const [user] = await sql<{ id: string }[]>`
      select id from users where email = ${ADMIN.email}`;
    if (!user) throw new Error("The admin row is missing");
    const [row] = await sql<{ id: string }[]>`
      insert into notifications (user_id, type, data, href)
      values (${user.id}, 'issue_assigned',
        ${sql.json({ key: "ACME", number: 7, title })}, '/ACME/issues/7')
      returning id`;
    if (!row) throw new Error("The notification was not inserted");
    await redis.publish(
      "notifications",
      JSON.stringify({ userId: user.id, id: row.id })
    );
  } finally {
    redis.disconnect();
    await sql.end();
  }
}

test("a notification created while the page is open shows in the bell without a reload", async ({
  page,
}) => {
  await page.goto("/en");
  const bell = page.getByRole("button", { name: "Notifications" });
  await expect(bell).toBeVisible();

  const badge = bell.locator("span").filter({ hasText: /^\d+\+?$/ });
  const before = (await badge.count()) ? Number(await badge.textContent()) : 0;

  // Let the stream connect before announcing, or the message could be missed.
  await page.waitForTimeout(1500);
  await notifyAdminFromAnotherProcess("Live bell check");

  await expect(badge).toHaveText(String(before + 1));
  await bell.click();
  await expect(page.getByText("Live bell check")).toBeVisible();
});

test("Account → Notifications push switches persist across a reload", async ({
  page,
}) => {
  await page.goto("/en/account?tab=notifications");
  const sw = page.getByRole("switch", { name: "My task succeeds" });
  await expect(sw).toBeVisible();
  const was = (await sw.getAttribute("aria-checked")) === "true";

  const saved = page.waitForResponse(
    (r) => r.request().method() !== "GET" && r.url().includes("/notifications")
  );
  await sw.click();
  await saved;
  await expect(sw).toHaveAttribute("aria-checked", String(!was));

  await page.reload();
  const again = page.getByRole("switch", { name: "My task succeeds" });
  await expect(again).toHaveAttribute("aria-checked", String(!was));
  await expect(page.getByText("This device")).toBeVisible();

  // Put it back so reruns start from the same state.
  await again.click();
  await expect(again).toHaveAttribute("aria-checked", String(was));
});

test("the manifest and the service worker are served as files, not the app shell", async ({
  request,
}) => {
  const manifest = await request.get("/manifest.webmanifest");
  expect(manifest.ok()).toBe(true);
  const json = (await manifest.json()) as {
    name?: string;
    icons?: { src: string }[];
  };
  expect(json.name).toBeTruthy();
  expect((json.icons ?? []).length).toBeGreaterThan(0);
  const icon = await request.get(json.icons?.[0]?.src ?? "");
  expect(icon.ok()).toBe(true);
  expect(icon.headers()["content-type"]).toContain("image/");

  const sw = await request.get("/sw.js");
  expect(sw.ok()).toBe(true);
  expect(sw.headers()["content-type"]).toMatch(/javascript/);
  expect(sw.headers()["cache-control"]).toContain("no-cache");
  expect(sw.headers()["service-worker-allowed"]).toBe("/");
  expect(await sw.text()).not.toContain("<!doctype html");
});

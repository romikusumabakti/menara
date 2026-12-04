import { expect, type Response, test } from "@playwright/test";
import IORedis from "ioredis";
import postgres from "postgres";
import { ADMIN, AUTH_FILE } from "./support";

test.use({ storageState: AUTH_FILE });

// The live inbox, the Account → Notifications tab and the PWA files, in a real
// browser. Push permission and subscription are not covered here: headless
// Chromium has no push service, so unit tests cover them.

function requireEnv(name: "DATABASE_URL" | "REDIS_URL") {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is not set`);
  return value;
}

/**
 * A row for the admin written straight into the e2e database, as another
 * server process or the worker would. Creating a second signed-in user is not
 * possible here (sign-up is closed after setup). Returns the ids to announce.
 */
async function insertAdminNotification(title: string) {
  const sql = postgres(requireEnv("DATABASE_URL"), {
    max: 1,
    onnotice: () => {},
  });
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
    return { userId: user.id, id: row.id };
  } finally {
    await sql.end();
  }
}

/** Announce a row on the channel the server publishes to; no replay if missed. */
async function announce(message: { userId: string; id: string }) {
  const redis = new IORedis(requireEnv("REDIS_URL"));
  try {
    await redis.publish("notifications", JSON.stringify(message));
  } finally {
    redis.disconnect();
  }
}

async function deleteNotification(id: string) {
  const sql = postgres(requireEnv("DATABASE_URL"), {
    max: 1,
    onnotice: () => {},
  });
  try {
    await sql`delete from notifications where id = ${id}`;
  } finally {
    await sql.end();
  }
}

test("a notification created while the page is open shows in the bell without a reload", async ({
  page,
}) => {
  const title = `Live bell check ${Date.now()}`;
  const streamOpen = page.waitForResponse((r) =>
    r.url().includes("/api/notifications/stream")
  );
  await page.goto("/en");
  await streamOpen;
  const bell = page.getByRole("button", { name: "Notifications" });
  await expect(bell).toBeVisible();

  const message = await insertAdminNotification(title);
  try {
    // Pub/sub has no replay, so re-announce the same row until the page hears
    // it; the bell opens once and the item appears when the list refetches.
    await bell.click();
    const item = page.getByText(title);
    await expect(async () => {
      await announce(message);
      await expect(item).toBeVisible({ timeout: 2000 });
    }).toPass();
  } finally {
    await deleteNotification(message.id);
  }
});

test("Account → Notifications push switches persist across a reload", async ({
  page,
}) => {
  await page.goto("/en/account?tab=notifications");
  const sw = page.getByRole("switch", { name: "My task succeeds" });
  await expect(sw).toBeVisible();
  const was = (await sw.getAttribute("aria-checked")) === "true";

  const isSave = (r: Response) =>
    r.request().method() === "PUT" &&
    r.url().includes("/notifications/preferences");
  const saved = page.waitForResponse(isSave);
  await sw.click();
  await saved;
  await expect(sw).toHaveAttribute("aria-checked", String(!was));

  await page.reload();
  const again = page.getByRole("switch", { name: "My task succeeds" });
  await expect(again).toHaveAttribute("aria-checked", String(!was));
  await expect(page.getByText("This device")).toBeVisible();

  // Put it back so reruns start from the same state.
  const restored = page.waitForResponse(isSave);
  await again.click();
  await restored;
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

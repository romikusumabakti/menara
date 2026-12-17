import { expect, test } from "@playwright/test";
import postgres from "postgres";
import { AUTH_FILE } from "./support";

test.use({ storageState: AUTH_FILE });

// The Disk column on /servers and the disk card on the server page, read from
// a stored check. No SSH happens: the check result is written straight to the
// e2e database, which is what the scheduled check would have stored.

const RUN = Math.random().toString(36).slice(2, 8);
const GIB = 1024 ** 3;

test("a critical disk shows in the servers list and on the server page", async ({
  page,
  request,
}) => {
  const name = `E2E disk server ${RUN}`;
  const created = await request.post("/api/servers/create-server", {
    data: {
      data: {
        name,
        host: "192.0.2.40",
        username: "ops",
        password: "secret",
      },
    },
  });
  expect(created.ok()).toBe(true);
  const serverId = ((await created.json()) as { data: { id: string } }).data.id;

  const disk = {
    checkedAt: new Date().toISOString(),
    status: "critical",
    mounts: [
      {
        mount: "/data",
        paths: ["/data/backups"],
        totalBytes: 100 * GIB,
        freeBytes: 1 * GIB,
        checkedAt: new Date().toISOString(),
      },
    ],
  };
  const sql = postgres(process.env.DATABASE_URL ?? "", {
    max: 1,
    onnotice: () => {},
  });
  try {
    await sql`update servers set disk = ${sql.json(disk)} where id = ${serverId}`;
  } finally {
    await sql.end();
  }

  await page.goto("/en/servers");
  // The list fills the page and renders only the rows in view: with the
  // servers earlier specs created, this one can sit past them. Search for it,
  // as a person would.
  await page.getByPlaceholder("Search by name").fill(name);
  const row = page.getByRole("row").filter({ hasText: name });
  await expect(row.locator('[data-disk-status="critical"]')).toBeVisible();
  await expect(row.getByText("1 GB free")).toBeVisible();

  await page.goto(`/en/servers/${serverId}`);
  await expect(page.getByText("Disk space", { exact: true })).toBeVisible();
  await expect(page.getByText("/data", { exact: true })).toBeVisible();
  await expect(page.getByText("Critical", { exact: true })).toBeVisible();
});

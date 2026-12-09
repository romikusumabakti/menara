import { expect, type Page, test } from "@playwright/test";
import postgres from "postgres";
import { AUTH_FILE } from "./support";

test.use({ storageState: AUTH_FILE });

// The alert action is a real grid column: the button never sits on top of the
// text, however long the localized label is. Checked on the environment
// dashboard's disk banner, which uses AlertAction for a single affected server
// and per-line buttons for several. Check results are written straight to the
// e2e database; no SSH happens.

const RUN = Math.random().toString(36).slice(2, 6);
const GIB = 1024 ** 3;

type Seeded = { key: string; slug: string };

async function seedEnvironment(
  page: Page,
  tag: string,
  criticalServers: number
): Promise<Seeded> {
  const key = `AA${tag}${RUN.replace(/[0-9]/g, "X")}`.toUpperCase();
  const request = page.request;
  const project = await request.post("/api/project-catalog/add-project", {
    data: { data: { name: `E2E alert ${tag} ${RUN}`, key } },
  });
  expect(project.ok()).toBe(true);
  const projectId = ((await project.json()) as { data: { id: string } }).data
    .id;

  const serverIds: string[] = [];
  for (let i = 0; i < 2; i++) {
    const server = await request.post("/api/servers/create-server", {
      data: {
        data: {
          name: `E2E alert server ${tag} ${i} ${RUN}`,
          host: `192.0.2.${70 + i}`,
          username: "ops",
          password: "secret",
        },
      },
    });
    expect(server.ok()).toBe(true);
    serverIds.push(((await server.json()) as { data: { id: string } }).data.id);
  }

  const env = await request.post("/api/environments/create-environment", {
    data: {
      data: {
        projectId,
        name: "Staging",
        host: "192.0.2.70:8080",
        url: "https://staging.example.com",
        dbServerId: serverIds[0],
        dbServiceType: "docker",
        dbServiceName: "db",
        dbType: "postgres",
        dbName: "app",
        dbBackupPath: "/backups",
        backendServerId: serverIds[1],
        backendServiceType: "docker",
        backendServiceName: "api",
        frontendServerId: serverIds[0],
        frontendServiceType: "docker",
        frontendServiceName: "web",
      },
    },
  });
  expect(env.ok()).toBe(true);
  const slug = ((await env.json()) as { data: { slug: string } }).data.slug;

  const sql = postgres(process.env.DATABASE_URL ?? "", {
    max: 1,
    onnotice: () => {},
  });
  try {
    for (const [i, id] of serverIds.entries()) {
      const critical = i < criticalServers;
      const now = new Date().toISOString();
      const disk = {
        checkedAt: now,
        status: critical ? "critical" : "ok",
        mounts: [
          {
            mount: "/data",
            paths: ["/data/backups"],
            totalBytes: 100 * GIB,
            freeBytes: (critical ? 1 : 80) * GIB,
            checkedAt: now,
          },
        ],
      };
      await sql`update servers set disk = ${sql.json(disk)} where id = ${id}`;
    }
  } finally {
    await sql.end();
  }
  return { key, slug };
}

function intersects(
  a: { x: number; y: number; width: number; height: number },
  b: { x: number; y: number; width: number; height: number }
) {
  return (
    a.x < b.x + b.width &&
    b.x < a.x + a.width &&
    a.y < b.y + b.height &&
    b.y < a.y + a.height
  );
}

let single: Seeded;
let several: Seeded;

test.beforeAll(async ({ browser }) => {
  const context = await browser.newContext({ storageState: AUTH_FILE });
  const page = await context.newPage();
  single = await seedEnvironment(page, "S", 1);
  several = await seedEnvironment(page, "M", 2);
  await context.close();
});

for (const locale of ["en", "id"]) {
  for (const width of [375, 1254]) {
    test(`alert action never overlaps the text (${locale}, ${width}px)`, async ({
      page,
    }) => {
      await page.setViewportSize({ width, height: 800 });
      await page.goto(`/${locale}/${single.key}/${single.slug}`);
      const banner = page.locator("[data-disk-banner]");
      await expect(banner).toBeVisible();
      const description = banner.locator('[data-slot="alert-description"]');
      const action = banner.locator('[data-slot="alert-action"]');
      const title = banner.locator('[data-slot="alert-title"]');
      await expect(action).toBeVisible();

      const d = await description.boundingBox();
      const a = await action.boundingBox();
      const t = await title.boundingBox();
      expect(d && a && t).toBeTruthy();
      expect(intersects(d!, a!)).toBe(false);
      expect(Math.abs(a!.y - t!.y)).toBeLessThanOrEqual(4);
    });
  }
}

test("two servers keep per-line buttons", async ({ page }) => {
  await page.goto(`/en/${several.key}/${several.slug}`);
  const banner = page.locator("[data-disk-banner]");
  await expect(banner).toBeVisible();
  await expect(banner.locator('[data-slot="alert-action"]')).toHaveCount(0);
  const lines = banner.locator("li");
  await expect(lines).toHaveCount(2);
  for (let i = 0; i < 2; i++) {
    await expect(lines.nth(i).getByRole("button")).toHaveCount(1);
  }
});

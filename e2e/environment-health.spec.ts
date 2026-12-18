import { expect, test } from "@playwright/test";
import postgres from "postgres";
import { AUTH_FILE } from "./support";

test.use({ storageState: AUTH_FILE });

// The status dot on the project landing: one seeded environment per health
// status. Health is written straight to the column (the sweep needs real
// servers); the page only has to word and draw what is stored.

const RUN = Math.random().toString(36).slice(2, 6);
const KEY = `HL${RUN.replace(/[0-9]/g, "X").toUpperCase()}`;

const minutesAgo = (n: number) =>
  new Date(Date.now() - n * 60_000).toISOString();
const latest = (checks: unknown[]) => ({ checkedAt: minutesAgo(3), checks });
const base = (status: string, checks: unknown[], over: object = {}) => ({
  status,
  since: minutesAgo(30),
  checkedAt: minutesAgo(3),
  latest: latest(checks),
  ...over,
});

const HEALTH = {
  Up: base("up", [{ kind: "url", ok: true }]),
  Down: base("down", [
    { kind: "url", ok: false, code: "refused" },
    { kind: "service", role: "backend", state: "stopped" },
  ]),
  Unknown: base("unknown", [
    { kind: "service", role: "backend", state: "unknown" },
  ]),
  Stopped: base("stopped", [], {
    stoppedOnPurpose: [
      { role: "backend", byUserId: null, at: minutesAgo(120) },
    ],
  }),
} as const;

const ids: string[] = [];
let projectId = "";
let sql: ReturnType<typeof postgres> | undefined;

test.beforeAll(async ({ request }) => {
  const project = await request.post("/api/project-catalog/add-project", {
    data: { data: { name: `E2E Health ${RUN}`, key: KEY } },
  });
  expect(project.ok()).toBe(true);
  projectId = ((await project.json()) as { data: { id: string } }).data.id;
  const server = await request.post("/api/servers/create-server", {
    data: {
      data: {
        name: `E2E health server ${RUN}`,
        host: "192.0.2.41",
        username: "ops",
        password: "secret",
      },
    },
  });
  expect(server.ok()).toBe(true);
  const serverId = ((await server.json()) as { data: { id: string } }).data.id;
  sql = postgres(process.env.DATABASE_URL ?? "", {
    max: 1,
    onnotice: () => {},
  });
  for (const [name, health] of [
    ...Object.entries(HEALTH),
    ["Unmonitored", null],
  ] as const) {
    const env = await request.post("/api/environments/create-environment", {
      data: {
        data: {
          projectId,
          name,
          host: "192.0.2.41:8080",
          url: "https://staging.example.com",
          dbServerId: serverId,
          dbServiceType: "docker",
          dbServiceName: "pg",
          dbType: "postgres",
          dbName: "app",
          dbBackupPath: "/backups",
          backendServerId: serverId,
          backendServiceType: "docker",
          backendServiceName: "api",
          frontendServerId: serverId,
          frontendServiceType: "docker",
          frontendServiceName: "web",
        },
      },
    });
    expect(env.ok()).toBe(true);
    const id = ((await env.json()) as { data: { id: string } }).data.id;
    ids.push(id);
    if (health) {
      await sql`update environments set health = ${sql.json(health)} where id = ${id}`;
    }
  }
});

test.afterAll(async () => {
  if (!sql) return;
  try {
    for (const id of ids) await sql`delete from environments where id = ${id}`;
  } finally {
    await sql.end();
  }
});

const dot = (page: import("@playwright/test").Page, name: string) =>
  page
    .locator("li", { hasText: name })
    .first()
    .locator('a[tabindex="-1"][aria-label]')
    .first();

test("each status draws its dot and words its tooltip", async ({ page }) => {
  await page.goto(`/en/${KEY}`);
  const up = dot(page, "Up");
  await expect(up).toHaveAttribute("aria-label", "Up · checked 3 minutes ago");
  await expect(up.locator("svg.text-success")).toHaveCount(1);

  const down = dot(page, "Down");
  await expect(down).toHaveAttribute(
    "aria-label",
    "Down · URL: connection refused · Backend: stopped · checked 3 minutes ago"
  );
  await expect(down.locator("svg.text-destructive")).toHaveCount(1);

  const unknown = dot(page, "Unknown");
  await expect(unknown).toHaveAttribute(
    "aria-label",
    "Status unknown · Backend: check failed · checked 3 minutes ago"
  );
  await expect(unknown.locator("svg")).toHaveCount(0);

  const stopped = dot(page, "Stopped");
  await expect(stopped).toHaveAttribute(
    "aria-label",
    "Stopped on purpose · 2 hours ago"
  );
  await expect(stopped.locator("svg")).toHaveCount(0);
});

test("hovering the dot shows the tooltip; an unmonitored environment has none", async ({
  page,
}) => {
  await page.goto(`/en/${KEY}`);
  await dot(page, "Down").hover();
  await expect(page.locator('[data-slot="tooltip-content"]')).toContainText(
    "Down · URL: connection refused · Backend: stopped"
  );
  const row = page.locator("li", { hasText: "Unmonitored" }).first();
  await expect(row.locator('a[tabindex="-1"][aria-label]')).toHaveCount(0);
});

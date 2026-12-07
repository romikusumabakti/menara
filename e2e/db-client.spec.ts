import { expect, type Page, test } from "@playwright/test";
import { AUTH_FILE } from "./support";

test.use({ storageState: AUTH_FILE });

// The DB client's SQL tab on an environment's Databases page, FULLY STUBBED
// at /api/db-client: a real run needs SSH to a database host, which the
// e2e app can't reach. The project, server and environment are real rows;
// the database list and every DB client call are answered by page.route,
// and the run route refuses the destructive script once with the typed
// confirm (dbClientConfirmRequired), as the server does.

const RUN = Math.random().toString(36).slice(2, 8);
const SHOTS = process.env.DB_CLIENT_SHOTS_DIR;
let counter = 0;

type Seeded = { key: string; slug: string };

async function seed(page: Page): Promise<Seeded> {
  counter += 1;
  const key = `DC${RUN.slice(0, 3)}${counter}`.toUpperCase();
  const request = page.request;
  const project = await request.post("/api/project-catalog/add-project", {
    data: { data: { name: `E2E DB client ${RUN} ${counter}`, key } },
  });
  expect(project.ok()).toBe(true);
  const projectId = ((await project.json()) as { data: { id: string } }).data
    .id;
  const server = await request.post("/api/servers/create-server", {
    data: {
      data: {
        name: `E2E DB client server ${RUN} ${counter}`,
        host: "192.0.2.60",
        username: "ops",
        password: "secret",
      },
    },
  });
  expect(server.ok()).toBe(true);
  const serverId = ((await server.json()) as { data: { id: string } }).data.id;
  const env = await request.post("/api/environments/create-environment", {
    data: {
      data: {
        projectId,
        name: "Staging",
        host: "192.0.2.60:8080",
        url: "https://app.example.com/login",
        dbServerId: serverId,
        dbServiceType: "docker",
        dbServiceName: "db",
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
  const body = (await env.json()) as { data: { slug: string } };
  return { key, slug: body.data.slug };
}

const RESULT = {
  index: 0,
  kind: "read",
  start: 0,
  end: 36,
  batch: 0,
  columns: [
    { name: "id", type: "int4" },
    { name: "email", type: "text" },
    { name: "created_at", type: "timestamp" },
  ],
  rows: [
    [1, "ada@example.com", "2026-12-07 08:15:00.123456"],
    [2, null, "2026-12-07 09:00:00"],
  ],
  rowCount: 2,
  rowsAffected: null,
  truncated: false,
  truncatedBy: null,
  moreResultSets: false,
  durationMs: 7,
  cursorId: null,
  truncatedCells: [],
};

const TABLE_PAGE = {
  columns: [
    { name: "id", type: "integer", nullable: false },
    { name: "email", type: "text", nullable: true },
    { name: "avatar", type: "bytea", nullable: true },
    {
      name: "created_at",
      type: "timestamp(6) without time zone",
      nullable: true,
    },
  ],
  primaryKey: ["id"],
  paging: "keyset",
  rows: [
    [1, "ada@example.com", { bytes: "89504e47" }, "2026-12-07 08:15:00.123456"],
    [2, null, null, "2026-12-07 09:00:00"],
  ],
  truncatedCells: [],
  next: null,
  inTransaction: false,
};

/** Answers the DB client's routes; returns the bodies it got. */
async function stubDbClient(page: Page) {
  const runs: { script: string; confirmDatabase?: string }[] = [];
  const calls: { path: string; body: unknown }[] = [];
  let inTransaction = false;
  await page.route("**/api/databases/get-database-list**", (route) =>
    route.fulfill({
      json: {
        success: true,
        data: [
          {
            name: "app",
            isDefault: true,
            sizeBytes: 1024,
            hasPreviousCopy: false,
            hasUnrecordedPreviousCopy: false,
          },
        ],
        orphanedCopies: [],
      },
    })
  );
  await page.route("**/api/backups/get-backup-list**", (route) =>
    route.fulfill({ json: { success: true, data: [] } })
  );
  await page.route("**/api/db-client/**", async (route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    if (path.endsWith("/access")) {
      return route.fulfill({
        json: {
          level: "full",
          login: "full",
          elevated: true,
          engine: "postgres",
          database: "app",
        },
      });
    }
    if (path.endsWith("/objects")) {
      return route.fulfill({
        json: {
          schemas: [
            {
              name: "public",
              objects: [
                {
                  name: "users",
                  type: "table",
                  rowEstimate: 2,
                  columns: [
                    { name: "id", type: "int4", nullable: false },
                    { name: "email", type: "text", nullable: true },
                  ],
                  primaryKey: ["id"],
                },
              ],
            },
          ],
          truncated: false,
        },
      });
    }
    if (path.endsWith("/table")) {
      calls.push({ path: "table", body: request.postDataJSON() });
      return route.fulfill({ json: { ...TABLE_PAGE, inTransaction } });
    }
    if (path.endsWith("/edits/apply")) {
      calls.push({ path: "apply", body: request.postDataJSON() });
      inTransaction = true;
      return route.fulfill({
        json: {
          runId: "run-edits",
          inTransaction,
          results: [
            {
              index: 0,
              sql: 'UPDATE "public"."users" SET "email" = $1 WHERE "id" = $2',
              rowsAffected: 1,
            },
          ],
        },
      });
    }
    if (path.endsWith("/edits/commit")) {
      calls.push({ path: "commit", body: request.postDataJSON() });
      inTransaction = false;
      return route.fulfill({ json: { inTransaction } });
    }
    if (path.endsWith("/history")) {
      return route.fulfill({ json: { entries: [], nextBefore: null } });
    }
    if (path.endsWith("/saved-queries")) return route.fulfill({ json: [] });
    if (path.endsWith("/run")) {
      const body = request.postDataJSON() as {
        script: string;
        confirmDatabase?: string;
      };
      runs.push({
        script: body.script,
        confirmDatabase: body.confirmDatabase,
      });
      if (/drop/i.test(body.script) && body.confirmDatabase !== "app") {
        return route.fulfill({
          status: 409,
          json: {
            error: "Type the database name app to run 1 statement(s)",
            code: "dbClientConfirmRequired",
            params: { database: "app", count: 1, statements: "0" },
          },
        });
      }
      return route.fulfill({
        json: {
          runId: `run-${runs.length}`,
          inTransaction: false,
          results: [
            /drop/i.test(body.script)
              ? {
                  ...RESULT,
                  kind: "destructive",
                  columns: [],
                  rows: [],
                  rowCount: 0,
                }
              : RESULT,
          ],
        },
      });
    }
    return route.abort("failed");
  });
  return Object.assign(runs, { calls });
}

async function typeSql(page: Page, text: string) {
  const content = page.locator(".cm-content");
  await content.click();
  await page.keyboard.press("ControlOrMeta+a");
  await page.keyboard.press("Delete");
  await page.keyboard.insertText(text);
}

test("the SQL tab runs a query and asks for the database name before a destructive one", async ({
  page,
}, testInfo) => {
  const data = await seed(page);
  const runs = await stubDbClient(page);

  await page.goto(`/en/${data.key}/${data.slug}/databases?tab=sql`);
  await expect(page.getByRole("tab", { name: "SQL" })).toHaveAttribute(
    "aria-selected",
    "true"
  );
  await expect(page.locator('[data-slot="db-access-badge"]')).toHaveText(
    "Full"
  );

  await typeSql(page, "SELECT id, email, created_at FROM users");
  await page.keyboard.press("ControlOrMeta+Enter");
  await expect(page.getByText("ada@example.com")).toBeVisible();
  // Engine text, as sent.
  await expect(page.getByText("2026-12-07 08:15:00.123456")).toBeVisible();
  expect(runs[0]).toEqual({
    script: "SELECT id, email, created_at FROM users",
  });
  if (SHOTS) {
    await page.screenshot({
      path: `${SHOTS}/${testInfo.project.name}-sql-results.png`,
    });
    // The tab scrolls inside the card: the rows below the editor.
    await page.getByText("ada@example.com").scrollIntoViewIfNeeded();
    await page.screenshot({
      path: `${SHOTS}/${testInfo.project.name}-sql-rows.png`,
    });
  }

  await typeSql(page, "DROP TABLE users");
  await page.getByRole("button", { name: "Run all" }).click();
  const dialog = page.getByRole("alertdialog");
  await expect(dialog).toContainText("DROP TABLE users");
  const confirm = dialog.getByRole("button", { name: "Run confirmed" });
  await expect(confirm).toBeDisabled();
  await dialog.getByLabel("Database name (app)").fill("app");
  if (SHOTS) {
    // After the open animation, so the screenshot shows the settled dialog.
    await expect(dialog).toHaveCSS("opacity", "1");
    await expect(confirm).toBeEnabled();
    await page.screenshot({
      path: `${SHOTS}/${testInfo.project.name}-sql-confirm.png`,
    });
  }
  await confirm.click();
  await expect(dialog).toBeHidden();
  expect(runs.at(-1)).toEqual({
    script: "DROP TABLE users",
    confirmDatabase: "app",
  });
  await expect(page.getByText("7 ms")).toBeVisible();
});

test("the Data tab browses a table and commits a grid edit", async ({
  page,
}, testInfo) => {
  const data = await seed(page);
  const stub = await stubDbClient(page);

  await page.goto(`/en/${data.key}/${data.slug}/databases?tab=data`);
  await expect(page.getByRole("tab", { name: "Data" })).toHaveAttribute(
    "aria-selected",
    "true"
  );
  const tree = page.getByRole("navigation", { name: "Tables and views" });
  await tree.getByRole("button", { name: /users/ }).click();
  await expect(page.getByText("ada@example.com")).toBeVisible();
  // Engine text, as sent; binary as hex.
  await expect(page.getByText("2026-12-07 08:15:00.123456")).toBeVisible();
  await expect(page.getByText("0x89504e47")).toBeVisible();
  // The row actions are the first column: in reach without scrolling.
  await expect(
    page.getByRole("button", { name: "Delete row" }).first()
  ).toBeInViewport();
  expect(stub.calls[0]).toEqual({
    path: "table",
    body: {
      environmentId: expect.any(String),
      database: "app",
      schema: "public",
      table: "users",
      sort: [],
      filters: [],
    },
  });
  if (SHOTS) {
    await page.screenshot({
      path: `${SHOTS}/${testInfo.project.name}-data-grid.png`,
    });
  }

  await page.getByRole("button", { name: "ada@example.com" }).dblclick();
  const editor = page.getByLabel("New value for email");
  await editor.fill("grace@example.com");
  await editor.press("Enter");
  await page.getByRole("button", { name: "Review changes (1)" }).click();
  const review = page.getByRole("dialog");
  await expect(review).toContainText(
    'UPDATE "public"."users" SET "email" = $1 WHERE "id" = $2'
  );
  await expect(review).toContainText("1 = 'grace@example.com', 2 = 1");
  if (SHOTS) {
    await expect(review).toHaveCSS("opacity", "1");
    await page.screenshot({
      path: `${SHOTS}/${testInfo.project.name}-data-review.png`,
    });
  }
  await review.getByRole("button", { name: "Apply", exact: true }).click();
  await expect(review).toBeHidden();
  const banner = page.locator('[data-slot="db-transaction-banner"]');
  await expect(banner).toContainText("Changes applied in an open transaction.");
  await expect(banner).toContainText(/in [45]:\d\d without activity/);
  expect(stub.calls.find((c) => c.path === "apply")?.body).toEqual({
    environmentId: expect.any(String),
    database: "app",
    edits: [
      {
        table: { schema: "public", name: "users" },
        op: "update",
        key: { id: 1 },
        values: { email: "grace@example.com" },
      },
    ],
  });
  if (SHOTS) {
    await page.screenshot({
      path: `${SHOTS}/${testInfo.project.name}-data-banner.png`,
    });
  }
  await banner.getByRole("button", { name: "Commit" }).click();
  await expect(banner).toBeHidden();
  expect(stub.calls.some((c) => c.path === "commit")).toBe(true);
});

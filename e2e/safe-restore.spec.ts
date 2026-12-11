import { expect, type Page, test } from "@playwright/test";
import postgres from "postgres";
import type { PreviousCopyView } from "../web/api/databases";
import { ADMIN, AUTH_FILE } from "./support";

test.use({ storageState: AUTH_FILE });

// The previous-version UI of the Databases page, FULLY STUBBED at the server
// reads. A real restore, undo or listing needs SSH to a database host, and
// the app has no seam to fake one: a server row cannot set a port (always
// 22) and the production build has no test hook. The database list and the
// previous-copy view both probe the host over SSH in the same request that
// reads the bookkeeping, so they cannot be split below the HTTP layer.
//
// What is real: the bookkeeping rows (database_previous_copies) are inserted
// into the e2e database, and the stubbed responses are built from those rows
// as read back, so the fixtures cannot drift from the schema. What is stubbed
// with page.route: get-database-list, get-backup-list, GET .../previous, the
// run stream, and POST .../previous/undo. Every other mutating call is
// aborted. Each test asserts how many mutations it let through.

const RUN = Math.random().toString(36).slice(2, 8);
const HOUR = 3_600_000;
const GIB = 1024 ** 3;
const BACKUP = "app-2026-12-01.dump";

let counter = 0;

type Seeded = { key: string; environmentId: string; slug: string; rows: Row[] };
type Row = {
  database: string;
  copy_name: string;
  size_bytes: string | number | null;
  source_backup: string;
  created_at: Date;
  restored_by: string | null;
};

// Each test seeds its own project: keys are unique.
async function seed(page: Page): Promise<Seeded> {
  counter += 1;
  const key = `SR${RUN.slice(0, 3)}${counter}`.toUpperCase();
  const request = page.request;
  const project = await request.post("/api/project-catalog/add-project", {
    data: { data: { name: `E2E Safe restore ${RUN} ${counter}`, key } },
  });
  expect(project.ok()).toBe(true);
  const projectId = ((await project.json()) as { data: { id: string } }).data
    .id;

  const server = await request.post("/api/servers/create-server", {
    data: {
      data: {
        name: `E2E restore server ${RUN} ${counter}`,
        host: "192.0.2.50",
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
        host: "192.0.2.50:8080",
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
  const body = (await env.json()) as {
    success: boolean;
    data: { id: string; slug: string };
  };
  expect(body.success).toBe(true);

  // What a finished restore of app, and of a since-dropped legacy_app, left.
  const sql = postgres(process.env.DATABASE_URL ?? "", {
    max: 1,
    onnotice: () => {},
  });
  try {
    const [admin] = await sql<{ id: string }[]>`
      select id from users where email = ${ADMIN.email}`;
    const created = new Date(Date.now() - 3 * HOUR);
    for (const database of ["app", "legacy_app"]) {
      await sql`
        insert into database_previous_copies
          (server_id, db_location, database, mechanism, copy_name, size_bytes,
           source_backup, restored_by, created_at)
        values
          (${serverId}, 'service:db', ${database}, 'swap', ${`${database}__previous`},
           ${2 * GIB}, ${BACKUP}, ${admin?.id ?? null}, ${created})`;
    }
    const rows = await sql<Row[]>`
      select database, copy_name, size_bytes, source_backup, created_at, restored_by
      from database_previous_copies where server_id = ${serverId}
      order by database`;
    return { key, environmentId: body.data.id, slug: body.data.slug, rows };
  } finally {
    await sql.end();
  }
}

// The view the server would return for a recorded copy: bookkeeping fields
// straight from the row, the probe's answers (copy present, database live) set.
function previousView(row: Row, liveExists: boolean): PreviousCopyView {
  return {
    database: row.database,
    mechanism: "swap",
    copyName: row.copy_name,
    createdAt: row.created_at.toISOString(),
    sizeBytes: row.size_bytes === null ? null : Number(row.size_bytes),
    sourceBackup: row.source_backup,
    restoredBy: row.restored_by
      ? { id: row.restored_by, name: ADMIN.name }
      : null,
    liveExists,
    adoptable: false,
    serverMismatch: false,
    verified: true,
    state: "ok",
    artifacts: [],
  };
}

/**
 * Answers the SSH-backed reads from the seeded rows, lets exactly the undo
 * POST through (with a run that succeeds), and refuses every other mutation.
 * `mutations` lists what was attempted.
 */
async function stubServer(page: Page, seeded: Seeded) {
  const mutations: string[] = [];
  const byName = new Map(seeded.rows.map((r) => [r.database, r]));
  await page.route("**/api/databases/get-database-list**", (route) =>
    route.fulfill({
      json: {
        success: true,
        data: [
          {
            name: "app",
            isDefault: true,
            sizeBytes: 3 * GIB,
            hasPreviousCopy: byName.has("app"),
            hasUnrecordedPreviousCopy: false,
          },
        ],
        orphanedCopies: [...byName.keys()]
          .filter((d) => d !== "app")
          .map((database) => ({ database, mechanism: "swap" })),
      },
    })
  );
  await page.route("**/api/backups/get-backup-list**", (route) =>
    route.fulfill({
      json: {
        success: true,
        data: [
          {
            name: BACKUP,
            size: GIB,
            modifiedAt: new Date(Date.now() - 24 * HOUR).toISOString(),
            note: null,
            createdBy: null,
            recorded: true,
          },
        ],
      },
    })
  );
  await page.route(
    `**/api/environments/${seeded.environmentId}/databases/*/previous**`,
    (route) => {
      const request = route.request();
      const path = new URL(request.url()).pathname;
      if (request.method() === "GET") {
        const database = decodeURIComponent(path.split("/").at(-2) ?? "");
        const row = byName.get(database);
        return route.fulfill({
          json: row ? previousView(row, database === "app") : null,
        });
      }
      mutations.push(`${request.method()} ${path}`);
      if (request.method() === "POST" && path.endsWith("/previous/undo")) {
        return route.fulfill({ json: { runId: RUN_ID } });
      }
      return route.abort("failed");
    }
  );
  await page.route(`**/api/runs/${RUN_ID}/stream`, (route) =>
    route.fulfill({
      status: 200,
      headers: { "content-type": "text/event-stream" },
      body: `event: snapshot\ndata: ${JSON.stringify({
        id: RUN_ID,
        description: "Undo restore",
        status: "success",
        output: "",
        errorMessage: null,
        errorCode: null,
        errorParams: null,
        runAt: new Date().toISOString(),
        completedAt: new Date().toISOString(),
      })}\n\n`,
    })
  );
  return mutations;
}

const RUN_ID = "00000000-0000-7000-8000-0000000000aa";

test("a database with a previous version shows it, and Undo and Delete ask first", async ({
  page,
}) => {
  const data = await seed(page);
  const mutations = await stubServer(page, data);

  await page.goto(`/en/${data.key}/${data.slug}/databases?tab=manage`);
  const row = page.getByRole("listitem").filter({
    has: page.getByRole("button", {
      name: "Show the previous version of app",
      exact: true,
    }),
  });
  await row
    .getByRole("button", { name: "Show the previous version of app" })
    .click();
  await expect(
    row.getByText(
      new RegExp(
        `Previous version from .+ \\(2 GB\\), replaced by a restore of ${BACKUP.replace(".", "\\.")} by ${ADMIN.name}`
      )
    )
  ).toBeVisible();

  // Undo: the confirm text appears; declining changes nothing.
  const confirm = page.getByRole("alertdialog");
  await row.getByRole("button", { name: "Undo restore" }).click();
  await expect(confirm.getByText("Undo the restore of app?")).toBeVisible();
  await expect(
    confirm.getByText(
      /app goes back to the version from .+; the current version/
    )
  ).toBeVisible();
  await confirm.getByRole("button", { name: "Cancel" }).click();
  await expect(confirm).toBeHidden();
  await expect(row.getByRole("button", { name: "Undo restore" })).toBeVisible();
  expect(mutations).toEqual([]);

  // Delete: its confirm text appears; canceled too.
  await row.getByRole("button", { name: "Delete previous version" }).click();
  await expect(
    confirm.getByText("Delete the previous version of app?")
  ).toBeVisible();
  await expect(
    confirm.getByText(
      "The previous version is removed for good. Undo will no longer be possible."
    )
  ).toBeVisible();
  await confirm.getByRole("button", { name: "Cancel" }).click();
  await expect(confirm).toBeHidden();
  expect(mutations).toEqual([]);
});

test("confirming Undo starts one run and shows its toast", async ({ page }) => {
  const data = await seed(page);
  const mutations = await stubServer(page, data);

  await page.goto(`/en/${data.key}/${data.slug}/databases?tab=manage`);
  const row = page.getByRole("listitem").filter({
    has: page.getByRole("button", {
      name: "Show the previous version of app",
      exact: true,
    }),
  });
  await row
    .getByRole("button", { name: "Show the previous version of app" })
    .click();
  await row.getByRole("button", { name: "Undo restore" }).click();
  await page
    .getByRole("alertdialog")
    .getByRole("button", { name: "Undo restore" })
    .click();

  // The run's toast: titled for the task and the database, with its log.
  const toast = page
    .locator("[data-sonner-toast]")
    .filter({ hasText: "Undo restore · app" });
  await expect(toast).toBeVisible();
  await expect(toast.getByRole("button", { name: "View log" })).toBeVisible();
  expect(mutations).toEqual([
    `POST /api/environments/${data.environmentId}/databases/app/previous/undo`,
  ]);
});

test("a dropped database's previous version is offered as a restore", async ({
  page,
}) => {
  const data = await seed(page);
  const mutations = await stubServer(page, data);

  await page.goto(`/en/${data.key}/${data.slug}/databases?tab=manage`);
  const row = page.getByRole("listitem").filter({
    hasText: "legacy_app (dropped)",
  });
  await expect(row).toBeVisible();
  await row
    .getByRole("button", { name: "Show the previous version of legacy_app" })
    .click();
  const restoreAs = row.getByRole("button", {
    name: "Restore previous version as legacy_app",
  });
  await expect(restoreAs).toBeVisible();

  await restoreAs.click();
  const confirm = page.getByRole("alertdialog");
  await expect(
    confirm.getByText("Restore the previous version as legacy_app?")
  ).toBeVisible();
  await confirm.getByRole("button", { name: "Cancel" }).click();
  expect(mutations).toEqual([]);
});

test("the restore dialog warns that the current version is kept as the previous one", async ({
  page,
}) => {
  const data = await seed(page);
  const mutations = await stubServer(page, data);

  await page.goto(`/en/${data.key}/${data.slug}/databases?tab=backup`);
  await page
    .getByRole("row")
    .filter({ hasText: BACKUP })
    .getByRole("button", { name: "Restore", exact: true })
    .click();
  const dialog = page.getByRole("dialog", { name: "Restore database" });
  await expect(
    dialog.getByText(
      "Restoring replaces the current database. The current version is kept as the previous version until your next restore."
    )
  ).toBeVisible();
  await expect(dialog.getByText(/cannot be undone/i)).toHaveCount(0);
  await dialog.getByRole("button", { name: "Cancel" }).click();
  expect(mutations).toEqual([]);
});

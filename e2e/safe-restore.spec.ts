import { expect, type Page, test } from "@playwright/test";
import postgres from "postgres";
import { AUTH_FILE } from "./support";

test.use({ storageState: AUTH_FILE });

// The previous-version UI of the Databases page. A real restore, undo or
// listing needs SSH to a database host, which e2e cannot do, so:
//  - the bookkeeping rows (database_previous_copies) are seeded for real, the
//    way a finished restore leaves them;
//  - the two SSH-backed reads (the database list and the previous-copy view)
//    and the backup list are answered by page.route with what the server
//    would return for those rows;
//  - every mutating call (undo, adopt, delete) is aborted and counted, and
//    each test asserts the count is zero: nothing here starts a run.

const RUN = Math.random().toString(36).slice(2, 8);
let seeded = 0;
const HOUR = 3_600_000;
const GIB = 1024 ** 3;

type Seeded = { key: string; environmentId: string; slug: string };

// Each test seeds its own project: keys are unique.
async function seed(page: Page): Promise<Seeded> {
  seeded += 1;
  const key = `SR${RUN.slice(0, 3)}${seeded}`.toUpperCase();
  const request = page.request;
  const project = await request.post("/api/project-catalog/add-project", {
    data: { data: { name: `E2E Safe restore ${RUN}`, key } },
  });
  expect(project.ok()).toBe(true);
  const projectId = ((await project.json()) as { data: { id: string } }).data
    .id;

  const server = await request.post("/api/servers/create-server", {
    data: {
      data: {
        name: `E2E restore server ${RUN}`,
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
    for (const database of ["app", "legacy_app"]) {
      await sql`
        insert into database_previous_copies
          (server_id, db_location, database, mechanism, copy_name, size_bytes, source_backup)
        values
          (${serverId}, 'service:db', ${database}, 'swap', ${`${database}__previous`}, ${2 * GIB}, 'app-2026-12-01.dump')`;
    }
  } finally {
    await sql.end();
  }
  return { key, environmentId: body.data.id, slug: body.data.slug };
}

function previousView(database: string, liveExists: boolean) {
  return {
    database,
    mechanism: "swap",
    copyName: `${database}__previous`,
    createdAt: new Date(Date.now() - 3 * HOUR).toISOString(),
    sizeBytes: 2 * GIB,
    sourceBackup: "app-2026-12-01.dump",
    restoredBy: {
      id: "00000000-0000-7000-8000-000000000001",
      name: "E2E Admin",
    },
    liveExists,
    adoptable: false,
    serverMismatch: false,
    verified: true,
    state: "ok",
    artifacts: [],
  };
}

/** Answers the SSH-backed reads and refuses every mutation, counting them. */
async function mockServerReads(page: Page, environmentId: string) {
  const mutations: string[] = [];
  await page.route("**/api/databases/get-database-list**", (route) =>
    route.fulfill({
      json: {
        success: true,
        data: [
          {
            name: "app",
            isDefault: true,
            sizeBytes: 3 * GIB,
            hasPreviousCopy: true,
          },
        ],
        orphanedCopies: [{ database: "legacy_app", mechanism: "swap" }],
      },
    })
  );
  await page.route("**/api/backups/get-backup-list**", (route) =>
    route.fulfill({
      json: {
        success: true,
        data: [
          {
            name: "app-2026-12-01.dump",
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
    `**/api/environments/${environmentId}/databases/*/previous**`,
    (route) => {
      const request = route.request();
      if (request.method() !== "GET") {
        mutations.push(`${request.method()} ${request.url()}`);
        return route.abort("failed");
      }
      const database = decodeURIComponent(
        new URL(request.url()).pathname.split("/").at(-2) ?? ""
      );
      return route.fulfill({
        json: previousView(database, database === "app"),
      });
    }
  );
  return mutations;
}

test("a database with a previous version shows it, and Undo asks first", async ({
  page,
}) => {
  const { key, environmentId, slug } = await seed(page);
  const mutations = await mockServerReads(page, environmentId);

  await page.goto(`/en/${key}/${slug}/databases?tab=manage`);
  await page
    .getByRole("button", { name: "Show the previous version of app" })
    .click();
  await expect(
    page.getByText(
      /Previous version from .+ \(2 GB\), replaced by a restore of app-2026-12-01\.dump by E2E Admin/
    )
  ).toBeVisible();

  // Undo: the confirm text appears; declining changes nothing.
  await page.getByRole("button", { name: "Undo restore" }).click();
  await expect(page.getByText("Undo the restore of app?")).toBeVisible();
  await expect(
    page.getByText(/app goes back to the version from .+; the current version/)
  ).toBeVisible();
  await page.getByRole("button", { name: "Cancel" }).click();
  await expect(page.getByText("Undo the restore of app?")).toBeHidden();
  await expect(
    page.getByRole("button", { name: "Undo restore" })
  ).toBeVisible();
  expect(mutations).toEqual([]);

  // Delete: its confirm text appears; cancelled too.
  await page.getByRole("button", { name: "Delete previous version" }).click();
  await expect(
    page.getByText("Delete the previous version of app?")
  ).toBeVisible();
  await expect(
    page.getByText(
      "The previous version is removed for good. Undo will no longer be possible."
    )
  ).toBeVisible();
  await page.getByRole("button", { name: "Cancel" }).click();
  await expect(
    page.getByText("Delete the previous version of app?")
  ).toBeHidden();
  expect(mutations).toEqual([]);
});

test("a dropped database's previous version is offered as a restore", async ({
  page,
}) => {
  const { key, environmentId, slug } = await seed(page);
  const mutations = await mockServerReads(page, environmentId);

  await page.goto(`/en/${key}/${slug}/databases?tab=manage`);
  await expect(page.getByText("legacy_app (dropped)")).toBeVisible();
  await page
    .getByRole("button", { name: "Show the previous version of legacy_app" })
    .click();
  const restoreAs = page.getByRole("button", {
    name: "Restore previous version as legacy_app",
  });
  await expect(restoreAs).toBeVisible();

  await restoreAs.click();
  await expect(
    page.getByText("Restore the previous version as legacy_app?")
  ).toBeVisible();
  await page.getByRole("button", { name: "Cancel" }).click();
  expect(mutations).toEqual([]);
});

test("the restore tab warns that the current version is kept as the previous one", async ({
  page,
}) => {
  const { key, environmentId, slug } = await seed(page);
  await mockServerReads(page, environmentId);

  await page.goto(`/en/${key}/${slug}/databases?tab=restore`);
  await expect(
    page.getByText(
      "Restoring replaces the current database. The current version is kept as the previous version until your next restore."
    )
  ).toBeVisible();
  await expect(page.getByText(/cannot be undone/i)).toHaveCount(0);
});

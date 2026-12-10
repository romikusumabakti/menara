import { expect, test } from "@playwright/test";
import postgres from "postgres";
import { AUTH_FILE } from "./support";
import { startWoodpeckerStub, type WoodpeckerStub } from "./woodpecker-stub";

test.use({ storageState: AUTH_FILE });

// Add target > Import repository: Enter in the repository search must not
// submit the (hidden) target form behind it.

const RUN = Math.random().toString(36).slice(2, 6);
const KEY = `DI${RUN.replace(/[0-9]/g, "X").toUpperCase()}`;
const REPO = {
  id: 9,
  fullName: `acme/import-${RUN}`,
  forgeRemoteId: `{${RUN}}`,
};

let stub: WoodpeckerStub;
let envPath = "";

test.beforeAll(async ({ request }) => {
  stub = await startWoodpeckerStub([REPO]);
  const sql = postgres(process.env.DATABASE_URL ?? "", {
    max: 1,
    onnotice: () => {},
  });
  const [row] = await sql<{ id: string }[]>`
    insert into ci_connections (name, provider, forge, base_url)
    values (${`E2E import ${RUN}`}, 'woodpecker', 'bitbucket', ${stub.baseUrl})
    returning id`;
  await sql.end();
  const patched = await request.patch(`/api/ci-connections/${row?.id}`, {
    data: {
      baseUrl: stub.baseUrl,
      apiToken: "e2e-woodpecker-token",
      forgeUsername: "e2e-user",
      forgeToken: "e2e-forge-token",
    },
  });
  expect(patched.ok()).toBe(true);
  const project = await request.post("/api/project-catalog/add-project", {
    data: { data: { name: "Import enter", key: KEY } },
  });
  const projectId = ((await project.json()) as { data: { id: string } }).data
    .id;
  const server = await request.post("/api/servers/create-server", {
    data: {
      data: {
        name: `Import enter ${RUN}`,
        host: "192.0.2.20",
        username: "ops",
        password: "secret",
      },
    },
  });
  const serverId = ((await server.json()) as { data: { id: string } }).data.id;
  const env = await request.post("/api/environments/create-environment", {
    data: {
      data: {
        projectId,
        name: "Staging",
        host: "192.0.2.20:8080",
        url: "https://staging.example.com",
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
  const slug = ((await env.json()) as { data: { slug: string } }).data.slug;
  envPath = `/en/${KEY}/${slug}`;
});

test.afterAll(async () => {
  await stub?.close();
});

test("Enter in the import search does not create a target", async ({
  page,
}) => {
  const posts: string[] = [];
  page.on("request", (req) => {
    if (
      req.method() === "POST" &&
      /\/targets$/.test(new URL(req.url()).pathname)
    )
      posts.push(req.url());
  });
  // Any form submission is a failure here, whether or not it then validates.
  await page.addInitScript(() => {
    (window as unknown as { __submits: number }).__submits = 0;
    document.addEventListener(
      "submit",
      () => {
        (window as unknown as { __submits: number }).__submits += 1;
      },
      true
    );
  });
  await page.goto(`${envPath}/deploys`);
  await page.getByRole("button", { name: "Add target" }).first().click();
  const dialog = page.getByRole("dialog");
  await dialog.getByRole("button", { name: "Import repository" }).click();
  const search = dialog.getByLabel("Search repositories");
  await expect(search).toBeVisible();
  await search.fill("zzz");
  await search.press("Enter");
  await page.waitForTimeout(500);
  expect(posts).toEqual([]);
  expect(
    await page.evaluate(
      () => (window as unknown as { __submits: number }).__submits
    )
  ).toBe(0);
  await expect(dialog).toBeVisible();
  await expect(search).toBeVisible();
});

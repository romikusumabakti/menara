import { expect, type Locator, type Page, test } from "@playwright/test";
import {
  type MockProxmox,
  startMockProxmox,
} from "../tests/support/proxmox-server";
import { AUTH_FILE } from "./support";

test.use({
  storageState: AUTH_FILE,
  // A short laptop window: a dialog taller than this used to lose its footer.
  viewport: { width: 1280, height: 600 },
});

// Every dialog must lie inside the viewport with its primary action visible
// without scrolling the page; a long form scrolls its body, not the dialog.

const RUN = Math.random().toString(36).slice(2, 6);
const KEY = `DH${RUN.replace(/[0-9]/g, "X").toUpperCase()}`;

let mock: MockProxmox;
let envPath = "";

test.beforeAll(async ({ request }) => {
  mock = await startMockProxmox();
  mock.routes["/version"] = { status: 401, body: { data: null } };
  const project = await request.post("/api/project-catalog/add-project", {
    data: { data: { name: "Dialog height", key: KEY } },
  });
  const projectId = ((await project.json()) as { data: { id: string } }).data
    .id;
  const server = await request.post("/api/servers/create-server", {
    data: {
      data: {
        name: `Dialog height ${RUN}`,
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
  await mock?.close();
});

/** The dialog lies inside the viewport and its action is in view. */
async function expectFits(page: Page, dialog: Locator, action: Locator) {
  await expect(dialog).toBeVisible();
  const view = page.viewportSize();
  const box = await dialog.boundingBox();
  expect(box).not.toBeNull();
  expect(box?.y).toBeGreaterThanOrEqual(0);
  expect((box?.y ?? 0) + (box?.height ?? 0)).toBeLessThanOrEqual(
    view?.height ?? 0
  );
  const button = await action.boundingBox();
  expect(button).not.toBeNull();
  expect(button?.y).toBeGreaterThanOrEqual(0);
  expect((button?.y ?? 0) + (button?.height ?? 0)).toBeLessThanOrEqual(
    view?.height ?? 0
  );
}

async function fillProxmoxDetails(page: Page) {
  await page.locator("#proxmox-api-url").fill(mock.apiUrl);
  await page.getByRole("button", { name: "Fetch fingerprint" }).click();
  await page
    .getByRole("dialog")
    .getByRole("checkbox", { name: /I checked that this fingerprint/ })
    .click();
}

test("Proxmox Add connection fits", async ({ page }) => {
  await page.goto("/en/admin/proxmox");
  await page.getByRole("button", { name: "Add connection" }).click();
  const dialog = page.getByRole("dialog");
  await fillProxmoxDetails(page);
  await expect(page.locator("#proxmox-name")).toBeVisible();
  await expectFits(
    page,
    dialog,
    dialog.getByRole("button", { name: "Save", exact: true })
  );
});

test("Proxmox dialog grows with an error and the footer stays visible", async ({
  page,
}) => {
  await page.goto("/en/admin/proxmox");
  await page.getByRole("button", { name: "Add connection" }).click();
  const dialog = page.getByRole("dialog");
  await fillProxmoxDetails(page);
  await page.locator("#proxmox-name").fill("Rejected");
  await page.locator("#proxmox-token-id").fill("menara@pve!menara");
  await page.locator("#proxmox-token-secret").fill("not-a-valid-secret");
  await dialog.getByRole("button", { name: "Save", exact: true }).click();
  await expect(dialog.getByRole("alert")).toBeInViewport();
  await expectFits(
    page,
    dialog,
    dialog.getByRole("button", { name: "Save", exact: true })
  );
});

test("New project fits", async ({ page }) => {
  await page.goto("/en/projects");
  await page.getByRole("button", { name: "New project" }).click();
  const dialog = page.getByRole("dialog");
  await expectFits(page, dialog, dialog.locator('button[type="submit"]'));
});

test("Add variable fits", async ({ page }) => {
  await page.goto(`${envPath}/variables`);
  await page.getByRole("button", { name: "Add variable" }).first().click();
  const dialog = page.getByRole("dialog");
  await expectFits(page, dialog, dialog.locator('button[type="submit"]'));
});

test("Add deploy target fits", async ({ page }) => {
  await page.goto(`${envPath}/deploys`);
  await page.getByRole("button", { name: "Add target" }).first().click();
  const dialog = page.getByRole("dialog");
  await expectFits(page, dialog, dialog.locator('button[type="submit"]'));
});

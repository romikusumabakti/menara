import { expect, test } from "@playwright/test";
import {
  type MockProxmox,
  rawGuest,
  serveInventory,
  startMockProxmox,
} from "../tests/support/proxmox-server";
import { AUTH_FILE } from "./support";

test.use({ storageState: AUTH_FILE });

// Proxmox discovery end to end. The Proxmox node is a local HTTPS server with
// the test-only self-signed certificate (no real node is ever contacted); the
// app reaches it over loopback. Adopting uses "Key already installed", so no
// SSH happens.

const RUN = Math.random().toString(36).slice(2, 8);
const CONFIG_NAME = `e2e-${RUN}-config`;
const GUESS_NAME = `e2e-${RUN}-guess-7`;
const TOKEN_SECRET = "5d0b6c0e-9a1f-4c55-8f3e-2b7a1c9d0e42";

let mock: MockProxmox;

test.beforeAll(async () => {
  mock = await startMockProxmox();
  mock.routes["/version"] = {
    status: 200,
    body: { data: { version: "8.2.4" } },
  };
  serveInventory(
    mock,
    [
      rawGuest("pve1", 101, CONFIG_NAME),
      rawGuest("pve1", 102, GUESS_NAME, { type: "lxc" }),
    ],
    { "pve1/101": { ipconfig0: "ip=127.0.0.50/24,gw=127.0.0.1" } }
  );
});

test.afterAll(async () => {
  await mock.close();
});

test("discover, adopt and see the Proxmox card; search survives reload and tabs", async ({
  page,
}) => {
  const connectionName = `E2E Proxmox ${RUN}`;

  // Add the connection: URL, fingerprint confirmation, then the token.
  await page.goto("/en/admin/proxmox");
  await page.getByRole("button", { name: "Add connection" }).click();
  await page.locator("#proxmox-api-url").fill(mock.apiUrl);
  await page.getByRole("button", { name: "Fetch fingerprint" }).click();
  await page
    .getByRole("dialog")
    .getByRole("checkbox", { name: /I checked that this fingerprint/ })
    .click();
  await page.locator("#proxmox-name").fill(connectionName);
  await page.locator("#proxmox-token-id").fill("menara@pve!menara");
  await page.locator("#proxmox-token-secret").fill(TOKEN_SECRET);
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect(
    page.getByRole("row").filter({ hasText: connectionName })
  ).toBeVisible();

  // Sync now reads the inventory.
  await page.getByRole("button", { name: "Sync now" }).click();
  await expect(page.getByText("Sync finished")).toBeVisible();
  expect(mock.seen).toContain("/cluster/resources?type=vm");

  // Two guests, the second one's address only a guess from its name.
  await page.goto("/en/servers?tab=discovered");
  const configRow = page.getByRole("row").filter({ hasText: CONFIG_NAME });
  const guessRow = page.getByRole("row").filter({ hasText: GUESS_NAME });
  await expect(configRow.getByText("127.0.0.50")).toBeVisible();
  await expect(configRow.getByText("From config")).toBeVisible();
  await expect(guessRow.getByText("127.0.0.7", { exact: true })).toBeVisible();
  await expect(guessRow.getByText("Guessed", { exact: true })).toBeVisible();

  // Adopt the config one without a password.
  await configRow.getByRole("button", { name: "Adopt" }).click();
  const dialog = page.getByRole("dialog");
  await expect(dialog.getByLabel("Name", { exact: true })).toHaveValue(
    CONFIG_NAME
  );
  await expect(dialog.getByLabel("Host", { exact: true })).toHaveValue(
    "127.0.0.50"
  );
  await dialog.getByLabel("SSH username").fill("ops");
  await dialog.getByText("Key already installed").click();
  await dialog.locator("#server-form-ssh-from").fill("10.0.0.2");
  await dialog.getByRole("button", { name: "Create server" }).click();

  // The server page shows the Proxmox card for the linked guest.
  await expect(page).toHaveURL(/\/en\/servers\/[0-9a-f-]{36}$/);
  await expect(
    page.getByText("Live state of the guest this server runs on")
  ).toBeVisible();
  await expect(page.getByText("VMID 101")).toBeVisible();

  // The adopted guest left the discovered list.
  await page.goto("/en/servers?tab=discovered");
  await expect(guessRow).toBeVisible();
  await expect(configRow).toHaveCount(0);

  // The servers search lives in the URL: it survives a reload and a round
  // trip through the Discovered tab.
  await page.goto(`/en/servers?srv_q=${CONFIG_NAME}`);
  const search = page.getByPlaceholder("Search by name");
  await expect(search).toHaveValue(CONFIG_NAME);
  await page.reload();
  await expect(search).toHaveValue(CONFIG_NAME);
  await page.getByRole("tab", { name: /Discovered in Proxmox/ }).click();
  await expect(page).toHaveURL(/tab=discovered/);
  await expect(page).toHaveURL(new RegExp(`srv_q=${CONFIG_NAME}`));
  await page.getByRole("tab", { name: "Servers", exact: true }).click();
  await expect(page).not.toHaveURL(/tab=discovered/);
  await expect(page).toHaveURL(new RegExp(`srv_q=${CONFIG_NAME}`));
  await expect(page.getByPlaceholder("Search by name")).toHaveValue(
    CONFIG_NAME
  );
});

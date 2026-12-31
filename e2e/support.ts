import { createHash, randomBytes, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { base32 } from "@better-auth/utils/base32";
import { createOTP } from "@better-auth/utils/otp";
import { type Browser, expect, type Page } from "@playwright/test";
import postgres from "postgres";
import { MCP_SCOPES } from "../lib/mcp/scopes";

export const ADMIN = {
  name: "E2E Admin",
  email: "admin@example.com",
  password: "e2e-Password-123",
};

/** Where auth.spec.ts leaves the signed-in admin's cookies for the other specs. */
export const AUTH_FILE = "e2e/.auth/admin.json";

/** The admin's authenticator secret, saved by auth.spec.ts when it turns TOTP on. */
export const TOTP_SECRET_FILE = "e2e/.auth/totp-secret";

/**
 * The code an authenticator app would show right now for the admin. The saved
 * secret is the Base32 text from the setup screen; an authenticator decodes it
 * to bytes before computing the code, so this does too.
 */
export async function totpCode() {
  const secret = readFileSync(TOTP_SECRET_FILE, "utf8").trim();
  return createOTP(base32.decode(secret)).totp();
}

/** First step of sign-in: email and password. Labels differ per locale, so address the inputs by type. */
export async function submitCredentials(
  page: Page,
  submitName: string,
  { email, password }: { email: string; password: string } = ADMIN
) {
  await page.locator('input[type="email"]').fill(email);
  await page.locator('input[type="password"]').fill(password);
  await page.getByRole("button", { name: submitName, exact: true }).click();
}

/**
 * The password step, retried once the sign-in rate limit (5 a minute, one
 * shared bucket on the e2e server) has reset: auth.spec.ts signs in several
 * times, and may have just run.
 */
export async function signInPastRateLimit(page: Page, account = ADMIN) {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const answer = page.waitForResponse((r) =>
      r.url().endsWith("/api/auth/sign-in/email")
    );
    await submitCredentials(page, "Sign in", account);
    const response = await answer;
    if (response.status() !== 429) return;
    const wait = Number(response.headers()["x-retry-after"] ?? "60");
    await page.waitForTimeout((wait + 1) * 1000);
  }
  throw new Error("sign-in stayed rate-limited");
}

// better-auth's two-factor plugin allows 3 verifications per client, and the
// counter only resets after 10 quiet seconds since the last one. The specs run
// from one address, so rather than loosen that limit the helpers below pace
// their own verifications.
const VERIFY_LIMIT = 3;
const VERIFY_WINDOW_MS = 10_500;
let verifyCount = 0;
let lastVerifyAt = 0;

/**
 * Runs `submit`, which sends one TOTP verification, and waits for the answer;
 * waits first if the rate limit would reject it. The quiet time counts from
 * the answer: counting from before `submit` ends the wait too early when
 * filling the form is slow, and the server then answers 429.
 */
export async function verifyTotp(page: Page, submit: () => Promise<void>) {
  if (Date.now() - lastVerifyAt >= VERIFY_WINDOW_MS) verifyCount = 0;
  if (verifyCount >= VERIFY_LIMIT) {
    const wait = lastVerifyAt + VERIFY_WINDOW_MS - Date.now();
    await new Promise((resolve) => setTimeout(resolve, wait));
    verifyCount = 0;
  }
  verifyCount += 1;
  const answered = page.waitForResponse("**/api/auth/two-factor/verify-totp");
  await submit();
  const response = await answered;
  lastVerifyAt = Date.now();
  expect(response.status(), "the TOTP rate limit").not.toBe(429);
}

/**
 * A second person with their own session, for specs about what others see:
 * accepts an invitation and signs in. The invitation is a row of its own,
 * since inviting someone sends the link by email only and no email leaves
 * this server. No authenticator, so nothing that needs a strong sign-in.
 */
export async function signUpUser(
  browser: Browser,
  baseURL: string | undefined,
  { name, role }: { name: string; role: string }
) {
  const email = `${name.toLowerCase().replace(/\s+/g, ".")}@example.com`;
  const { password } = ADMIN;
  const token = randomBytes(32).toString("hex");
  const sql = postgres(process.env.DATABASE_URL ?? "", {
    max: 1,
    onnotice: () => {},
  });
  // Empty: the file's `test.use` session would otherwise apply here too.
  const context = await browser.newContext({
    baseURL,
    storageState: { cookies: [], origins: [] },
  });
  try {
    await sql`
      insert into invitations (email, name, role, token, expires_at)
      values (${email}, ${name}, ${role}, ${token}, now() + interval '1 day')`;
    const page = await context.newPage();
    const accepted = await page.request.post(
      "/api/onboarding/accept-invitation",
      { data: { input: { token, password } } }
    );
    expect(((await accepted.json()) as { success: boolean }).success).toBe(
      true
    );
    await page.goto("/en/sign-in");
    await signInPastRateLimit(page, { name, email, password });
    await expect(page).toHaveURL(/\/en\/?$/);
    const [user] = await sql<{ id: string }[]>`
      select id from users where email = ${email}`;
    if (!user) throw new Error(`${email} was not created`);
    return {
      id: user.id,
      name,
      storageState: await context.storageState(),
    };
  } finally {
    await context.close();
    await sql.end();
  }
}

/** Second step of sign-in: the code field is the only one-time-code input on the page. */
export async function submitCode(page: Page, code: string) {
  const field = page.locator('input[autocomplete="one-time-code"]');
  await verifyTotp(page, async () => {
    await field.fill(code);
    await field.press("Enter");
  });
}

/** Sign in through the form, including the authenticator code step. */
export async function signIn(page: Page, submitName: string) {
  await submitCredentials(page, submitName);
  await submitCode(page, await totpCode());
}

/**
 * Turn the MCP server on (instance_settings.mcp_enabled) straight in the e2e
 * database, then wait until the server sees it: it caches the switch for up to
 * 5 s, and the authorization server's metadata answers 404 while it is off.
 */
export async function enableMcp(baseURL: string) {
  const sql = postgres(process.env.DATABASE_URL ?? "", {
    max: 1,
    onnotice: () => {},
  });
  try {
    await sql`update instance_settings set mcp_enabled = true where id = 1`;
  } finally {
    await sql.end();
  }
  const metadata = `${baseURL}/.well-known/oauth-authorization-server/api/auth`;
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    if ((await fetch(metadata)).ok) return;
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error("The MCP switch did not reach the server within 15 s");
}

/** The loopback redirect every seeded client registers; any port is accepted. */
export const OAUTH_CALLBACK = "http://127.0.0.1:8976/callback";

/**
 * A public (PKCE, no secret) OAuth client named `name`, redirecting to
 * OAUTH_CALLBACK. Returns its client_id.
 *
 * Written straight into the e2e database. The oauth-provider admin API
 * (`auth.api.adminCreateOAuthClient`) refuses it like every other client
 * write, because lib/auth.ts sets `clientPrivileges: () => false` and the
 * admin endpoint asks that hook too. Agents register only through CIMD,
 * which needs a public metadata URL, and the e2e server has none. So these
 * are the rows the admin endpoint would write: the client, plus its link to
 * the MCP resource.
 */
export async function seedPublicOAuthClient(baseURL: string, name: string) {
  const clientId = randomBytes(16).toString("base64url");
  const sql = postgres(process.env.DATABASE_URL ?? "", {
    max: 1,
    onnotice: () => {},
  });
  try {
    await sql`
      insert into oauth_clients
        (id, client_id, name, redirect_uris, token_endpoint_auth_method,
         application_type, grant_types, response_types, scopes, require_pkce,
         skip_consent, disabled, created_at, updated_at)
      values
        (${randomUUID()}, ${clientId}, ${name}, ${[OAUTH_CALLBACK]}, 'none',
         'native', ${["authorization_code", "refresh_token"]}, ${["code"]},
         ${["offline_access", ...MCP_SCOPES]},
         true, false, false, now(), now())`;
    await sql`
      insert into oauth_client_resources (id, client_id, resource_id, created_at)
      values (${randomUUID()}, ${clientId}, ${`${baseURL}/api/mcp`}, now())`;
  } finally {
    await sql.end();
  }
  return clientId;
}

/**
 * An authorize URL as an MCP agent opens it: PKCE (S256), the MCP resource,
 * a state. Returns the URL and the state to check on the callback.
 */
export function mcpAuthorizeUrl(
  baseURL: string,
  clientId: string,
  scope: string
) {
  const verifier = randomBytes(32).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  const state = randomBytes(8).toString("base64url");
  const query = new URLSearchParams({
    response_type: "code",
    client_id: clientId,
    redirect_uri: OAUTH_CALLBACK,
    scope,
    state,
    code_challenge: challenge,
    code_challenge_method: "S256",
    resource: `${baseURL}/api/mcp`,
  });
  return {
    url: `${baseURL}/api/auth/oauth2/authorize?${query}`,
    state,
  };
}

const SEED_RUN = Math.random().toString(36).slice(2, 8);
let seedCounter = 0;

/**
 * A project with one environment that has a database service (postgres in
 * Docker on a fictional host), for the specs that stub the SSH-backed
 * database routes with page.route. Returns the URL parts.
 */
export async function seedDatabaseEnvironment(
  page: Page
): Promise<{ key: string; slug: string; id: string }> {
  seedCounter += 1;
  const key = `DC${SEED_RUN.slice(0, 3)}${seedCounter}`.toUpperCase();
  const request = page.request;
  const project = await request.post("/api/project-catalog/add-project", {
    data: { data: { name: `E2E DB client ${SEED_RUN} ${seedCounter}`, key } },
  });
  expect(project.ok()).toBe(true);
  const projectId = ((await project.json()) as { data: { id: string } }).data
    .id;
  const server = await request.post("/api/servers/create-server", {
    data: {
      data: {
        name: `E2E DB client server ${SEED_RUN} ${seedCounter}`,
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
  const body = (await env.json()) as { data: { id: string; slug: string } };
  return { key, slug: body.data.slug, id: body.data.id };
}

/**
 * The app's page scroller (`#main-content`) has nothing to scroll: a bounded
 * page keeps its header and toolbar in view while only the table's rows move.
 * One pixel of slack covers sub-pixel rounding.
 */
export async function expectNoPageScroll(page: Page) {
  const overflow = await page
    .locator("#main-content")
    .evaluate((main) => main.scrollHeight - main.clientHeight);
  expect(overflow).toBeLessThanOrEqual(1);
}

/**
 * The page is no wider than its room, and no two of its controls cover each
 * other. Polled: a page may still be filling in.
 */
export async function expectSideBySide(page: Page) {
  await expect
    .poll(() => page.evaluate(layoutProblems), { message: page.url() })
    .toEqual([]);
}

/** Runs in the page. */
export function layoutProblems(): string[] {
  const main = document.querySelector<HTMLElement>("#main-content");
  if (!main) return ["no page"];
  const problems: string[] = [];
  for (const box of [document.documentElement, main]) {
    if (box.scrollWidth > box.clientWidth) {
      problems.push(`${box.tagName} ${box.scrollWidth} > ${box.clientWidth}`);
    }
  }
  const name = (el: Element) =>
    `${el.tagName.toLowerCase()} "${(el.getAttribute("aria-label") ?? el.textContent ?? "").trim().slice(0, 40)}"`;
  // What is left of a control's box inside everything that clips it.
  const visible = (el: Element) => {
    const { left, top, right, bottom } = el.getBoundingClientRect();
    const box = { left, top, right, bottom };
    for (let p = el.parentElement; p; p = p.parentElement) {
      if (getComputedStyle(p).overflow === "visible") continue;
      const clip = p.getBoundingClientRect();
      box.left = Math.max(box.left, clip.left);
      box.top = Math.max(box.top, clip.top);
      box.right = Math.min(box.right, clip.right);
      box.bottom = Math.min(box.bottom, clip.bottom);
    }
    return box;
  };
  const controls = [
    ...document.querySelectorAll(
      "[data-app-header] :is(a, button), #main-content :is(a, button, input, textarea, select, [role=combobox], [role=switch], [role=checkbox])"
    ),
  ]
    .filter(
      (el) =>
        !el.closest("[aria-hidden=true]") &&
        el.checkVisibility({ opacityProperty: true, visibilityProperty: true })
    )
    .map((el) => ({ el, box: visible(el) }))
    .filter(({ box }) => box.right - box.left > 1 && box.bottom - box.top > 1);
  for (const [i, a] of controls.entries()) {
    for (const b of controls.slice(i + 1)) {
      if (a.el.contains(b.el) || b.el.contains(a.el)) continue;
      const across =
        Math.min(a.box.right, b.box.right) - Math.max(a.box.left, b.box.left);
      const down =
        Math.min(a.box.bottom, b.box.bottom) - Math.max(a.box.top, b.box.top);
      if (across > 1 && down > 1) {
        problems.push(`${name(a.el)} overlaps ${name(b.el)}`);
      }
    }
  }
  return problems;
}

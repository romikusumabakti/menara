import { randomUUID } from "node:crypto";
import { expect, type Page, test } from "@playwright/test";
import postgres from "postgres";
import { enqueue } from "../lib/queue";
import {
  as,
  choose,
  messageIn,
  only,
  open,
  type Person,
  type Place,
  storedIn,
  write,
} from "./chat-support";
import { AUTH_FILE, signUpUser } from "./support";

// From a deploy that fails to the issue about it, by the admin (`page`) and
// Dana, who started it. The deploy runs as the app's own job. Nothing answers
// in place of its server: this app has no registry, where the job ends before
// it asks for one.

test.use({ storageState: AUTH_FILE });

// Names of this run: the database may hold those of an earlier one.
const RUN = randomUUID().slice(0, 5);
const KEY = `T${RUN.toUpperCase()}`;
const DANA = `Dana ${RUN}`;
const COMPONENT = `acme-${RUN}`;

const sql = postgres(process.env.DATABASE_URL ?? "", {
  max: 1,
  onnotice: () => {},
});
let dana: Person;
let channel: Place;
let deploy: { deploymentId: string; runId: string };

test.beforeAll(async ({ browser, baseURL }) => {
  // A sign-in may wait for the rate limit to reset.
  test.setTimeout(180_000);
  dana = await signUpUser(browser, baseURL, { name: DANA, role: "engineer" });
  const { id: projectId } = only(
    await sql<{ id: string }[]>`
      insert into projects (key, name) values (${KEY}, ${`ACME ${RUN}`})
      returning id`
  );
  await sql`
    insert into project_members (project_id, user_id)
    values (${projectId}, ${dana.id})`;
  channel = only(
    await sql<{ id: string }[]>`
      insert into chat_conversations (kind, project_id)
      values ('project', ${projectId}) returning id`
  );
  const { id: environmentId } = only(
    await sql<{ id: string }[]>`
      insert into environments (project_id, name, slug, kind)
      values (${projectId}, 'Production', 'live', 'prod') returning id`
  );
  const { id: serverId } = only(
    await sql<{ id: string }[]>`
      insert into servers (name, host, username)
      values (${COMPONENT}, '192.0.2.5', 'ops') returning id`
  );
  const { id: connectionId } = only(
    await sql<{ id: string }[]>`
      insert into ci_connections (name, provider, forge, base_url)
      values (${COMPONENT}, 'woodpecker', 'bitbucket',
        ${`https://ci-${RUN}.example.com`})
      returning id`
  );
  await sql`
    insert into app_components (component_key, ci_connection_id,
      repo_full_name, bundle_image, notify_secret)
    values (${COMPONENT}, ${connectionId}, ${`acme/${COMPONENT}`},
      ${`${COMPONENT}-deploy`}, 'not-a-secret')`;
  const { id: targetId } = only(
    await sql<{ id: string }[]>`
      insert into deploy_targets (environment_id, component_key, server_id,
        source_branch, deploy_dir, services)
      values (${environmentId}, ${COMPONENT}, ${serverId}, 'main',
        '/srv/acme', ${["web"]}) returning id`
  );
  const { id: runId } = only(
    await sql<{ id: string }[]>`
      insert into runs (environment_id, user_id, description, kind, status,
        run_at)
      values (${environmentId}, ${dana.id}, 'Deploy v2.0.1', 'deploy',
        'started', now()) returning id`
  );
  const { id: deploymentId } = only(
    await sql<{ id: string }[]>`
      insert into deployments (target_id, environment_id, run_id, tag, trigger,
        status)
      values (${targetId}, ${environmentId}, ${runId}, 'v2.0.1', 'manual',
        'queued') returning id`
  );
  deploy = { deploymentId, runId };
});

test.afterAll(async () => {
  await sql`delete from projects where key = ${KEY}`;
  await sql`delete from app_components where component_key = ${COMPONENT}`;
  await sql`delete from ci_connections where name = ${COMPONENT}`;
  await sql`delete from servers where name = ${COMPONENT}`;
  await sql`delete from users where name = ${DANA}`;
  await sql`delete from invitations where name = ${DANA}`;
  await sql.end();
});

const messages = (page: Page) =>
  page.getByRole("region", { name: /^Messages in / });
const thread = (page: Page) => page.getByRole("region", { name: "Thread" });
const replyBox = (page: Page) =>
  thread(page).locator('[data-slot="chat-composer"] .ProseMirror');

test("a failed deploy is discussed, becomes an issue, and is found again", async ({
  page,
  browser,
}) => {
  await as(browser, dana, async (hers) => {
    await open(page, channel);
    await open(hers, channel);
    await enqueue("deploy/run.requested", deploy);

    // It comes to both while they look.
    for (const one of [page, hers]) {
      const result = messageIn(messages(one), "Deploy failed");
      await expect(result).toContainText("Production");
      await expect(result).toContainText(COMPONENT);
      await expect(result).toContainText("v2.0.1");
      await expect(result).toContainText(DANA);
      await expect(
        result.getByRole("link", { name: "View run" })
      ).toHaveAttribute("href", `/en/${KEY}/live/history/${deploy.runId}`);
    }

    await choose(messageIn(messages(page), "Deploy failed"), "Reply in thread");
    await write(replyBox(page), `The registry${RUN} is not set`);
    await expect(
      storedIn(thread(page), `The registry${RUN} is not set`)
    ).toBeVisible();
    await messageIn(messages(hers), "Deploy failed")
      .getByRole("button", { name: /^1 reply/ })
      .click();
    await expect(
      storedIn(thread(hers), `The registry${RUN} is not set`)
    ).toBeVisible();
    await write(replyBox(hers), "Since the move, I think");
    await expect(
      storedIn(thread(page), "Since the move, I think")
    ).toBeVisible();

    await choose(messageIn(messages(hers), "Deploy failed"), "Create issue");
    const form = hers.getByRole("dialog");
    await expect(form.getByLabel("Title")).toHaveValue(
      /Deploy failed.*v2\.0\.1/
    );
    await form.getByLabel("Title").fill(`No registry ${RUN}`);
    await hers.keyboard.press("ControlOrMeta+Enter");
    await expect(hers.getByText("Issue created")).toBeVisible();
    await expect(form).toHaveCount(0);
    await write(replyBox(hers), `${KEY}-1 is about it`);
    const card = storedIn(thread(page), `${KEY}-1 is about it`)
      .getByRole("list", { name: "Issues and deploys in this message" })
      .getByRole("link");
    await expect(card).toContainText(`No registry ${RUN}`);

    // The issue has the discussion and the way back to the deploy.
    await card.click();
    await expect(page).toHaveURL(new RegExp(`/${KEY}/issues/1$`));
    const discussed = page
      .getByRole("region", { name: "Discussed in chat" })
      .getByRole("link");
    await expect(discussed).toHaveCount(1);
    await expect(discussed).toContainText(`${KEY}-1 is about it`);
    await expect(discussed).toContainText(DANA);
    await expect(
      page.locator("#main-content").getByText("Message in chat")
    ).toBeVisible();
    await discussed.click();
    await expect(
      storedIn(thread(page), `${KEY}-1 is about it`)
    ).toBeInViewport();
  });

  await page.getByRole("searchbox").fill(`registry${RUN}`);
  const hit = page
    .getByRole("region", { name: "Search results" })
    .getByRole("listitem");
  await expect(hit).toHaveCount(1);
  await hit.getByRole("link").click();
  await expect(
    storedIn(thread(page), `The registry${RUN} is not set`)
  ).toBeInViewport();
});

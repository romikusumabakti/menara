import { randomUUID } from "node:crypto";
import { expect, type Page, test } from "@playwright/test";
import postgres from "postgres";
import {
  as,
  follow,
  messageIn,
  only,
  open,
  type Person,
  type Place,
  STILL_PX,
  send,
} from "./chat-support";
import { AUTH_FILE, signUpUser } from "./support";

// Issues and deploys in team chat: the cards under a message, and "Discussed
// in chat" on the issue. The admin (`page`) sees every project, Dana one.

test.use({ storageState: AUTH_FILE });

// Names of this run: the database may hold those of an earlier one.
const RUN = randomUUID().slice(0, 5).toUpperCase();
const DANA = `Dana ${RUN}`;
const SHARED = `W${RUN}1`;
const CLOSED = `W${RUN}2`;

const sql = postgres(process.env.DATABASE_URL ?? "", {
  max: 1,
  onnotice: () => {},
});
let dana: Person;
let channel: Place;
let general: Place;
let runId: string;

/** A project with one issue, and its channel. */
async function addProject(key: string, title: string) {
  const { id: projectId } = only(
    await sql<{ id: string }[]>`
      insert into projects (key, name) values (${key}, ${`ACME ${key}`})
      returning id`
  );
  await sql`
    insert into issues (project_id, number, title, status, type)
    values (${projectId}, 1, ${title}, 'in_progress', 'bug')`;
  const conversation = only(
    await sql<{ id: string }[]>`
      insert into chat_conversations (kind, project_id)
      values ('project', ${projectId}) returning id`
  );
  return { projectId, conversation };
}

test.beforeAll(async ({ browser, baseURL }) => {
  // A sign-in may wait for the rate limit to reset.
  test.setTimeout(180_000);
  dana = await signUpUser(browser, baseURL, { name: DANA, role: "engineer" });
  const shared = await addProject(SHARED, "Import fails at night");
  await addProject(CLOSED, "Nobody tells Dana");
  channel = shared.conversation;
  await sql`
    insert into project_members (project_id, user_id)
    values (${shared.projectId}, ${dana.id})`;
  await sql`
    insert into chat_conversations (kind) values ('general')
    on conflict do nothing`;
  general = only(
    await sql<{ id: string }[]>`
      select id from chat_conversations where kind = 'general'`
  );

  const { id: environmentId } = only(
    await sql<{ id: string }[]>`
      insert into environments (project_id, name, slug, kind)
      values (${shared.projectId}, 'Production', 'live', 'prod') returning id`
  );
  const { id: serverId } = only(
    await sql<{ id: string }[]>`
      insert into servers (name, host, username)
      values (${`Example ${RUN}`}, '192.0.2.5', 'ops') returning id`
  );
  const { id: connectionId } = only(
    await sql<{ id: string }[]>`
      insert into ci_connections (name, provider, forge, base_url)
      values (${`CI ${RUN}`}, 'woodpecker', 'bitbucket',
        ${`https://ci-${RUN.toLowerCase()}.example.com`})
      returning id`
  );
  const component = `acme-${RUN.toLowerCase()}`;
  await sql`
    insert into app_components (component_key, ci_connection_id,
      repo_full_name, bundle_image, notify_secret)
    values (${component}, ${connectionId}, ${`acme/${component}`},
      ${`${component}-deploy`}, 'not-a-secret')`;
  const { id: targetId } = only(
    await sql<{ id: string }[]>`
      insert into deploy_targets (environment_id, component_key, server_id,
        source_branch, deploy_dir, services)
      values (${environmentId}, ${component}, ${serverId}, 'main', '/srv/acme',
        ${["web"]}) returning id`
  );
  runId = only(
    await sql<{ id: string }[]>`
      insert into runs
        (environment_id, description, kind, status, run_at, completed_at)
      values (${environmentId}, 'Deploy v1.2.3', 'deploy', 'failed', now(),
        now()) returning id`
  ).id;
  await sql`
    insert into deployments (target_id, environment_id, run_id, tag, trigger,
      status, started_at, finished_at, chat_posted_at)
    values (${targetId}, ${environmentId}, ${runId}, 'v1.2.3', 'manual',
      'failed', now(), now(), now())`;
});

test.afterAll(async () => {
  try {
    await sql`
      delete from chat_messages where body like ${`%W${RUN}%`}
        or author_id = ${dana.id}`;
    await sql`delete from projects where key in (${SHARED}, ${CLOSED})`;
    await sql`
      delete from app_components where component_key =
        ${`acme-${RUN.toLowerCase()}`}`;
    await sql`delete from ci_connections where name = ${`CI ${RUN}`}`;
    await sql`delete from servers where name = ${`Example ${RUN}`}`;
    await sql`delete from users where name = ${DANA}`;
    await sql`delete from invitations where name = ${DANA}`;
  } finally {
    await sql.end();
  }
});

const CARDS = "Issues and deploys in this message";
const list = (page: Page) =>
  page.getByRole("region", { name: /^Messages in / });
const cardsOf = (page: Page, text: string) =>
  messageIn(list(page), text).getByRole("list", { name: CARDS });

/**
 * Notes, for every message with a card, how many it had when it was added to
 * the page.
 */
const watchCards = (page: Page) =>
  page.addInitScript((label) => {
    const seen: number[] = [];
    Object.assign(window, { cardsSeen: seen });
    new MutationObserver((records) => {
      for (const node of records.flatMap((r) => [...r.addedNodes])) {
        if (!(node instanceof Element)) continue;
        for (const message of node.querySelectorAll("[data-message]")) {
          if (!message.textContent?.includes("Night job")) continue;
          seen.push(
            message.querySelectorAll(`[aria-label="${label}"] a`).length
          );
        }
      }
    }).observe(document, { childList: true, subtree: true });
  }, CARDS);

test("a message shows cards to those who may see what it links to", async ({
  page,
  browser,
}, testInfo) => {
  const body = `Night job: ${CLOSED}-1 and ${SHARED}-1, after ${testInfo.project.use.baseURL}/en/${SHARED}/live/history/${runId}`;
  await send(page, general, body);

  await watchCards(page);
  await open(page, general);
  const cards = cardsOf(page, "Night job").getByRole("link");
  await expect(cards).toHaveCount(3);
  await expect(cards.nth(0)).toContainText("Nobody tells Dana");
  await expect(cards.nth(1)).toContainText("Import fails at night");
  await expect(cards.nth(1)).toContainText("In progress");
  await expect(cards.nth(2)).toContainText("Production");
  await expect(cards.nth(2)).toContainText("v1.2.3");
  await expect(cards.nth(2)).toContainText("Failed");
  // They came with the text, not after it.
  const seen = await page.evaluate(
    () => (window as unknown as { cardsSeen: number[] }).cardsSeen
  );
  expect(seen.length).toBeGreaterThan(0);
  expect(new Set(seen)).toEqual(new Set([3]));

  await as(browser, dana, async (hers) => {
    await open(hers, general);
    const hersCards = cardsOf(hers, "Night job").getByRole("link");
    await expect(hersCards).toHaveCount(2);
    await expect(hers.getByText("Nobody tells Dana")).toHaveCount(0);
    await hersCards.nth(1).click();
    await expect(hers).toHaveURL(new RegExp(`/live/history/${runId}$`));
  });

  await cards.nth(1).click();
  await expect(page).toHaveURL(new RegExp(`/${SHARED}/issues/1$`));
});

test("cards that an edit adds above move nothing that is being read", async ({
  page,
  browser,
}) => {
  await as(browser, dana, async (hers) => {
    const early = await send(hers, channel, "To be edited");
    for (let n = 1; n <= 30; n++) await send(hers, channel, `Line ${n}.`);
    await open(page, channel, { messageId: early });
    await expect(messageIn(list(page), "To be edited")).toBeInViewport();
    const reading = messageIn(list(page), "Line 20.");
    await reading.scrollIntoViewIfNeeded();
    await list(page).hover();
    await page.mouse.wheel(0, 300);
    await expect(messageIn(list(page), "To be edited")).not.toBeInViewport();
    await expect(reading).toBeInViewport();
    await page.waitForTimeout(500);
    const place = await follow(reading);
    const edited = await hers.request.post("/api/chat/edit-message", {
      data: { id: early, body: `Edited ${SHARED}-1` },
    });
    expect(edited.ok(), await edited.text()).toBe(true);
    await expect(cardsOf(page, "Edited")).toBeAttached();
    expect(await place.stop()).toBeLessThan(STILL_PX);
  });
});

test("an issue lists the channel messages that name it", async ({
  page,
  browser,
}) => {
  const root = await send(page, channel, "Who looks at the night?");
  await as(browser, dana, async (hers) => {
    const reply = await hers.request.post("/api/chat/send-message", {
      data: {
        conversationId: channel.id,
        rootId: root,
        body: `I take **${SHARED}-1**`,
        nonce: randomUUID(),
      },
    });
    expect(reply.ok(), await reply.text()).toBe(true);
  });

  await page.goto(`/en/${SHARED}/issues/1`);
  const discussed = page.getByRole("region", { name: "Discussed in chat" });
  const newest = discussed.getByRole("link").first();
  await expect(newest).toContainText(`I take ${SHARED}-1`);
  await expect(newest).toContainText(DANA);
  await expect(newest).toContainText(`ACME ${SHARED}`);
  await newest.click();
  await expect(page).toHaveURL(new RegExp(`t=${root}`));
  const reply = messageIn(
    page.getByRole("region", { name: "Thread" }),
    "I take"
  );
  await expect(reply).toBeInViewport();
});

test("a link to a comment ends at it, below what was said in chat", async ({
  page,
}) => {
  const { id: issueId } = only(
    await sql<{ id: string }[]>`
      insert into issues (project_id, number, title, status, type)
      select id, 2, 'Totals are off', 'in_progress', 'bug'
      from projects where key = ${SHARED} returning id`
  );
  await sql`
    insert into issue_comments (issue_id, body, created_at)
    select ${issueId}, 'Comment ' || n, now() + n * interval '1 second'
    from generate_series(1, 30) n`;
  const { id: commentId } = only(
    await sql<{ id: string }[]>`
      select id from issue_comments
      where issue_id = ${issueId} and body = 'Comment 15'`
  );
  for (let n = 1; n <= 10; n++) {
    await send(page, channel, `${SHARED}-2 again, ${n}`);
  }
  // Slower than the rest of the issue, and there before the scroll is over.
  await page.route("**/api/chat/list-issue-discussions?*", async (route) => {
    await new Promise((resolve) => setTimeout(resolve, 150));
    await route.continue();
  });

  await page.goto(`/en/${SHARED}/issues/2?comment=${commentId}`);
  const comment = page.locator(`#comment-${commentId}`);
  await expect(comment).toBeFocused();
  await expect(
    page.getByRole("region", { name: "Discussed in chat" }).getByRole("link")
  ).toHaveCount(10);
  // Once nothing moves any more, it is where centering it puts it.
  await page.waitForTimeout(1500);
  await expect(comment).toBeInViewport({ ratio: 1 });
  const off = await comment.evaluate((element) => {
    const { top } = element.getBoundingClientRect();
    element.scrollIntoView({ block: "center", behavior: "instant" });
    return Math.abs(element.getBoundingClientRect().top - top);
  });
  expect(off).toBeLessThan(STILL_PX);
});

test("an issue opens when chat fails", async ({ page }) => {
  let asked = 0;
  await page.route("**/api/chat/list-issue-discussions?*", (route) => {
    asked++;
    return route.fulfill({ status: 500, json: { error: "down" } });
  });
  await page.goto(`/en/${SHARED}/issues/1`);
  await expect(page.getByText("No comments yet")).toBeVisible();
  await expect(
    page.getByRole("region", { name: "Discussed in chat" })
  ).toHaveCount(0);
  // Nor is it asked again once the issue is there: it would come late.
  await page.waitForTimeout(1500);
  expect(asked).toBe(1);
});

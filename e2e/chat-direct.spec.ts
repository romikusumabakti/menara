import { randomUUID } from "node:crypto";
import { deflateSync } from "node:zlib";
import { expect, type Locator, type Page, test } from "@playwright/test";
import postgres from "postgres";
import { chatHref } from "../lib/nav-path";
import {
  as,
  gate,
  messageIn,
  only,
  open,
  type Person,
  type Place,
  STILL_PX,
  send,
  storedIn,
  write,
} from "./chat-support";
import { startStorageStub } from "./storage-stub";
import { AUTH_FILE, expectSideBySide, signUpUser } from "./support";

// Direct conversations and files in chat between Dana, Eli and Finn, whom the
// admin (`page`) is never one of. Files go to the storage of storage-stub.ts.
// The suite has no image service, so what a picture's preview would be is
// answered in the page. Whether a browser shows a push cannot be seen here
// (notifications.spec.ts): the last test ends where the push service begins.

test.use({ storageState: AUTH_FILE });

// Names of this run: the database may hold those of an earlier one.
const RUN = randomUUID().slice(0, 5).toUpperCase();
const DANA = `Dana D${RUN}`;
const ELI = `Eli D${RUN}`;
const FINN = `Finn D${RUN}`;
const NAMES = [DANA, ELI, FINN];

const sql = postgres(process.env.DATABASE_URL ?? "", {
  max: 1,
  onnotice: () => {},
});
let dana: Person;
let eli: Person;
let finn: Person;
let stopStorage = async () => {};

test.beforeAll(async ({ browser, baseURL }) => {
  // Three sign-ins, and each may wait for the rate limit to reset.
  test.setTimeout(240_000);
  stopStorage = await startStorageStub();
  const signUp = (name: string) =>
    signUpUser(browser, baseURL, { name, role: "engineer" });
  dana = await signUp(DANA);
  eli = await signUp(ELI);
  finn = await signUp(FINN);
});

test.afterAll(async () => {
  try {
    await sql`
      delete from chat_conversations where id in (
        select conversation_id from chat_members
        join users on users.id = user_id where name = any(${NAMES}))`;
    await sql`delete from users where name = any(${NAMES})`;
    await sql`delete from invitations where name = any(${NAMES})`;
  } finally {
    await sql.end();
    await stopStorage();
  }
});

/** The conversation of whoever has the page with these, as the API starts it. */
async function startWith(page: Page, ...people: Person[]): Promise<Place> {
  const answer = await page.request.post("/api/chat/start-direct", {
    data: { userIds: people.map(({ id }) => id) },
  });
  expect(answer.ok(), await answer.text()).toBe(true);
  return (await answer.json()) as Place;
}

/** All of the conversation is read by whoever has the page. */
async function markRead(page: Page, place: Place) {
  const newest = only(
    await sql<Place[]>`
      select id from chat_messages where conversation_id = ${place.id}
      order by id desc limit 1`
  );
  const marked = await page.request.post("/api/chat/mark-read", {
    data: { conversationId: place.id, messageId: newest.id },
  });
  expect(marked.ok()).toBe(true);
}

const messagesWith = (page: Page, names: string) =>
  page.getByRole("region", { name: `Messages with ${names}` });
const box = (page: Page, names: string) =>
  page.getByRole("textbox", { name: `Message ${names}` });
const conversations = (page: Page) =>
  page.getByRole("navigation", { name: "Conversations" });
const bell = (page: Page) =>
  page.getByRole("button", { name: "Notifications" });
/** A page of the same person that is not in chat, with its stream open. */
async function openElsewhere(page: Page) {
  const stream = page.waitForResponse("**/api/notifications/stream");
  await page.goto("/en/account");
  await stream;
}

/** Nothing of the conversation opens, and the page names nobody of it. */
async function expectNoTrace(page: Page, place: Place, names: string[]) {
  const answer = await page.request.get(
    `/api/chat/get-messages?conversationId=${place.id}&limit=10`
  );
  expect(answer.status()).toBe(404);
  await page.goto(`/en${chatHref(place.id)}`);
  await expect(page.getByText("Page not found")).toBeVisible();
  await expect(conversations(page)).toBeVisible();
  for (const name of names) {
    await expect(conversations(page).getByText(name)).toHaveCount(0);
  }
}

test("a direct conversation is started by keyboard, goes both ways live, and is nobody else's", async ({
  page,
  browser,
}) => {
  await as(browser, dana, async (hers) => {
    await as(browser, eli, async (his) => {
      const stream = his.waitForResponse("**/api/notifications/stream");
      await his.goto("/en/chat");
      await stream;
      await hers.goto("/en/chat");
      await hers.getByRole("button", { name: "New message" }).focus();
      await hers.keyboard.press("Enter");

      const dialog = hers.getByRole("dialog", { name: "New message" });
      const picker = dialog.getByRole("combobox", { name: "Add people" });
      await expect(picker).toBeFocused();
      await hers.keyboard.press("Enter");
      await expect(hers.getByPlaceholder("Search by name…")).toBeFocused();
      await hers.keyboard.type(ELI);
      await expect(hers.getByRole("option")).toHaveCount(1);
      await hers.keyboard.press("Enter");
      await expect(dialog.getByRole("status")).toHaveText(`${ELI} added.`);
      await expect(picker).toBeFocused();
      const people = dialog.getByRole("list", { name: "Chosen people" });
      await expect(people.getByText(ELI)).toBeVisible();
      await hers.keyboard.press("Tab");
      await expect(
        dialog.getByRole("button", { name: `Remove ${ELI}` })
      ).toBeFocused();
      await hers.keyboard.press("Enter");
      await expect(dialog.getByRole("status")).toHaveText(`${ELI} removed.`);
      await expect(picker).toBeFocused();
      await hers.keyboard.press("Enter");
      await expect(hers.getByPlaceholder("Search by name…")).toBeFocused();
      await hers.keyboard.type(ELI);
      await expect(hers.getByRole("option")).toHaveCount(1);
      await hers.keyboard.press("Enter");
      await expect(people.getByText(ELI)).toBeVisible();
      const start = dialog.getByRole("button", { name: "Open conversation" });
      await hers.keyboard.press("Tab");
      await hers.keyboard.press("Tab");
      await expect(start).toBeFocused();
      await hers.keyboard.press("Enter");

      await expect(dialog).toHaveCount(0);
      await expect(box(hers, ELI)).toBeFocused();
      await hers.keyboard.type("Lunch?");
      await hers.keyboard.press("Enter");
      await expect(storedIn(messagesWith(hers, ELI), "Lunch?")).toBeVisible();

      // Listed for Eli with its first message, in a page that was open.
      const row = conversations(his).getByRole("link", { name: DANA });
      await expect(row).toContainText("1 message waiting");
      await row.click();
      const list = messagesWith(his, DANA);
      await expect(storedIn(list, "Lunch?")).toBeVisible();
      await expect(row).not.toContainText("waiting");
      await write(box(his, DANA), "At noon");
      await expect(storedIn(messagesWith(hers, ELI), "At noon")).toBeVisible();

      const place = { id: new URL(hers.url()).searchParams.get("c") ?? "" };
      await expectNoTrace(page, place, NAMES);
      await as(browser, finn, (other) => expectNoTrace(other, place, NAMES));
    });
  });
});

test("a group of three, which is read-only once the others are deactivated", async ({
  browser,
}) => {
  await as(browser, dana, async (hers) => {
    const place = await startWith(hers, eli, finn);
    const names = `${ELI}, ${FINN}`;
    await open(hers, place);
    await as(browser, eli, async (his) => {
      await open(his, place);
      await as(browser, finn, async (other) => {
        await open(other, place);
        await write(box(hers, names), "Hello both");
        for (const [member, others] of [
          [his, `${DANA}, ${FINN}`],
          [other, `${DANA}, ${ELI}`],
        ] as const) {
          const list = messagesWith(member, others);
          await expect(messageIn(list, "Hello both")).toContainText(DANA);
        }
      });
    });
    try {
      await sql`update users set banned = true where id = ${eli.id}`;
      await hers.reload();
      await write(box(hers, names), "Still two of us");
      await expect(
        storedIn(messagesWith(hers, names), "Still two of us")
      ).toBeVisible();
      // The list is read anew after the message above, and would take the box
      // away while it is typed in.
      const lists = gate();
      await hers.route("**/api/chat/list-conversations", async (route) => {
        await lists.opened;
        await route.continue();
      });
      await sql`update users set banned = true where id = ${finn.id}`;
      // An open page finds out without a reload, from the refusal or the list.
      await write(box(hers, names), "Anybody?");
      lists.open();
      await expect(
        hers
          .getByRole("note")
          .filter({ hasText: "Nobody else in this conversation" })
      ).toBeVisible();
      await expect(box(hers, names)).toHaveCount(0);
      await expect(
        storedIn(messagesWith(hers, names), "Hello both")
      ).toBeVisible();
    } finally {
      await sql`
        update users set banned = false
        where id = any(${[eli.id, finn.id]})`;
    }
  });
});

test("the bell counts up live, is empty once it is read in another browser, and stays so while muted", async ({
  browser,
}) => {
  // Without the rows of other conversations with Dana.
  await sql`delete from chat_notices where user_id = ${eli.id}`;
  await as(browser, eli, async (his) => {
    await openElsewhere(his);
    await as(browser, dana, async (hers) => {
      const place = await startWith(hers, eli);
      await send(hers, place, "First");
      await bell(his).click();
      const notices = his.getByRole("dialog").getByRole("listitem");
      const from = (name: string) => notices.filter({ hasText: name });
      await expect(from(DANA)).toContainText(`${DANA}: 1 new message`);
      await send(hers, place, "Second");
      await expect(from(DANA)).toContainText(`${DANA}: 2 new messages`);
      await expect(from(DANA)).not.toContainText("Second");

      await as(browser, eli, async (device) => {
        await open(device, place);
        await expect(
          storedIn(messagesWith(device, DANA), "Second")
        ).toBeVisible();
        await expect(from(DANA)).toHaveCount(0);

        const row = conversations(device)
          .getByRole("listitem")
          .filter({
            has: device.locator(`a[href*="${place.id}"]`),
          });
        await row.hover();
        await row.getByRole("button", { name: "Conversation actions" }).click();
        await device.getByRole("menuitem", { name: "Mute" }).click();
        await expect(row).toContainText("Muted");
      });
      await send(hers, place, "Third");
      // Finn's comes after it: when that is there, Dana's would be as well.
      await as(browser, finn, async (other) => {
        await send(other, await startWith(other, eli), "From Finn");
      });
      await expect(from(FINN)).toContainText(`${FINN}: 1 new message`);
      await expect(from(DANA)).toHaveCount(0);
    });
  });
  await sql`delete from chat_read_positions where user_id = ${eli.id}`;
});

/** A picture of one color, as a browser can read it. */
function png(width: number, height: number): Buffer {
  const table = Array.from({ length: 256 }, (_, n) => {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    return c >>> 0;
  });
  const crc = (bytes: Buffer) => {
    let c = 0xffffffff;
    for (const byte of bytes) c = (table[(c ^ byte) & 255] ?? 0) ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const number = (n: number) => {
    const bytes = Buffer.alloc(4);
    bytes.writeUInt32BE(n);
    return bytes;
  };
  const chunk = (type: string, data: Buffer) => {
    const body = Buffer.concat([Buffer.from(type), data]);
    return Buffer.concat([number(data.length), body, number(crc(body))]);
  };
  const row = Buffer.alloc(1 + width * 3, 0x80);
  row[0] = 0;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk(
      "IHDR",
      Buffer.concat([
        number(width),
        number(height),
        Buffer.from([8, 2, 0, 0, 0]),
      ])
    ),
    chunk("IDAT", deflateSync(Buffer.concat(Array(height).fill(row)))),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}
const PICTURE = png(600, 400);
/** The image service draws the same picture. */
const drawPreviews = (page: Page) =>
  page.route("**/api/chat-files/*?preview=1", (route) =>
    route.fulfill({ contentType: "image/png", body: PICTURE })
  );

const attach = (page: Page, ...files: [name: string, body: Buffer][]) =>
  page.getByTestId("chat-file-input").setInputFiles(
    files.map(([name, buffer]) => ({
      name,
      buffer,
      mimeType: name.endsWith(".png") ? "image/png" : "text/plain",
    }))
  );

/**
 * Follows the last message of the list as it is painted, whichever element
 * shows it: how much its top, its height and the number of them changed.
 */
async function followLast(list: Locator) {
  const tracker = await list.evaluateHandle((el) => {
    const tops: number[] = [];
    const heights: number[] = [];
    const counts = new Set<number>();
    let isOn = true;
    // Measures in the frame itself, like `follow` of chat-support.ts.
    const observer = new IntersectionObserver((entries) => {
      for (const { boundingClientRect: box } of entries) {
        tops.push(box.top);
        heights.push(box.height);
      }
    });
    const frame = () => {
      observer.disconnect();
      if (!isOn) return;
      const all = el.querySelectorAll("article");
      counts.add(all.length);
      const last = all[all.length - 1];
      if (last) observer.observe(last);
      requestAnimationFrame(frame);
    };
    requestAnimationFrame(frame);
    const spread = (values: number[]) =>
      values.length > 1
        ? Math.max(...values) - Math.min(...values)
        : Number.NaN;
    return {
      stop: async () => {
        await new Promise((resolve) => setTimeout(resolve, 200));
        isOn = false;
        return {
          moved: spread(tops),
          grew: spread(heights),
          counts: [...counts],
        };
      },
    };
  });
  return { stop: () => tracker.evaluate((started) => started.stop()) };
}

test("a message keeps its place and height from waiting for its files to stored", async ({
  browser,
}) => {
  await as(browser, dana, async (hers) => {
    await drawPreviews(hers);
    const place = await startWith(hers, eli);
    const list = messagesWith(hers, ELI);
    for (let n = 1; n <= 12; n++) await send(hers, place, `Line ${n}`);

    let upload = gate();
    let sending = gate();
    await hers.route("**/api/chat-files?*", async (route) => {
      await upload.opened;
      await route.continue();
    });
    await hers.route("**/api/chat/send-message", async (route) => {
      await sending.opened;
      await route.continue();
    });
    await open(hers, place);
    await expect(storedIn(list, "Line 12")).toBeVisible();
    for (const [text, files] of [
      ["Only text", []],
      ["With a file", [["notes.txt", Buffer.from("Some notes")]]],
      ["A picture", [["shot.png", PICTURE]]],
      [
        "With both",
        [
          ["plan.txt", Buffer.from("A plan")],
          ["shot.png", PICTURE],
        ],
      ],
    ] as [string, [string, Buffer][]][]) {
      [upload, sending] = [gate(), gate()];
      await attach(hers, ...files);
      await write(box(hers, ELI), text);
      const pending = list.getByRole("article").last();
      await expect(pending).toContainText(text);
      // Its time is there once it is stored, and the clock until then.
      await expect(pending).toContainText("Sending…");
      const cancel = pending.getByRole("button", { name: "Cancel" });
      await expect(cancel).toHaveCount(files.length > 0 ? 1 : 0);
      const isBusy = pending.getByRole("progressbar");
      await expect(isBusy).toHaveCount(files.length);
      const last = await followLast(list);
      upload.open();
      await expect(isBusy).toHaveCount(0);
      await expect(cancel).toHaveCount(0);
      sending.open();
      await expect(storedIn(list, text)).toBeVisible();
      await expect(pending).not.toContainText("Sending…");
      const { moved, grew, counts } = await last.stop();
      expect(moved, text).toBeLessThanOrEqual(STILL_PX);
      expect(grew, text).toBeLessThanOrEqual(STILL_PX);
      expect(counts, text).toHaveLength(1);
    }
  });
});

test("a file in a direct message opens for its members alone", async ({
  page,
  browser,
}) => {
  await as(browser, dana, async (hers) => {
    await as(browser, eli, async (his) => {
      const place = await startWith(hers, eli);
      await Promise.all([hers, his].map(drawPreviews));
      await open(hers, place);
      await open(his, place);
      await attach(
        hers,
        ["figures.txt", Buffer.from("42")],
        ["chart.png", PICTURE]
      );
      await write(box(hers, ELI), "The figures");

      const message = storedIn(messagesWith(his, DANA), "The figures");
      const file = message.getByRole("link", { name: "Download figures.txt" });
      await expect(file).toBeVisible();
      const path = (await file.getAttribute("href")) ?? "";
      const downloading = his.waitForEvent("download");
      await file.click();
      const download = await downloading;
      expect(download.suggestedFilename()).toBe("figures.txt");
      await message.getByRole("button", { name: "View chart.png" }).click();
      const full = his.getByRole("dialog").getByRole("img", {
        name: "chart.png",
      });
      // The picture as it is stored, not its preview.
      await expect
        .poll(() =>
          full.evaluate((image: HTMLImageElement) => image.naturalWidth)
        )
        .toBe(600);
      await expect(full).not.toHaveAttribute("src", /preview|blob/);

      const read = (reader: Page) => reader.request.get(path);
      expect(await (await read(his)).text()).toBe("42");
      expect((await read(page)).status()).toBe(404);
      await as(browser, finn, async (other) => {
        expect((await read(other)).status()).toBe(404);
      });
    });
  });
});

test("an administrator acting as a member sees no trace of direct conversations", async ({
  browser,
  baseURL,
}) => {
  const context = await browser.newContext({ storageState: AUTH_FILE });
  try {
    await as(browser, eli, async (his) => {
      const place = await startWith(his, dana);
      await send(his, place, "Before");
      const page = await context.newPage();
      const acted = await page.request.post(
        "/api/auth/admin/impersonate-user",
        { data: { userId: dana.id }, headers: { origin: baseURL ?? "" } }
      );
      expect(acted.ok()).toBe(true);
      await expectNoTrace(page, place, [ELI, FINN]);
      const stream = page.waitForResponse("**/api/notifications/stream");
      await page.goto("/en/chat");
      await stream;
      await expect(conversations(page)).toBeVisible();
      const asked: string[] = [];
      page.on("request", (request) => asked.push(request.url()));
      await send(his, place, "Meanwhile");
      // A mention in General comes after it, and that one shows.
      const general = only(
        await sql<Place[]>`
          select id from chat_conversations where kind = 'general'`
      );
      const nonce = randomUUID();
      const body = `[@${DANA}](user:${dana.id}) ${nonce}`;
      await send(his, general, body);
      await expect(
        conversations(page).getByRole("link", { name: "General" })
      ).toContainText(/waiting/);
      await expect(
        conversations(page).getByText("Direct messages")
      ).toHaveCount(0);
      await expect(
        page.getByRole("button", { name: "New message" })
      ).toHaveCount(0);
      expect(asked.filter((url) => url.includes(place.id))).toEqual([]);
      await bell(page).click();
      const notices = page.getByRole("dialog").getByRole("listitem");
      await expect(notices.filter({ hasText: "General" })).toHaveCount(1);
      await expect(notices.filter({ hasText: "new message" })).toHaveCount(0);
      await sql`
        delete from chat_messages where conversation_id = ${general.id}
          and body like ${`%${nonce}`}`;
    });
  } finally {
    await context.close();
  }
});

test("a phone in Arabic: the list, then a direct conversation with its files", async ({
  browser,
}) => {
  await as(browser, dana, async (hers) => {
    await drawPreviews(hers);
    const place = await startWith(hers, eli);
    await open(hers, place);
    await attach(
      hers,
      [`${"تقرير ".repeat(12)}.txt`, Buffer.from("1")],
      ["wide.png", PICTURE]
    );
    await write(box(hers, ELI), "مرحبا، هذه الملفات");
    await expect(
      storedIn(messagesWith(hers, ELI), "مرحبا، هذه الملفات")
    ).toBeVisible();
    // Nothing is unread, so the phone opens it at the end.
    await markRead(hers, place);
    await hers.setViewportSize({ width: 390, height: 743 });
    await hers.goto("/ar/chat");
    const row = hers.locator(`#main-content a[href*="${place.id}"]`);
    await expect(row).toBeVisible();
    await expectSideBySide(hers);
    await row.click();
    await expect(row).toBeHidden();
    const list = hers.getByRole("region").filter({ has: hers.locator("ol") });
    await expect(list).toHaveCSS("direction", "rtl");
    const message = storedIn(list, "مرحبا، هذه الملفات").last();
    // Inside the page, however long the name is and however wide the picture.
    for (const part of ["a[download]", "li img"]) {
      await expect(message.locator(part)).toBeVisible();
      const box = await message.locator(part).boundingBox();
      expect(box?.x).toBeGreaterThanOrEqual(0);
      expect((box?.x ?? 0) + (box?.width ?? 0)).toBeLessThanOrEqual(390);
    }
    await expect(
      hers.locator('[data-slot="chat-composer"]').getByRole("textbox")
    ).toBeInViewport();
    // The author is on the right, and nothing is wider than the page.
    const [author, text] = [
      await message.locator("img, [data-slot=avatar]").first().boundingBox(),
      await message.locator("[data-chat-text]").boundingBox(),
    ];
    expect(author?.x).toBeGreaterThan(text?.x ?? Number.NaN);
    await expectSideBySide(hers);
    await hers.getByRole("button", { name: "العودة إلى المحادثات" }).click();
    await expect(row).toBeVisible();
  });
});

/** A device of theirs that pushes go to, at no push service anybody knows. */
async function addDevice({ id }: Person): Promise<string> {
  const device = only(
    await sql<{ id: string }[]>`
      insert into push_subscriptions (user_id, session_id, endpoint, p256dh, auth)
      select user_id, id, ${`https://push.example.com/${randomUUID()}`}, 'x', 'x'
      from sessions where user_id = ${id} limit 1
      returning id`
  );
  return device.id;
}

test("a push is due for the newest message that is still unread, once", async ({
  browser,
}) => {
  await as(browser, dana, async (hers) => {
    const pair = await startWith(hers, eli);
    const group = await startWith(hers, eli, finn);
    await as(browser, eli, async (his) => {
      const device = await addDevice(eli);
      // Read before its push is due.
      await send(hers, pair, "Read at once");
      await markRead(his, pair);
      await send(hers, group, "One");
      const newest = await send(hers, group, "Two");
      const claims = () => sql<
        { messageId: string; pushedId: string | null }[]
      >`
        select conversation_id, pushed_id from chat_notices
        where user_id = ${eli.id} and pushed_id is not null
          and conversation_id = any(${[pair.id, group.id]})`;
      // Ten seconds after the message. The device is given up then: nothing
      // is sent to an address that is no push service's.
      await expect
        .poll(
          async () =>
            (await sql`select 1 from push_subscriptions where id = ${device}`)
              .length,
          { timeout: 25_000 }
        )
        .toBe(0);
      expect(await claims()).toEqual([
        { conversation_id: group.id, pushed_id: newest },
      ]);
    });
  });
});

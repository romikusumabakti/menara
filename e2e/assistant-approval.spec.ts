import { expect, type Page, test } from "@playwright/test";
import { AUTH_FILE } from "./support";

// The Assistant's approval card in a chat, over stubbed assistant and
// approvals APIs: an answer awaiting the person's approval shows the card of
// its agent_approvals record in place, and Approve sends the decision and
// reads the chat again (the server queues the continuation; its round-trip
// has its own suites: tests/assistant-approval-turn*.test.ts).

const SHOTS = process.env.APPROVALS_SHOTS_DIR;
const CHAT = "0193a000-0000-7000-8000-0000000000c1";
const APPROVAL = "0193a000-0000-7000-8000-0000000000a1";

test.use({ storageState: AUTH_FILE });

test.beforeEach(async ({ context, baseURL }) => {
  await context.addCookies([
    { name: "NEXT_LOCALE", value: "en", url: baseURL ?? "" },
  ]);
});

function approval(status: "pending" | "approved") {
  const now = Date.now();
  return {
    id: APPROVAL,
    status,
    actionId: "database.drop",
    summary: {
      titleKey: "actions.database.drop",
      params: { database: "acme_app" },
      target: "acme_app",
    },
    reasons: ["irreversible"],
    strong: false,
    channel: "assistant",
    clientName: null,
    conversationId: CHAT,
    environment: { id: "e1", name: "ACME QA", kind: "dev" },
    createdAt: new Date(now - 30_000).toISOString(),
    expiresAt: new Date(now + 9 * 60_000).toISOString(),
    decidedAt: status === "pending" ? null : new Date(now).toISOString(),
    consumedAt: null,
  };
}

function conversation() {
  const at = new Date(Date.now() - 60_000).toISOString();
  return {
    id: CHAT,
    title: "Drop the ACME app database",
    temporary: false,
    pinnedAt: null,
    drafts: [],
    messages: [
      {
        id: "0193a000-0000-7000-8000-000000000101",
        role: "user",
        content: "Drop the acme_app database on ACME QA.",
        status: "done",
        errorCode: null,
        sources: null,
        parts: null,
        attachmentIds: [],
        files: [],
        context: {
          kind: "auto",
          label: null,
          deleted: false,
          projectId: null,
          environmentId: null,
        },
        createdAt: at,
        toolCalls: [],
      },
      {
        id: "0193a000-0000-7000-8000-000000000102",
        role: "assistant",
        content: "",
        status: "awaiting_approval",
        errorCode: null,
        sources: [],
        parts: [
          { type: "step-start" },
          {
            type: "text",
            text: "I will drop it once you approve.",
            state: "done",
          },
          {
            type: "dynamic-tool",
            toolName: "drop_database",
            toolCallId: "call-1",
            state: "approval-requested",
            input: { database: "acme_app" },
            approval: { id: APPROVAL },
          },
        ],
        attachmentIds: [],
        files: [],
        context: null,
        createdAt: at,
        toolCalls: [],
      },
    ],
  };
}

/** Stubs the chat and its approval; returns what the page sent and read. */
async function stubChat(page: Page) {
  const seen = {
    decisions: [] as unknown[],
    conversationReads: 0,
    /** Decide the approval elsewhere (the approval page, another tab). */
    decideElsewhere: () => {},
  };
  let current = approval("pending");
  seen.decideElsewhere = () => {
    current = approval("approved");
  };
  await page.route("**/api/assistant/allowance", (route) =>
    route.fulfill({
      json: {
        enabled: true,
        usedFraction: 0.1,
        capReached: false,
        resetsAt: new Date(Date.now() + 3_600_000).toISOString(),
        readsImages: true,
      },
    })
  );
  // The chat needs a project to ask about.
  await page.route("**/api/project-catalog/list-projects", (route) =>
    route.fulfill({
      json: [
        {
          id: "0193a000-0000-7000-8000-000000000001",
          key: "ACME",
          name: "ACME App",
          description: null,
          groupId: null,
          createdAt: new Date(0).toISOString(),
          updatedAt: new Date(0).toISOString(),
        },
      ],
    })
  );
  await page.route("**/api/assistant/get-conversation**", (route) => {
    seen.conversationReads += 1;
    return route.fulfill({ json: conversation() });
  });
  await page.route("**/api/assistant/answer-stream**", (route) =>
    route.fulfill({ status: 204 })
  );
  await page.route("**/api/approvals/**", async (route) => {
    const request = route.request();
    if (request.method() === "POST") {
      seen.decisions.push(request.postDataJSON());
      current = approval("approved");
    }
    return route.fulfill({ json: current });
  });
  return seen;
}

test("an answer awaiting approval shows the card in the chat, and Approve decides it", async ({
  page,
}, testInfo) => {
  const seen = await stubChat(page);
  await page.goto(`/en/assistant?c=${CHAT}`);

  const card = page.locator("[data-approval-part]");
  await expect(card).toHaveAttribute("data-approval-part", "pending");
  await expect(card.getByText("acme_app").first()).toBeVisible();
  await expect(card.getByText(/Expires in \d+:\d\d/)).toBeVisible();
  await expect(
    page.getByText("Waiting for your approval.", { exact: false })
  ).toBeVisible();
  if (SHOTS) {
    await page.screenshot({
      path: `${SHOTS}/assistant-approval-${testInfo.project.name}.png`,
      fullPage: true,
    });
  }

  const readsBefore = seen.conversationReads;
  await card.getByRole("button", { name: "Approve" }).click();
  await expect(card).toHaveAttribute("data-approval-part", "approved");
  expect(seen.decisions).toEqual([{ decision: "approve" }]);
  // The chat is read again, to follow the continuation the server queued.
  await expect.poll(() => seen.conversationReads).toBeGreaterThan(readsBefore);
});

test("a decision made elsewhere shows on the chat's card, and the chat is read again", async ({
  page,
}) => {
  const seen = await stubChat(page);
  await page.goto(`/en/assistant?c=${CHAT}`);
  const card = page.locator("[data-approval-part]");
  await expect(card).toHaveAttribute("data-approval-part", "pending");
  const readsBefore = seen.conversationReads;
  seen.decideElsewhere();
  // The pending card polls its approval every 5 s.
  await expect(card).toHaveAttribute("data-approval-part", "approved", {
    timeout: 10_000,
  });
  await expect.poll(() => seen.conversationReads).toBeGreaterThan(readsBefore);
  expect(seen.decisions).toEqual([]);
});

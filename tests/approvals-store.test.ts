import { readFileSync } from "node:fs";
import { IntlMessageFormat } from "intl-messageformat";
import { describe, expect, it, vi } from "vitest";
import { applyBranding } from "@/i18n/branding";
import { locales } from "@/i18n/locales";
import { activityArea } from "@/lib/activity-areas";
import { NOTIFICATION_TYPES } from "@/lib/db/schema";
import { PUSH_DEFAULTS } from "@/lib/notifications/prefs";

// The approval store's pure parts and its words: the binding an agent call
// is keyed by, the page's address, the coded refusals, the notification and
// the activity rows in all five locales. The store's SQL (reuse, consume
// exactly once, expiry, denial) runs against a real Postgres in
// tests/approvals-scratch.test.ts.

vi.mock("@/lib/instance-branding", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/instance-branding")>()),
  getBranding: async () => ({
    name: "ACME Ops",
    company: null,
    accent: "blue",
    logo: null,
    logoDark: null,
    version: "1",
  }),
}));

const { approvalPath, approvalUrl, bindingOf, APPROVAL_TTL_MS } = await import(
  "@/lib/approvals/store"
);
const { renderPush } = await import("@/lib/notifications/render");

type Messages = Record<string, Record<string, unknown>>;
const messages = (locale: string): Messages =>
  JSON.parse(readFileSync(`messages/${locale}.json`, "utf8"));

function format(text: unknown, locale: string, params = {}): string {
  expect(typeof text).toBe("string");
  expect(String(text).trim()).not.toBe("");
  expect(String(text)).not.toMatch(/<[a-z]+>/i);
  expect(String(text).toLowerCase()).not.toContain("panel");
  return String(
    new IntlMessageFormat(
      applyBranding(String(text), {
        appName: "Menara",
        companyName: null,
        allowedEmailDomain: "example.com",
      }),
      locale
    ).format(params)
  );
}

describe("bindingOf", () => {
  it("binds an MCP call to its client", () => {
    expect(
      bindingOf({ channel: "mcp", client: "Claude", clientId: "client-1" })
    ).toEqual({ channel: "mcp", bindingKey: "client-1" });
  });

  it("binds an Assistant call to its conversation", () => {
    expect(
      bindingOf({
        channel: "assistant",
        conversationId: "0197f3a0-1b2c-7def-8000-0000000000c1",
      })
    ).toEqual({
      channel: "assistant",
      bindingKey: "0197f3a0-1b2c-7def-8000-0000000000c1",
    });
  });

  it("refuses a UI call and an agent call without its key", () => {
    expect(() => bindingOf({ channel: "ui" })).toThrow(/agent/);
    expect(() => bindingOf({ channel: "mcp", client: "Claude" })).toThrow(
      /clientId/
    );
    expect(() => bindingOf({ channel: "assistant" })).toThrow(/conversationId/);
  });
});

describe("approval address", () => {
  it("is the locale-less page path (the app adds the locale)", () => {
    expect(approvalPath("abc")).toBe("/approvals/abc");
  });

  it("is absolute on the instance origin for agents", () => {
    const previous = process.env.BETTER_AUTH_URL;
    process.env.BETTER_AUTH_URL = "https://ops.example.com/";
    try {
      expect(approvalUrl("abc")).toBe("https://ops.example.com/approvals/abc");
    } finally {
      if (previous === undefined) delete process.env.BETTER_AUTH_URL;
      else process.env.BETTER_AUTH_URL = previous;
    }
  });

  it("expires after ten minutes", () => {
    expect(APPROVAL_TTL_MS).toBe(10 * 60 * 1000);
  });
});

const ERROR_CODES = [
  "agentEnvironmentReadOnly",
  "actionNotFound",
  "approvalRequired",
  "approvalDenied",
  "approvalExpired",
  "approvalAlreadyUsed",
  "approvalMismatch",
  "approvalAlreadyDecided",
  "approvalImpersonation",
] as const;

const ACTIVITY_KEYS = [
  "approvalRequested",
  "approvalApproved",
  "approvalDenied",
  "approvalExpired",
] as const;

describe("approval messages", () => {
  const en = messages("en");

  for (const locale of locales) {
    it(`${locale} words every approval refusal`, () => {
      const m = messages(locale);
      for (const code of ERROR_CODES) {
        format(m.actionErrors?.[code], locale, {
          kind: "prod",
          name: "drop_database",
          approvalId: "a1",
          url: "https://ops.example.com/approvals/a1",
        });
      }
      expect(
        format(m.actionErrors?.agentEnvironmentReadOnly, locale, {
          kind: "unset",
        })
      ).not.toContain("unset");
    });

    it(`${locale} words the notification and its push setting`, () => {
      const m = messages(locale);
      for (const channel of ["mcp", "assistant"]) {
        const text = format(m.notifications?.approval_requested, locale, {
          channel,
          client: "ACME Agent",
        });
        if (channel === "mcp") expect(text).toContain("ACME Agent");
        else expect(text).not.toContain("ACME Agent");
      }
      const account = m.account as {
        notifications: {
          groups: Record<string, string>;
          kinds: Record<string, string>;
        };
      };
      format(account.notifications.groups.approvals, locale);
      format(account.notifications.kinds.approval_requested, locale);
    });

    it(`${locale} words the four approval activity rows`, () => {
      const m = messages(locale);
      for (const key of ACTIVITY_KEYS) {
        for (const channel of ["mcp", "assistant"]) {
          const text = format(m.activity?.[key], locale, {
            actor: "Ada",
            action: "database.drop",
            channel,
            client: "ACME Agent",
          });
          expect(text, key).toContain("Ada");
          expect(text, key).toContain("database.drop");
        }
      }
    });
  }

  it("id is translated, not a copy of en", () => {
    const id = messages("id");
    for (const code of ERROR_CODES) {
      expect(id.actionErrors?.[code], code).not.toBe(en.actionErrors?.[code]);
    }
    for (const key of ACTIVITY_KEYS) {
      expect(id.activity?.[key], key).not.toBe(en.activity?.[key]);
    }
    expect(id.notifications?.approval_requested).not.toBe(
      en.notifications?.approval_requested
    );
  });
});

describe("approval activity rows", () => {
  it("belong to the instance area, beside mcp. and assistant.", () => {
    for (const action of [
      "approval.requested",
      "approval.approved",
      "approval.denied",
      "approval.expired",
    ]) {
      expect(activityArea(action), action).toBe("instance");
    }
  });

  it("are rendered by the activity feed", () => {
    const feed = readFileSync(
      "web/routes/$locale/_app/-components/admin/activity-feed.tsx",
      "utf8"
    );
    for (const [action, key] of [
      ["approval.requested", "approvalRequested"],
      ["approval.approved", "approvalApproved"],
      ["approval.denied", "approvalDenied"],
      ["approval.expired", "approvalExpired"],
    ]) {
      expect(feed).toContain(`case "${action}"`);
      expect(feed).toContain(`t("${key}"`);
    }
  });
});

describe("approval notification", () => {
  it("is a kind of its own that pushes by default", () => {
    expect(NOTIFICATION_TYPES).toContain("approval_requested");
    expect(PUSH_DEFAULTS.approval_requested).toBe(true);
  });

  it("pushes the bell's sentence", async () => {
    expect(
      await renderPush(
        {
          type: "approval_requested",
          data: { channel: "mcp", client: "ACME Agent" },
        },
        "en"
      )
    ).toEqual({ title: "ACME Agent asks for your approval", body: "" });
    expect(
      (
        await renderPush(
          { type: "approval_requested", data: { channel: "assistant" } },
          "en"
        )
      ).title
    ).toBe("The Assistant asks for your approval");
  });
});

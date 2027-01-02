import { readFileSync } from "node:fs";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import type { AccessScope } from "@/lib/access-scope";
import {
  SUMMARY_SECRET_CHANGED,
  SUMMARY_VALUE_REMOVED,
} from "@/lib/actions/types";
import type { ProjectRole } from "@/lib/permissions";

// Notifications, the person's own profile, captured mail, the Mailpit
// settings and the DB client's saved queries for agents (batch 12b Task 4):
// every action runs the scope-taking core the UI route calls too, against an
// in-memory database. Own data is reached through the scope's user id alone
// (a foreign notification does not exist), mail text passes the secret-line
// filter, the delete and the avatar removal wait for an approval, no answer
// carries a password, and saved-query writes need only database:read.

process.env.SECRETS_KEY ??= Buffer.alloc(32, 7).toString("base64");

const ENV_ID = "0197f3a0-1b2c-7def-8000-0123456789e1";
const PROJECT_ID = "0197f3a0-1b2c-7def-8000-0123456789f1";
const USER_ID = "0197f3a0-1b2c-7def-8000-0123456789a9";
const OTHER_ID = "0197f3a0-1b2c-7def-8000-0123456789b8";
const N_MINE = "0197f3a0-1b2c-7def-8000-0123456789c1";
const N_MINE_2 = "0197f3a0-1b2c-7def-8000-0123456789c2";
const N_THEIRS = "0197f3a0-1b2c-7def-8000-0123456789c3";
const QUERY_ID = "0197f3a0-1b2c-7def-8000-0123456789d1";
const VIA = {
  channel: "mcp" as const,
  client: "ACME Agent",
  clientId: "client-1",
};
const where = { project: "ACME", environment: "qa" };
const TOKEN_LINK =
  "https://app.acme.example/reset?token=abcdef0123456789abcdef0123";

type Row = Record<string, unknown>;
type Cond =
  | { op: "eq"; col: string; val: unknown }
  | { op: "isNull"; col: string }
  | { op: "and"; cs: (Cond | undefined)[] };

const state = vi.hoisted(() => ({
  kind: "dev" as string | null,
  activity: [] as Record<string, unknown>[],
  notifications: [] as Row[],
  user: {} as Row,
  updates: [] as { table: string; values: Row }[],
  inserts: [] as { table: string; values: Row; conflict?: Row }[],
  deletes: [] as string[],
  accounts: [] as { userId: string; providerId: string }[],
  uniqueViolation: false,
}));

vi.mock("@/lib/auth-session", () => ({
  requireSession: vi.fn(async () => {
    throw new Error("An agent call has no session");
  }),
  getServerSession: vi.fn(async () => null),
}));
vi.mock("@/lib/activity", () => ({
  recordActivity: async (input: Record<string, unknown>) => {
    state.activity.push(input);
  },
}));
vi.mock("@/server/i18n", () => ({
  getServerTranslator: async () => (key: string) => key,
  getTranslatorFor: async () => ({ t: (key: string) => key }),
}));
// Team chat's rows are in chat-agents-scratch.test.ts.
vi.mock("@/lib/chat/agents", async (original) => ({
  ...(await original<typeof import("@/lib/chat/agents")>()),
  currentScope: async (scope: unknown) => scope,
}));
vi.mock("@/lib/chat/notices", async (original) => ({
  ...(await original<typeof import("@/lib/chat/notices")>()),
  listChatNotices: async () => [],
  countChatNotices: async () => 0,
  dismissChatNotices: async (_scope: unknown, only?: object) =>
    only ? "none" : "done",
}));

// drizzle's eq/and/isNull become plain conditions the fake database reads.
vi.mock("drizzle-orm", async (importOriginal) => ({
  ...(await importOriginal<typeof import("drizzle-orm")>()),
  eq: (col: { name: string }, val: unknown) => ({
    op: "eq",
    col: col.name,
    val,
  }),
  isNull: (col: { name: string }) => ({ op: "isNull", col: col.name }),
  and: (...cs: unknown[]) => ({ op: "and", cs }),
}));

vi.mock("@/lib/db", async () => {
  const { getTableName } =
    await vi.importActual<typeof import("drizzle-orm")>("drizzle-orm");
  const matches = (cond: Cond | undefined, row: Row): boolean => {
    if (!cond) return true;
    if (cond.op === "and") return cond.cs.every((c) => matches(c, row));
    if (cond.op === "isNull") return row[cond.col] == null;
    return row[cond.col] === cond.val;
  };
  const rowsOf = (table: string): Row[] =>
    table === "environments"
      ? [{ id: ENV_ID, projectId: PROJECT_ID, kind: state.kind, slug: "qa" }]
      : table === "notifications"
        ? state.notifications
        : table === "users"
          ? [state.user]
          : [];
  const thenable = (value: () => unknown) => {
    return {
      // biome-ignore lint/suspicious/noThenProperty: a drizzle query is thenable.
      then: (r: (v: unknown) => unknown) => Promise.resolve(value()).then(r),
    };
  };
  const select = () => ({
    from: (t: unknown) => {
      const name = getTableName(t as never);
      let cond: Cond | undefined;
      const q: Record<string, unknown> = {
        where: (c: Cond) => {
          cond = c;
          return q;
        },
        limit: () => q,
        orderBy: () => q,
        innerJoin: () => q,
        ...thenable(() =>
          name === "notifications"
            ? rowsOf(name).filter((row) => matches(cond, row))
            : rowsOf(name)
        ),
      };
      return q;
    },
  });
  const update = (t: unknown) => {
    const name = getTableName(t as never);
    return {
      set: (values: Row) => ({
        where: (cond: Cond) => {
          const hit = () => {
            state.updates.push({ table: name, values });
            if (name === "users" && state.uniqueViolation) {
              throw Object.assign(new Error("duplicate"), { code: "23505" });
            }
            const rows = rowsOf(name).filter((row) => matches(cond, row));
            for (const row of rows) {
              if ("readAt" in values) row.read_at = values.readAt;
            }
            return rows;
          };
          return {
            returning: async () => hit(),
            ...thenable(hit),
          };
        },
      }),
    };
  };
  const insert = (t: unknown) => {
    const name = getTableName(t as never);
    return {
      values: (values: Row) => {
        const entry = { table: name, values } as {
          table: string;
          values: Row;
          conflict?: Row;
        };
        state.inserts.push(entry);
        return {
          onConflictDoUpdate: async (conflict: Row) => {
            entry.conflict = conflict;
          },
        };
      },
    };
  };
  const handle: Record<string, unknown> = {
    select,
    update,
    insert,
    delete: (t: unknown) => ({
      where: () => {
        state.deletes.push(getTableName(t as never));
        return { returning: async () => [{ id: ENV_ID }] };
      },
    }),
    query: {
      accounts: {
        findFirst: async ({
          where: w,
        }: {
          where: { userId: string; providerId: string };
        }) =>
          state.accounts.find(
            (a) => a.userId === w.userId && a.providerId === w.providerId
          ),
      },
    },
    transaction: async (fn: (tx: unknown) => Promise<unknown>) => fn(handle),
  };
  return { db: handle, pgClient: vi.fn() };
});

vi.mock("@/lib/environments", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/environments")>()),
  environmentName: vi.fn(async () => "ACME QA"),
}));
const avatars = vi.hoisted(() => ({ removeAvatar: vi.fn(async () => {}) }));
vi.mock("@/lib/avatars", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/avatars")>()),
  ...avatars,
}));

const consumed = vi.hoisted(() => ({
  consumedApproval: vi.fn(
    async (): Promise<{ strong: boolean } | null> => null
  ),
  verifiedStrongReadGrant: vi.fn(async () => false),
}));
vi.mock("@/lib/approvals/consumed", () => consumed);
const approvals = vi.hoisted(() => ({
  requestApproval: vi.fn(async () => ({
    id: "approval-1",
    url: "https://ops.example.com/approvals/approval-1",
    expiresAt: new Date("2026-12-08T10:10:00Z"),
    reused: false,
  })),
  consumeApproval: vi.fn(
    async (): Promise<{ status: string; id?: string }> => ({ status: "none" })
  ),
  peekApproval: vi.fn(async () => "none"),
  activeStrongReadGrant: vi.fn(async () => null),
  recentlyDeniedStrongReadGrant: vi.fn(async () => null),
  requestStrongReadGrant: vi.fn(async () => null),
}));
vi.mock("@/lib/approvals/store", () => approvals);

vi.mock("@/lib/assistant/viewer", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/assistant/viewer")>()),
  loadProjectEntries: vi.fn(async () => [
    {
      id: PROJECT_ID,
      key: "ACME",
      name: "Acme",
      group: null,
      description: null,
    },
  ]),
}));
vi.mock("@/lib/environment-slug", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/environment-slug")>()),
  resolveEnvironmentBySlug: vi.fn(async (projectId: string, slug: string) =>
    projectId === PROJECT_ID && slug === "qa"
      ? {
          environment: { id: ENV_ID, projectId: PROJECT_ID, slug: "qa" },
          canonicalSlug: "qa",
          viaAlias: false,
        }
      : null
  ),
}));

const mailpit = vi.hoisted(() => ({
  getMailpitMessage: vi.fn(),
  getMailpitHeaders: vi.fn(),
  getMailpitRaw: vi.fn(),
  getMailpitPart: vi.fn(),
  getMailpitInfo: vi.fn(),
  listMailpitMessages: vi.fn(),
  deleteMailpitMessages: vi.fn(async () => {}),
  deleteMailpitSearch: vi.fn(async () => {}),
  config: vi.fn(
    async (): Promise<{
      url: string;
      username: string | null;
      password: string | null;
    } | null> => ({
      url: "https://mail.acme.example",
      username: "ada",
      password: "stored-mail-password-1",
    })
  ),
}));
vi.mock("@/lib/mailpit/client", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/mailpit/client")>()),
  getMailpitMessage: mailpit.getMailpitMessage,
  getMailpitHeaders: mailpit.getMailpitHeaders,
  getMailpitRaw: mailpit.getMailpitRaw,
  getMailpitPart: mailpit.getMailpitPart,
  getMailpitInfo: mailpit.getMailpitInfo,
  listMailpitMessages: mailpit.listMailpitMessages,
  deleteMailpitMessages: mailpit.deleteMailpitMessages,
  deleteMailpitSearch: mailpit.deleteMailpitSearch,
}));
vi.mock("@/lib/mailpit/config", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/mailpit/config")>()),
  loadMailpitConfig: mailpit.config,
}));

const editor = vi.hoisted(() => ({
  listHistoryFor: vi.fn(async () => ({ entries: [], nextBefore: null })),
  listSavedQueriesFor: vi.fn(async () => []),
  createSavedQueryFor: vi.fn(async (_scope: unknown, input: Row) => ({
    id: QUERY_ID,
    ...input,
  })),
  updateSavedQueryFor: vi.fn(async (_scope: unknown, id: string) => ({ id })),
  deleteSavedQueryFor: vi.fn(async (_scope: unknown, id: string) => ({ id })),
  savedQueryProjectIdOf: vi.fn(async (): Promise<string | null> => PROJECT_ID),
}));
vi.mock("@/server/services/db-client-queries", async (importOriginal) => ({
  ...(await importOriginal<
    typeof import("@/server/services/db-client-queries")
  >()),
  ...editor,
}));

const { getAction } = await import("@/lib/actions/registry");
const { needsApproval } = await import("@/lib/actions/approval-rule");
const { actionScope } = await import("@/lib/mcp/tool-access");
const { runAgentAction } = await import("@/lib/actions/run-agent");
const { REDACTED_LINE } = await import("@/lib/assistant/secret-filter");
const { maskWriteOnly, WRITE_ONLY_MASK } = await import(
  "@/lib/assistant/write-only"
);
const { requireSession } = await import("@/lib/auth-session");
const { decryptSecret } = await import("@/lib/secrets");

function scopeOf(role: ProjectRole | null, orgRole = "engineer"): AccessScope {
  return {
    userId: USER_ID,
    orgRole: orgRole as AccessScope["orgRole"],
    projectRoles: role ? { [PROJECT_ID]: role } : {},
    seesAllProjects: orgRole === "admin",
  };
}
const engineer = scopeOf("engineer");
const admin = scopeOf("engineer", "admin");
const caller = (scope: AccessScope) => ({
  scope,
  via: VIA,
  bindingKey: "client-1",
});
const run = (id: string, input: unknown = {}, scope = engineer) =>
  runAgentAction(caller(scope), id, input);

function action(id: string) {
  const def = getAction(id);
  if (!def) throw new Error(`missing action ${id}`);
  return def;
}

/** A consumed approval the store reads back. */
function approved() {
  approvals.consumeApproval.mockResolvedValue({
    status: "consumed",
    id: "approval-7",
  });
  consumed.consumedApproval.mockResolvedValue({ strong: false });
}

beforeEach(() => {
  vi.clearAllMocks();
  state.kind = "dev";
  state.activity = [];
  state.updates = [];
  state.inserts = [];
  state.deletes = [];
  state.uniqueViolation = false;
  state.accounts = [];
  state.notifications = [
    { id: N_MINE, user_id: USER_ID, read_at: null, type: "run_failed" },
    { id: N_MINE_2, user_id: USER_ID, read_at: null, type: "issue_assigned" },
    { id: N_THEIRS, user_id: OTHER_ID, read_at: null, type: "run_failed" },
  ];
  state.user = {
    name: "Ada Acme",
    preferredName: null,
    title: "Engineer",
    bio: "Builds things",
    timezone: "Asia/Jakarta",
    workingHours: null,
    statusEmoji: null,
    statusText: null,
    statusExpiresAt: null,
    accentColor: null,
    motif: null,
    locale: "en",
  };
  approvals.consumeApproval.mockResolvedValue({ status: "none" });
  consumed.consumedApproval.mockResolvedValue(null);
  mailpit.config.mockResolvedValue({
    url: "https://mail.acme.example",
    username: "ada",
    password: "stored-mail-password-1",
  });
});

const OWN_DATA = [
  "notifications.list",
  "notifications.unreadCount",
  "notifications.markRead",
  "notifications.markAllRead",
  "notifications.getPreferences",
  "notifications.setPreferences",
  "profile.account",
  "profile.update",
  "profile.setStatus",
  "profile.clearStatus",
  "profile.setAccentColor",
  "profile.setMotif",
  "profile.setTimeZone",
  "profile.setLocale",
  "profile.removeAvatar",
];
const MAIL_READS = [
  "mail.configured",
  "mail.list",
  "mail.get",
  "mail.source",
  "mailpitSettings.get",
];
const MAIL_WRITES = [
  "mail.delete",
  "mailpitSettings.save",
  "mailpitSettings.test",
];
const EDITOR_READS = ["dbClient.history", "dbClient.listSavedQueries"];
const EDITOR_WRITES = [
  "dbClient.createSavedQuery",
  "dbClient.updateSavedQuery",
  "dbClient.deleteSavedQuery",
];

describe("the definitions", () => {
  it("makes the own-data actions a signed-in person's, with no target", () => {
    for (const id of OWN_DATA) {
      const def = action(id);
      expect(def.permission, id).toEqual({ signedIn: true });
      expect(def.environment, id).toBe("none");
      expect(def.strong, id).toBe(false);
      expect(def.area, id).toBe("profile");
    }
  });

  it("binds mail to the agent environment rule", () => {
    for (const id of [...MAIL_READS, ...MAIL_WRITES]) {
      expect(action(id).environment, id).toBe("agentRule");
      expect(action(id).area, id).toBe("mail");
    }
    for (const id of [...EDITOR_READS, ...EDITOR_WRITES]) {
      expect(action(id).environment, id).toBe("none");
    }
  });

  it("maps the scopes: profile:write, mail:write, and database:read for saved queries", () => {
    for (const id of OWN_DATA) {
      expect(actionScope(action(id)), id).toBe(
        action(id).risk === "read" ? "read" : "profile:write"
      );
    }
    for (const id of MAIL_READS)
      expect(actionScope(action(id)), id).toBe("read");
    for (const id of MAIL_WRITES) {
      expect(actionScope(action(id)), id).toBe("mail:write");
    }
    // They change no database: database:read, though the area writes.
    for (const id of [...EDITOR_READS, ...EDITOR_WRITES]) {
      expect(actionScope(action(id)), id).toBe("database:read");
    }
    expect(actionScope(action("dbClient.execute"))).toBe("databases:write");
    expect(actionScope(action("dbClient.applyEdits"))).toBe("databases:write");
  });

  it("asks for an approval only for what cannot be undone", () => {
    const dev = { kind: "dev" as const };
    const reasons = (id: string, input: unknown = {}, scope = engineer) =>
      needsApproval(action(id), input, dev, scope).reasons;
    for (const id of OWN_DATA.filter((id) => id !== "profile.removeAvatar")) {
      expect(reasons(id), id).toEqual([]);
    }
    expect(reasons("profile.removeAvatar")).toEqual(["irreversible"]);
    expect(reasons("mail.get")).toEqual([]);
    expect(reasons("mail.delete", { target: { scope: "all" } })).toEqual([
      "irreversible",
    ]);
    expect(reasons("mailpitSettings.test")).toEqual([]);
    expect(
      reasons("mailpitSettings.save", { url: "https://m.acme.example" })
    ).toEqual([]);
    // An empty URL deletes the connection and its stored password.
    expect(reasons("mailpitSettings.save", { url: "" })).toEqual([
      "irreversible",
    ]);
    expect(reasons("dbClient.createSavedQuery")).toEqual([]);
    expect(reasons("dbClient.updateSavedQuery")).toEqual([]);
    expect(reasons("dbClient.deleteSavedQuery")).toEqual(["irreversible"]);
    // Environment rule on demo, and refusal on production for an engineer.
    expect(
      needsApproval(
        action("mailpitSettings.save"),
        { url: "https://m.acme.example" },
        { kind: "demo" },
        engineer
      ).reasons
    ).toEqual(["demo"]);
    expect(() =>
      needsApproval(
        action("mail.delete"),
        { target: { scope: "all" } },
        { kind: "prod" },
        engineer
      )
    ).toThrow();
    // An admin may on production, elevated and behind an approval.
    expect(
      needsApproval(
        action("mail.delete"),
        { target: { scope: "all" } },
        { kind: "prod" },
        admin
      ).reasons
    ).toEqual(["irreversible", "elevated"]);
    // Reading production mail is open.
    expect(
      needsApproval(action("mail.list"), {}, { kind: "prod" }, engineer).needed
    ).toBe(false);
  });

  it("declares the Mailpit password write-only", () => {
    expect(action("mailpitSettings.save").writeOnlyInputs).toEqual([
      "password",
    ]);
    expect(action("mailpitSettings.test").writeOnlyInputs).toEqual([
      "password",
    ]);
    expect(
      maskWriteOnly("save_mailpit_settings", {
        ...where,
        url: "https://mail.acme.example",
        password: "typed-mail-password-2",
      })
    ).toMatchObject({ password: WRITE_ONLY_MASK });
  });
});

describe("notifications are the caller's own", () => {
  it("lists only the caller's notifications", async () => {
    const result = await run("notifications.list");
    expect(result.status).toBe("ok");
    const listed = (result as { output: { notifications: { id: string }[] } })
      .output.notifications;
    expect(listed.map((n) => n.id).sort()).toEqual([N_MINE, N_MINE_2].sort());
    expect(await run("notifications.unreadCount")).toMatchObject({
      status: "ok",
    });
  });

  it("marks one of the caller's notifications read", async () => {
    expect(await run("notifications.markRead", { id: N_MINE })).toEqual({
      status: "ok",
      output: { id: N_MINE, read: true },
    });
    expect(state.notifications[0]?.read_at).toBeInstanceOf(Date);
    expect(state.notifications[1]?.read_at).toBeNull();
  });

  it("answers not found for another person's notification and leaves it unread", async () => {
    const result = await run("notifications.markRead", { id: N_THEIRS });
    expect(result).toMatchObject({
      status: "refused",
      code: "notificationNotFound",
    });
    expect(state.notifications[2]?.read_at).toBeNull();
  });

  it("marks only the caller's notifications read", async () => {
    await run("notifications.markAllRead");
    expect(state.notifications.map((n) => n.read_at !== null)).toEqual([
      true,
      true,
      false,
    ]);
  });

  it("names no person in any own-data input", () => {
    for (const id of OWN_DATA) {
      const schema = z.toJSONSchema(action(id).input as z.ZodType, {
        io: "input",
        unrepresentable: "any",
      }) as { properties?: Record<string, unknown> };
      expect(
        Object.keys(schema.properties ?? {}).filter((key) =>
          /user|person|owner/i.test(key)
        ),
        id
      ).toEqual([]);
    }
  });
});

describe("the person's own profile", () => {
  it("runs with no session: the scope's user id is all it uses", async () => {
    const result = await run("profile.setLocale", { locale: "id" });
    expect(result).toMatchObject({ status: "ok", output: { locale: "id" } });
    expect(requireSession).not.toHaveBeenCalled();
    expect(state.updates).toEqual([
      { table: "users", values: { locale: "id" } },
    ]);
    // An agent's change is on the activity feed with its channel.
    expect(state.activity).toEqual([
      expect.objectContaining({
        actorId: USER_ID,
        action: "profile.updated",
        data: expect.objectContaining({
          user: "Ada Acme",
          viaChannel: "mcp",
          viaClient: "ACME Agent",
        }),
      }),
    ]);
  });

  it("changes only the fields named and keeps the rest", async () => {
    const result = await run("profile.update", { title: "Lead engineer" });
    expect(result.status).toBe("ok");
    expect(state.updates[0]?.values).toMatchObject({
      name: "Ada Acme",
      title: "Lead engineer",
      bio: "Builds things",
      timezone: "Asia/Jakarta",
    });
  });

  it("clears an optional field with null and refuses an empty change", async () => {
    await run("profile.update", { bio: null });
    expect(state.updates[0]?.values).toMatchObject({ bio: null });
    expect(await run("profile.update", {})).toMatchObject({
      status: "refused",
      code: "invalidInput",
    });
  });

  it("refuses a taken name with the nameTaken code", async () => {
    state.uniqueViolation = true;
    expect(await run("profile.update", { name: "Grace Acme" })).toMatchObject({
      status: "refused",
      code: "nameTaken",
    });
    expect(state.activity).toEqual([]);
  });

  it("refuses a status that already expired", async () => {
    expect(
      await run("profile.setStatus", {
        emoji: "🚀",
        text: "Shipping",
        expiresAt: "2020-01-01T00:00:00Z",
      })
    ).toMatchObject({ status: "refused", code: "statusExpired" });
  });

  it("answers the account flags without any secret", async () => {
    state.accounts = [{ userId: USER_ID, providerId: "credential" }];
    const result = await run("profile.account");
    expect(result).toMatchObject({
      status: "ok",
      output: {
        hasMicrosoftAccount: false,
        hasPassword: true,
        profile: { name: "Ada Acme", locale: "en" },
      },
    });
  });

  it("waits for an approval before removing the avatar, then removes it", async () => {
    expect(await run("profile.removeAvatar")).toMatchObject({
      status: "approvalRequired",
    });
    expect(approvals.requestApproval).toHaveBeenCalledWith(
      expect.objectContaining({ reasons: ["irreversible"] })
    );
    expect(avatars.removeAvatar).not.toHaveBeenCalled();
    approved();
    expect(await run("profile.removeAvatar")).toMatchObject({ status: "ok" });
    expect(avatars.removeAvatar).toHaveBeenCalledWith(USER_ID);
    expect(state.activity[0]).toMatchObject({
      action: "profile.updated",
      data: expect.objectContaining({ viaChannel: "mcp" }),
    });
  });
});

describe("captured mail", () => {
  const message = (extra: Record<string, unknown> = {}) => ({
    ID: "abc123",
    MessageID: "<m1@acme.example>",
    From: { Name: "Acme", Address: "noreply@acme.example" },
    To: [{ Name: "", Address: "ada@acme.example" }],
    Cc: [],
    Bcc: [],
    ReplyTo: [],
    Subject: "Reset your password",
    Date: "2026-12-08T09:00:00Z",
    Text: "",
    HTML: `<style>p{color:red}</style><p>Hi Ada,</p><p><a href="${TOKEN_LINK}">Reset your password</a></p><img src="cid:logo"><p>See you &amp; thanks</p>`,
    Size: 2048,
    Inline: [
      {
        PartID: "3",
        FileName: "logo.png",
        ContentType: "image/png",
        ContentID: "logo",
        Size: 900,
      },
    ],
    Attachments: [
      {
        PartID: "2",
        FileName: "invoice.pdf",
        ContentType: "application/pdf",
        ContentID: "",
        Size: 1200,
      },
    ],
    ...extra,
  });

  beforeEach(() => {
    mailpit.getMailpitMessage.mockResolvedValue(message());
    mailpit.getMailpitHeaders.mockResolvedValue({
      Subject: ["Reset your password"],
      "X-Reset": ["token=abcdef0123456789abcdef0123"],
    });
  });

  it("reduces HTML to text, redacts the reset-link line and withholds images", async () => {
    const result = await run("mail.get", { ...where, messageId: "abc123" });
    expect(result.status).toBe("ok");
    const output = (
      result as {
        output: {
          text: string;
          headers: Record<string, string[]>;
          attachments: unknown[];
        };
      }
    ).output;
    expect(output.text).toContain("Hi Ada,");
    expect(output.text).toContain("See you & thanks");
    expect(output.text).toContain(REDACTED_LINE);
    expect(output.text).not.toContain("color:red");
    expect(output.attachments).toEqual([
      {
        fileName: "invoice.pdf",
        contentType: "application/pdf",
        size: 1200,
      },
    ]);
    expect(output.headers["X-Reset"]).toEqual([REDACTED_LINE]);
    const serialized = JSON.stringify(result);
    expect(serialized).not.toContain("abcdef0123456789abcdef0123");
    expect(serialized).not.toContain("data:image");
    expect(serialized).not.toContain("logo.png");
    // No inline part is fetched for an agent.
    expect(mailpit.getMailpitPart).not.toHaveBeenCalled();
  });

  it("prefers the plain-text part", async () => {
    mailpit.getMailpitMessage.mockResolvedValue(
      message({ Text: "Plain body", HTML: "<p>Other</p>" })
    );
    expect(
      await run("mail.get", { ...where, messageId: "abc123" })
    ).toMatchObject({ output: { text: "Plain body" } });
  });

  it("redacts a secret in the list's subject and snippet", async () => {
    mailpit.listMailpitMessages.mockResolvedValue({
      total: 1,
      unread: 1,
      messages_count: 1,
      start: 0,
      messages: [
        {
          ID: "abc123",
          Read: false,
          From: null,
          To: [],
          Subject: "Welcome",
          Created: "2026-12-08T09:00:00Z",
          Size: 10,
          Attachments: 0,
          Snippet: "password: hunter2hunter2",
        },
      ],
    });
    const result = await run("mail.list", { ...where, query: "is:unread" });
    expect(JSON.stringify(result)).not.toContain("hunter2");
    expect(mailpit.listMailpitMessages).toHaveBeenCalledWith(
      expect.anything(),
      { query: "is:unread", start: 0 }
    );
  });

  it("caps the source at 256 KiB and says so", async () => {
    mailpit.getMailpitRaw.mockResolvedValue(
      new Response("header: value\n".repeat(30_000))
    );
    const result = await run("mail.source", { ...where, messageId: "abc123" });
    const { source, truncated } = (
      result as { output: { source: string; truncated: boolean } }
    ).output;
    expect(truncated).toBe(true);
    expect(new TextEncoder().encode(source).byteLength).toBeLessThanOrEqual(
      256 * 1024
    );
  });

  it("refuses an unknown message with a code", async () => {
    const { MailpitError } = await import("@/lib/mailpit/client");
    mailpit.getMailpitMessage.mockRejectedValue(
      new MailpitError("Not found", 404)
    );
    expect(
      await run("mail.get", { ...where, messageId: "gone" })
    ).toMatchObject({ status: "refused", code: "mailMessageNotFound" });
  });

  it("refuses when no Mailpit is configured", async () => {
    mailpit.config.mockResolvedValue(null);
    expect(await run("mail.list", where)).toMatchObject({
      status: "refused",
      code: "mailNotConfigured",
    });
    expect(await run("mail.configured", where)).toMatchObject({
      output: { configured: false },
    });
  });

  it("needs mail:read in the project", async () => {
    const result = await run("mail.list", where, scopeOf(null));
    expect(result).toMatchObject({ status: "refused" });
    expect(mailpit.listMailpitMessages).not.toHaveBeenCalled();
  });

  it("waits for an approval before deleting, then deletes and records the via", async () => {
    const input = { ...where, target: { scope: "ids", ids: ["abc123"] } };
    expect(await run("mail.delete", input)).toMatchObject({
      status: "approvalRequired",
    });
    expect(mailpit.deleteMailpitMessages).not.toHaveBeenCalled();
    approved();
    expect(await run("mail.delete", input)).toMatchObject({ status: "ok" });
    expect(mailpit.deleteMailpitMessages).toHaveBeenCalledWith(
      expect.anything(),
      ["abc123"]
    );
    expect(state.activity).toEqual([
      expect.objectContaining({
        action: "mail.deleted",
        data: expect.objectContaining({
          count: 1,
          viaChannel: "mcp",
          approvalId: "approval-7",
        }),
      }),
    ]);
  });

  it("asks before deleting a whole inbox, never an empty id list", async () => {
    expect(
      await run("mail.delete", {
        ...where,
        target: { scope: "ids", ids: [] },
      })
    ).toMatchObject({ status: "refused", code: "invalidInput" });
    expect(mailpit.deleteMailpitMessages).not.toHaveBeenCalled();
  });
});

describe("the Mailpit settings", () => {
  it("never answers the stored password", async () => {
    const result = await run("mailpitSettings.get", where);
    expect(result).toEqual({
      status: "ok",
      output: {
        settings: {
          url: "https://mail.acme.example",
          username: "ada",
          hasPassword: true,
        },
      },
    });
    expect(JSON.stringify(result)).not.toContain("stored-mail-password-1");
  });

  it("answers null settings when none is saved", async () => {
    mailpit.config.mockResolvedValue(null);
    expect(await run("mailpitSettings.get", where)).toMatchObject({
      output: { settings: null },
    });
  });

  it("needs environment:update, which a viewer lacks", async () => {
    expect(
      await run("mailpitSettings.get", where, scopeOf("viewer"))
    ).toMatchObject({ status: "refused" });
    expect(
      await run(
        "mailpitSettings.save",
        { ...where, url: "https://m.acme.example" },
        scopeOf("viewer")
      )
    ).toMatchObject({ status: "refused" });
    expect(state.inserts).toEqual([]);
  });

  it("saves the password encrypted and keeps it out of the activity and the answer", async () => {
    const result = await run("mailpitSettings.save", {
      ...where,
      url: "https://mail.acme.example",
      username: "ada",
      password: "typed-mail-password-2",
    });
    expect(result).toEqual({
      status: "ok",
      output: { saved: true, connected: true },
    });
    const saved = state.inserts.find((i) => i.table === "environment_mailpit");
    expect(saved?.values).toMatchObject({
      environmentId: ENV_ID,
      url: "https://mail.acme.example",
      username: "ada",
    });
    const stored = saved?.values.password;
    expect(stored).not.toBe("typed-mail-password-2");
    expect(decryptSecret(String(stored))).toBe("typed-mail-password-2");
    expect(JSON.stringify(result)).not.toContain("typed-mail-password-2");
    expect(JSON.stringify(state.activity)).not.toContain(
      "typed-mail-password-2"
    );
    expect(state.activity[0]).toMatchObject({
      action: "mailpit.configured",
      data: expect.objectContaining({ viaChannel: "mcp" }),
    });
  });

  it("shows the approval of an empty URL as a disconnect, with no password", async () => {
    const input = { ...where, url: "", password: "typed-mail-password-2" };
    expect(await run("mailpitSettings.save", input)).toMatchObject({
      status: "approvalRequired",
    });
    const summary = action("mailpitSettings.save").summary(input);
    expect(summary.params).toMatchObject({
      url: SUMMARY_VALUE_REMOVED,
      password: SUMMARY_SECRET_CHANGED,
    });
    expect(JSON.stringify(summary)).not.toContain("typed-mail-password-2");
    expect(state.deletes).toEqual([]);
    approved();
    expect(await run("mailpitSettings.save", input)).toMatchObject({
      output: { saved: true, connected: false },
    });
    expect(state.deletes).toEqual(["environment_mailpit"]);
  });

  it("tests a connection and answers the version, or why it failed", async () => {
    mailpit.getMailpitInfo.mockResolvedValue({
      Version: "v1.21.0",
      Messages: 4,
      Unread: 1,
    });
    expect(
      await run("mailpitSettings.test", {
        ...where,
        url: "https://mail.acme.example",
        username: "ada",
      })
    ).toEqual({ status: "ok", output: { version: "v1.21.0", messages: 4 } });
    // A blank password reuses the stored one only for the stored URL.
    expect(mailpit.getMailpitInfo).toHaveBeenCalledWith(
      expect.objectContaining({ password: "stored-mail-password-1" })
    );
    mailpit.getMailpitInfo.mockClear();
    await run("mailpitSettings.test", {
      ...where,
      url: "https://attacker.example",
      username: "ada",
    });
    expect(mailpit.getMailpitInfo).toHaveBeenCalledWith(
      expect.objectContaining({ password: null })
    );
    const { MailpitError } = await import("@/lib/mailpit/client");
    mailpit.getMailpitInfo.mockRejectedValue(new MailpitError("Refused"));
    expect(
      await run("mailpitSettings.test", {
        ...where,
        url: "https://mail.acme.example",
      })
    ).toMatchObject({ status: "refused", code: "mailpitConnectionFailed" });
  });
});

describe("the DB client's saved queries and history", () => {
  const input = { environment: "ACME/qa" };

  it("lists history and saved queries on the resolved environment", async () => {
    expect(
      await run("dbClient.history", { ...input, database: "acme_app" })
    ).toMatchObject({ status: "ok" });
    expect(editor.listHistoryFor).toHaveBeenCalledWith(
      engineer,
      ENV_ID,
      "acme_app",
      undefined
    );
    expect(await run("dbClient.listSavedQueries", input)).toMatchObject({
      status: "ok",
      output: { queries: [] },
    });
    expect(editor.listSavedQueriesFor).toHaveBeenCalledWith(engineer, ENV_ID);
  });

  it("saves a query without an approval, on any environment kind", async () => {
    state.kind = "prod";
    const result = await run("dbClient.createSavedQuery", {
      ...input,
      name: "Open orders",
      text: "select * from orders where status = 'open'",
    });
    expect(result).toMatchObject({ status: "ok" });
    expect(editor.createSavedQueryFor).toHaveBeenCalledWith(
      engineer,
      {
        environmentId: ENV_ID,
        database: null,
        name: "Open orders",
        text: "select * from orders where status = 'open'",
        shared: false,
      },
      { channel: "mcp", client: "ACME Agent", clientId: "client-1" }
    );
    expect(approvals.requestApproval).not.toHaveBeenCalled();
  });

  it("changes a saved query by its id on its project's permission", async () => {
    expect(
      await run("dbClient.updateSavedQuery", { id: QUERY_ID, shared: true })
    ).toMatchObject({ status: "ok" });
    expect(editor.updateSavedQueryFor).toHaveBeenCalledWith(
      engineer,
      QUERY_ID,
      { shared: true },
      VIA
    );
    expect(
      await run("dbClient.updateSavedQuery", { id: QUERY_ID })
    ).toMatchObject({ status: "refused", code: "invalidInput" });
    // No such query, or one in a project the caller cannot see: not found.
    editor.savedQueryProjectIdOf.mockResolvedValueOnce(null);
    expect(
      await run("dbClient.updateSavedQuery", { id: QUERY_ID, shared: true })
    ).toMatchObject({ status: "refused", code: "notFound" });
  });

  it("needs database:query in the project", async () => {
    expect(
      await run(
        "dbClient.createSavedQuery",
        {
          ...input,
          name: "x",
          text: "select 1",
        },
        scopeOf("viewer")
      )
    ).toMatchObject({ status: "refused" });
    expect(editor.createSavedQueryFor).not.toHaveBeenCalled();
  });

  it("waits for an approval before deleting a saved query", async () => {
    expect(
      await run("dbClient.deleteSavedQuery", { id: QUERY_ID })
    ).toMatchObject({ status: "approvalRequired" });
    expect(editor.deleteSavedQueryFor).not.toHaveBeenCalled();
    approved();
    expect(
      await run("dbClient.deleteSavedQuery", { id: QUERY_ID })
    ).toMatchObject({ status: "ok", output: { id: QUERY_ID } });
    expect(editor.deleteSavedQueryFor).toHaveBeenCalledWith(
      engineer,
      QUERY_ID,
      expect.objectContaining({ ...VIA, approvalId: "approval-7" })
    );
  });

  it("filters secrets out of saved SQL text", async () => {
    editor.listSavedQueriesFor.mockResolvedValueOnce([
      {
        id: QUERY_ID,
        name: "Login",
        text: "-- password: hunter2hunter2\nselect 1",
      },
    ] as never);
    const result = await run("dbClient.listSavedQueries", input);
    expect(JSON.stringify(result)).not.toContain("hunter2");
    expect(JSON.stringify(result)).toContain("select 1");
  });
});

describe("the profile refusal codes", () => {
  it.each(["ar", "en", "es", "id", "zh"])(
    "words every code the profile actions can emit in %s",
    async (locale) => {
      const { REFUSALS } = await import("@/lib/actions/areas/profile");
      const messages = JSON.parse(
        readFileSync(`messages/${locale}.json`, "utf8")
      ) as { actionErrors?: Record<string, unknown> };
      for (const code of REFUSALS) {
        expect(messages.actionErrors?.[code], `${locale} ${code}`).toBeTypeOf(
          "string"
        );
      }
    }
  );
});

describe("the mail refusal codes", () => {
  it.each(["ar", "en", "es", "id", "zh"])(
    "words every code the mail actions can emit in %s",
    async (locale) => {
      const { REFUSALS } = await import("@/lib/actions/areas/mail");
      const messages = JSON.parse(
        readFileSync(`messages/${locale}.json`, "utf8")
      ) as { actionErrors?: Record<string, unknown> };
      for (const code of REFUSALS) {
        expect(messages.actionErrors?.[code], `${locale} ${code}`).toBeTypeOf(
          "string"
        );
      }
    }
  );
});

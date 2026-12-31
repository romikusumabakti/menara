// @vitest-environment happy-dom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { createTranslator, IntlProvider } from "use-intl";
import { describe, expect, it, vi } from "vitest";
import { applyBranding } from "@/i18n/branding";
import { locales } from "@/i18n/locales";
import enMessages from "../messages/en.json";
import idMessages from "../messages/id.json";

vi.mock("@/web/api/activity", async () => {
  const { infiniteQueryOptions } = await import("@tanstack/react-query");
  return {
    listActivityInfiniteQuery: () =>
      infiniteQueryOptions({
        queryKey: ["activity", "listActivityPage"],
        initialPageParam: undefined as string | undefined,
        queryFn: async () => ({ items: [], nextCursor: null }),
        getNextPageParam: () => undefined,
      }),
  };
});
vi.mock("@/web/api/users", async () => {
  const { queryOptions } = await import("@tanstack/react-query");
  return {
    listPeopleQuery: () =>
      queryOptions({
        queryKey: ["users", "listPeople"],
        queryFn: async () => [],
      }),
  };
});

import { ActivityFeed } from "../web/routes/$locale/_app/-components/admin/activity-feed";

const messages = applyBranding(enMessages, {
  appName: "Menara",
  companyName: null,
  allowedEmailDomain: "example.com",
});

const idBranded = applyBranding(idMessages, {
  appName: "Menara",
  companyName: null,
  allowedEmailDomain: "example.com",
});

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const row = (id: string, action: string, data: Record<string, unknown>) => ({
  id,
  action,
  data,
  actorId: null,
  actorName: "Rina",
  actorImage: null,
  createdAt: new Date().toISOString(),
});

async function renderEvents(
  events: ReturnType<typeof row>[],
  locale: "en" | "id" = "en"
) {
  const queryClient = new QueryClient();
  queryClient.setQueryData(["activity", "listActivityPage"], {
    pages: [{ items: events, nextCursor: null }],
    pageParams: [undefined],
  });
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  await act(async () => {
    root.render(
      <QueryClientProvider client={queryClient}>
        <IntlProvider
          locale={locale}
          messages={locale === "id" ? idBranded : messages}
        >
          <ActivityFeed filters={{}} onFiltersChange={() => {}} />
        </IntlProvider>
      </QueryClientProvider>
    );
  });
  const text = container.textContent ?? "";
  await act(async () => root.unmount());
  return text;
}

describe("activity page membership events", () => {
  // New member.added rows carry no role; rows written before the global-roles
  // release still do, and so do member.roleChanged rows.
  it("renders member.added with and without a role, and old role changes", async () => {
    const text = await renderEvents([
      row("1", "member.added", { user: "Annisa", project: "Kestrel" }),
      row("2", "member.added", {
        user: "Raka",
        project: "Kestrel",
        role: "engineer",
      }),
      row("3", "member.roleChanged", {
        user: "Raka",
        project: "Kestrel",
        from: "engineer",
        to: "qa",
      }),
    ]);
    expect(text).toContain("Rina added Annisa to Kestrel");
    expect(text).not.toContain("as undefined");
    expect(text).toContain("Rina added Raka to Kestrel as engineer");
    expect(text).toContain("Rina changed Raka in Kestrel from engineer to qa");
  });
});

describe("activity page chat events", () => {
  const events = [
    row("1", "chat.messageDeleted", {
      author: "Dana",
      project: "Kestrel",
      key: "ACME",
    }),
    row("2", "chat.messageDeleted", {}),
  ];

  it("names the author and the channel of a message an administrator deleted", async () => {
    const text = await renderEvents(events);
    expect(text).toContain(
      "Rina deleted a message by Dana in the chat of Kestrel (ACME)"
    );
    expect(text).toContain(
      "Rina deleted a message by a deleted user in the General chat"
    );
  });

  it.each(locales)("words it in %s", async (locale) => {
    const catalog = (await import(`../messages/${locale}.json`)).default;
    const t = createTranslator({
      locale,
      messages: catalog as typeof enMessages,
      namespace: "activity",
      onError: (error) => {
        throw error;
      },
    });
    const text = t("chatMessageDeleted", {
      actor: "Rina",
      hasAuthor: "true",
      author: "Dana",
      hasProject: "true",
      project: "Kestrel",
      key: "ACME",
    });
    for (const name of ["Rina", "Dana", "Kestrel", "ACME"]) {
      expect(text).toContain(name);
    }
    expect(text).not.toMatch(/[{}]/);
  });
});

describe("activity page file explorer events", () => {
  it("renders each file action as a sentence", async () => {
    const events = [
      row("1", "files.save", { target: "web-1", path: "etc/a.conf" }),
      row("2", "files.rename", { target: "web-1", path: "a", to: "b" }),
      row("3", "files.compress", {
        target: "web-1",
        path: "a",
        count: 3,
        archive: "x.zip",
      }),
      row("4", "files.download", { target: "bucket", path: "" }),
      row("5", "files.read", { target: "web-1", path: "app/.env" }),
    ];
    const queryClient = new QueryClient();
    queryClient.setQueryData(["activity", "listActivityPage"], {
      pages: [{ items: events, nextCursor: null }],
      pageParams: [undefined],
    });
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <IntlProvider locale="en" messages={messages}>
            <ActivityFeed filters={{}} onFiltersChange={() => {}} />
          </IntlProvider>
        </QueryClientProvider>
      );
    });
    const text = container.textContent ?? "";
    expect(text).toContain("Rina saved etc/a.conf on web-1");
    expect(text).toContain("Rina renamed a to b on web-1");
    expect(text).toContain(
      "Rina compressed a and 3 items in total into x.zip on web-1"
    );
    expect(text).toContain("Rina downloaded / from bucket");
    expect(text).toContain("Rina opened app/.env on web-1");
    expect(text).not.toContain("did something");
    await act(async () => root.unmount());
  });

  it("renders project source and default branch events", async () => {
    const events = [
      row("1", "project.sourceAdded", {
        project: "Kestrel Membership",
        app: "acme-membership",
      }),
      // Since Stage 8 the entry names the service.
      row("2", "project.sourceRemoved", {
        project: "Kestrel Membership",
        service: "acme-membership",
      }),
      row("3", "project.defaultBranchChanged", {
        project: "Kestrel Membership",
        component: "backend",
        from: "",
        to: "kestrel/development",
      }),
      row("4", "project.defaultBranchChanged", {
        project: "Kestrel Membership",
        component: "backend",
        from: "kestrel/demo",
        to: "kestrel/development",
      }),
    ];
    const queryClient = new QueryClient();
    queryClient.setQueryData(["activity", "listActivityPage"], {
      pages: [{ items: events, nextCursor: null }],
      pageParams: [undefined],
    });
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <IntlProvider locale="en" messages={messages}>
            <ActivityFeed filters={{}} onFiltersChange={() => {}} />
          </IntlProvider>
        </QueryClientProvider>
      );
    });
    const text = container.textContent ?? "";
    expect(text).toContain(
      "Rina added acme-membership to the sources of Kestrel Membership"
    );
    expect(text).toContain(
      "Rina removed acme-membership from the sources of Kestrel Membership"
    );
    expect(text).toContain(
      "Rina set the default branch of backend in Kestrel Membership to kestrel/development"
    );
    expect(text).toContain(
      "Rina changed the default branch of backend in Kestrel Membership from kestrel/demo to kestrel/development"
    );
    expect(text).not.toContain("did something");
    await act(async () => root.unmount());
  });
});

describe("activity page assistant events", () => {
  it("renders assistant.configured without the key", async () => {
    const text = await renderEvents([
      row("1", "assistant.configured", {
        enabled: "true",
        model: "acme-large",
        effort: "medium",
        dailyCapUsd: 1.5,
        keyChanged: "true",
        orgContextChanged: "true",
      }),
      row("4", "assistant.configured", {
        enabled: "true",
        model: "gpt-6-luna",
        effort: "low",
        dailyCapUsd: 1,
        providerChanged: "true",
        keyChanged: "true",
        modelChanged: "true",
        pricesChanged: "true",
        orgContextChanged: "false",
      }),
      row("2", "assistant.configured", {
        enabled: "false",
        model: "acme-max",
        effort: "high",
        dailyCapUsd: 3,
        keyChanged: "false",
      }),
      // Recorded before orgContextChanged existed.
      row("3", "assistant.configured", {
        enabled: "false",
        model: "acme-max",
        effort: "low",
        dailyCapUsd: 2,
        keyChanged: "false",
      }),
    ]);
    expect(text).toContain(
      "updated the assistant settings: enabled, acme-large, effort medium, limit 1.5 USD per user per day, API key changed, organization context changed"
    );
    expect(text).toContain(
      "disabled, acme-max, effort low, limit 2 USD per user per day"
    );
    expect(text.match(/organization context changed/g)).toHaveLength(1);
    expect(text).toContain(
      "enabled, gpt-6-luna, effort low, limit 1 USD per user per day, API key changed, provider changed, prices changed"
    );
    expect(text.match(/provider changed/g)).toHaveLength(1);
    expect(text).toContain(
      "disabled, acme-max, effort high, limit 3 USD per user per day"
    );
  });
});

describe("activity page variable import events", () => {
  it("renders variables.imported from text and from server, names only", async () => {
    const text = await renderEvents([
      row("1", "variables.imported", {
        environment: "Kestrel Dev",
        source: "text",
        names: "APP_NAME, DB_PASSWORD",
        overwritten: "APP_NAME",
      }),
      row("2", "variables.imported", {
        environment: "Kestrel Dev",
        source: "server",
        names: "LOG_LEVEL",
        overwritten: "",
        dirs: "kestrel-app:/srv/kestrel",
      }),
    ]);
    expect(text).toContain(
      "Rina imported variables into Kestrel Dev from pasted or uploaded text (APP_NAME, DB_PASSWORD; replaced: APP_NAME)"
    );
    expect(text).toContain(
      "Rina imported variables into Kestrel Dev from the server .env in kestrel-app:/srv/kestrel (LOG_LEVEL)"
    );
  });
});

describe("activity page managed .env events", () => {
  it("renders envFileManagedOn with the confirmed preview changes, old rows as before", async () => {
    const text = await renderEvents([
      row("1", "variables.envFileManagedOn", {
        environment: "Kestrel Dev",
        acknowledgedChanges: 3,
      }),
      row("2", "variables.envFileManagedOn", {
        environment: "Kestrel QA",
        acknowledgedChanges: 0,
      }),
      row("3", "variables.envFileManagedOn", { environment: "Kestrel UAT" }),
    ]);
    expect(text).toContain(
      "Rina let Menara write the .env of Kestrel Dev after confirming 3 previewed changes"
    );
    expect(text).toContain(
      "Rina let Menara write the .env of Kestrel QA with no previewed changes"
    );
    expect(text).toContain("Rina let Menara write the .env of Kestrel UAT");
    expect(text).not.toContain("Kestrel UAT after");
    expect(text).not.toContain("Kestrel UAT with");
  });
});

describe("activity page project group events", () => {
  it("renders each group action as a sentence", async () => {
    const text = await renderEvents([
      row("1", "projectGroup.created", { group: "Acme" }),
      row("2", "projectGroup.renamed", { from: "Acme", to: "Acme Works" }),
      row("3", "projectGroup.merged", {
        from: "Beta",
        into: "Acme Works",
        count: 2,
      }),
      row("4", "projectGroup.deleted", { group: "Gamma", count: 1 }),
      row("5", "projectGroup.reordered", { group: "Acme Works" }),
      row("6", "project.groupChanged", {
        project: "Kestrel",
        group: "Acme Works",
      }),
      row("7", "project.groupChanged", { project: "Osprey", group: "" }),
    ]);
    expect(text).toContain("Rina created the project group Acme");
    expect(text).toContain("Rina renamed the project group Acme to Acme Works");
    expect(text).toContain(
      "Rina merged the project group Beta into Acme Works (2 projects moved)"
    );
    expect(text).toContain(
      "Rina deleted the project group Gamma (1 project ungrouped)"
    );
    expect(text).toContain("Rina moved the project group Acme Works");
    expect(text).toContain("Rina moved Kestrel to the group Acme Works");
    expect(text).toContain("Rina removed Osprey from its group");
    expect(text).not.toContain("did something");
  });
});

describe("activity page storage events", () => {
  it("renders each environment storage action as a sentence", async () => {
    const text = await renderEvents([
      row("1", "storage.created", {
        name: "Uploads",
        environment: "Kestrel QA",
      }),
      row("2", "storage.updated", {
        name: "Uploads",
        environment: "Kestrel QA",
      }),
      row("3", "storage.deleted", {
        name: "Uploads",
        environment: "Kestrel QA",
      }),
      row("4", "storage.deleted", { name: "Old bucket", environment: "" }),
      row("5", "storage.assigned", {
        name: "Old bucket",
        environment: "Heron QA",
      }),
      row("6", "storage.configured", {
        environment: "Kestrel · QA",
        fields: "bucket, secretKey",
      }),
      row("7", "storage.removed", { environment: "Kestrel · QA" }),
    ]);
    expect(text).toContain("Rina added the storage Uploads to Kestrel QA");
    expect(text).toContain("Rina updated the storage Uploads of Kestrel QA");
    expect(text).toContain("Rina removed the storage Uploads from Kestrel QA");
    expect(text).toContain("Rina deleted the unassigned storage Old bucket");
    expect(text).toContain("Rina assigned the storage Old bucket to Heron QA");
    expect(text).toContain("Rina configured the storage of Kestrel · QA");
    expect(text).toContain("Rina removed the storage of Kestrel · QA");
    expect(text).not.toContain("storage.");
  });
});

describe("activity page backup destination events", () => {
  it("renders the backup destination set and removed", async () => {
    const text = await renderEvents([
      row("1", "instance.backupDestinationChanged", {
        state: "set",
        endpoint: "https://objects.example.test",
        bucket: "fictional-menara-backups",
      }),
      row("2", "instance.backupDestinationChanged", {
        state: "cleared",
        endpoint: "",
        bucket: "",
      }),
      row("3", "instance.backupDestinationTested", {
        endpoint: "https://objects.example.test",
        bucket: "fictional-menara-backups",
        ok: "false",
      }),
    ]);
    expect(text).toContain(
      "Rina set the backup destination to fictional-menara-backups at https://objects.example.test"
    );
    expect(text).toContain(
      "Rina removed the backup destination; backups stay on this server"
    );
    expect(text).toContain(
      "Rina tested the backup destination fictional-menara-backups at https://objects.example.test: it failed"
    );
    expect(text).not.toContain("instance.");
  });

  it("renders variable template events of new and legacy rows", async () => {
    const events = [
      row("1", "variableTemplate.saved", { service: "acme-api", name: "MODE" }),
      row("2", "variableTemplate.deleted", {
        service: "acme-api",
        name: "MODE",
      }),
      row("3", "variableTemplate.saved", { app: "acme-legacy", name: "KEY" }),
      row("4", "variableTemplate.deleted", { app: "acme-legacy", name: "KEY" }),
    ];
    const queryClient = new QueryClient();
    queryClient.setQueryData(["activity", "listActivityPage"], {
      pages: [{ items: events, nextCursor: null }],
      pageParams: [undefined],
    });
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <IntlProvider locale="en" messages={messages}>
            <ActivityFeed filters={{}} onFiltersChange={() => {}} />
          </IntlProvider>
        </QueryClientProvider>
      );
    });
    const text = container.textContent ?? "";
    expect(text).toContain("Rina saved variable template MODE of acme-api");
    expect(text).toContain("Rina deleted variable template MODE of acme-api");
    expect(text).toContain("Rina saved variable template KEY of acme-legacy");
    expect(text).toContain("Rina deleted variable template KEY of acme-legacy");
    expect(text).not.toContain("undefined");
    await act(async () => root.unmount());
  });
});

describe("activity page instance events", () => {
  const flags = (changed: string[]) =>
    Object.fromEntries(
      ["name", "company", "accent", "logo", "logoDark"].map((field) => [
        `${field}Changed`,
        String(changed.includes(field)),
      ])
    );

  it("renders instance.brandingChanged as a list of the fields that changed", async () => {
    const text = await renderEvents([
      row("1", "instance.brandingChanged", flags(["company"])),
      row(
        "2",
        "instance.brandingChanged",
        flags(["name", "accent", "logoDark"])
      ),
      row("3", "instance.brandingChanged", flags(["logo"])),
      row("4", "instance.brandingChanged", flags([])),
    ]);
    expect(text).toContain("Rina updated the instance branding: company");
    expect(text).toContain(
      "Rina updated the instance branding: name, accent, and dark logo"
    );
    expect(text).toContain("Rina updated the instance branding: logo");
    expect(text).not.toMatch(/branding, /);
    expect(text).toMatch(/updated the instance branding(?!:)/);
  });

  it("renders the MCP grant and instance switch events", async () => {
    const text = await renderEvents([
      row("1", "mcp.grantApproved", { client: "Acme Agent" }),
      row("2", "mcp.grantRevoked", {
        client: "Acme Agent",
        userName: "Annisa",
      }),
      row("3", "instance.mcpToggled", { enabled: "true" }),
      row("4", "instance.mcpToggled", { enabled: "false" }),
    ]);
    expect(text).toContain(
      "Rina allowed Acme Agent to use their account over MCP"
    );
    expect(text).toContain("Rina revoked the access of Acme Agent for Annisa");
    expect(text).toContain("Rina allowed MCP clients on this instance");
    expect(text).toContain("Rina turned off MCP clients on this instance");
  });
});

describe("activity page issue label events", () => {
  it("renders issue.labelsChanged, with the client an agent used", async () => {
    const text = await renderEvents([
      row("1", "issue.labelsChanged", { key: "ACME-7" }),
      row("2", "issue.labelsChanged", {
        key: "ACME-8",
        viaClient: "Acme Agent",
        viaClientId: "https://example.com/client",
      }),
    ]);
    expect(text).toContain("Rina changed the labels of ACME-7");
    expect(text).toContain("Rina changed the labels of ACME-8 via Acme Agent");
  });
});

describe("activity page instance backup and update events", () => {
  it("renders each instance backup, restore and update action as a sentence", async () => {
    const text = await renderEvents([
      row("1", "instance.backupSettingsSaved", {
        changed: "time,keepWeekly",
        timeFrom: "02:30",
        timeTo: "04:00",
        keepWeeklyFrom: "8",
        keepWeeklyTo: "12",
      }),
      row("2", "instance.backupRequested", { trigger: "manual" }),
      row("3", "instance.backupAcknowledged", {
        backupDate: "2026-11-09T19:30:00.000Z",
        errorCode: "uploadFailed",
      }),
      row("4", "instance.restoreRequested", {
        backupDate: "2026-11-09T19:30:00.000Z",
        location: "s3",
        version: "1.1.0",
      }),
      row("5", "instance.safetyRestoreRequested", {
        safetyBackup: "x",
        location: "local",
        version: "1.1.0",
      }),
      row("6", "instance.updateSettingsSaved", {
        changed: "channel",
        channelFrom: "stable",
        channelTo: "beta",
      }),
      row("7", "instance.updateApplied", { from: "1.1.0", to: "1.2.0" }),
    ]);
    expect(text).toContain(
      "Rina changed the backup settings: backup time: 02:30 → 04:00, weekly backups kept: 8 → 12"
    );
    expect(text).toContain("Rina started a manual instance backup");
    expect(text).toContain("Rina dismissed the failed backup of");
    expect(text).toContain("requested a restore of the backup of");
    expect(text).toContain("(version 1.1.0)");
    expect(text).toContain("restore of the safety backup (version 1.1.0)");
    expect(text).toContain(
      "Rina changed the update settings: update channel: Stable → Beta"
    );
    expect(text).toContain("Rina requested an update from 1.1.0 to 1.2.0");
    expect(text).not.toContain("unknown");
  });
});

describe("activity page sign-out, password, session and onboarding events", () => {
  it("renders each auth and onboarding action as a sentence", async () => {
    const text = await renderEvents([
      row("1", "auth.signedOut", { sessionId: "s1", ip: "", userAgent: "" }),
      row("2", "auth.passwordChanged", { revokeOtherSessions: "true" }),
      row("3", "auth.passwordChanged", { revokeOtherSessions: "false" }),
      row("4", "auth.passwordResetRequested", {
        user: "Dana",
        ip: "",
        userAgent: "",
      }),
      row("5", "auth.passwordReset", { ip: "", userAgent: "" }),
      row("6", "auth.sessionRevoked", { scope: "one", sessionId: "s2" }),
      row("7", "auth.sessionRevoked", { scope: "others" }),
      row("8", "auth.sessionRevoked", { scope: "all" }),
      row("9", "auth.userBanned", { user: "Dana", userId: "u2" }),
      row("10", "auth.userUnbanned", { user: "Dana", userId: "u2" }),
      row("11", "auth.impersonated", { user: "Dana", userId: "u2" }),
      row("12", "auth.passwordSetByAdmin", { user: "", userId: "u2" }),
      row("13", "auth.userSessionsRevoked", { user: "Dana", userId: "u2" }),
      row("14", "user.initialAdminCreated", {
        user: "Rina",
        email: "rina@example.com",
        role: "admin",
      }),
      row("15", "user.invitationAccepted", {
        user: "Rina",
        email: "rina@example.com",
        role: "qa",
        invitationId: "inv1",
        inviter: "Ana",
      }),
      row("17", "auth.signedOut", {
        sessionId: "s3",
        userId: "u2",
        user: "Dana",
        impersonatedById: "a1",
        impersonatedBy: "Ana",
      }),
      row("18", "auth.impersonationStopped", { user: "Dana", userId: "u2" }),
      row("19", "auth.userSessionRevoked", { user: "Dana", userId: "u2" }),
      row("16", "user.invitationAccepted", {
        user: "Rina",
        email: "rina@example.com",
        role: "qa",
        invitationId: "inv1",
        inviter: "",
      }),
    ]);
    expect(text).toContain("Rina signed out");
    expect(text).toContain(
      "Rina changed their password and signed out their other sessions"
    );
    expect(text).toContain("Rina changed their password");
    expect(text).toContain("A password reset link was requested for Dana");
    expect(text).toContain("Rina reset their password with a reset link");
    expect(text).toContain("Rina signed out one of their sessions");
    expect(text).toContain("Rina signed out all their other sessions");
    expect(text).toContain("Rina signed out all their sessions");
    expect(text).toContain("Rina banned Dana");
    expect(text).toContain("Rina lifted the ban on Dana");
    expect(text).toContain("Rina started impersonating Dana");
    expect(text).toContain("Rina set a new password for u2");
    expect(text).toContain("Rina signed Dana out of all their sessions");
    expect(text).toContain("Rina set up the first admin account");
    expect(text).toContain(
      "Rina accepted the invitation from Ana and joined as qa"
    );
    expect(text).toContain("Rina accepted an invitation and joined as qa");
    expect(text).toContain("Rina ended an impersonation session of Dana");
    expect(text).toContain("Rina stopped impersonating Dana");
    expect(text).toContain("Rina signed Dana out of one session");
    expect(text).not.toContain("unknown");
  });
});

describe("activity page issue events", () => {
  it("renders edits, bulk actions, deletes and attachments as sentences", async () => {
    const text = await renderEvents([
      row("1", "issue.updated", {
        key: "ACME-7",
        changed: "title,description,assignee",
        titleFrom: "Old",
        titleTo: "New",
        descriptionChanged: "true",
        assigneeFrom: "",
        assigneeTo: "Raka",
      }),
      row("2", "issue.bulkStatusChanged", {
        keys: "ACME-1, ACME-2",
        count: 2,
        status: "closed",
      }),
      row("3", "issue.bulkAssigned", {
        keys: "ACME-1",
        count: 1,
        assignee: "Raka",
      }),
      row("4", "issue.bulkAssigned", {
        keys: "ACME-1",
        count: 1,
        assignee: "",
      }),
      row("4b", "issue.bulkAssigned", {
        keys: "ACME-8",
        count: 1,
        assignee: "",
        assigneeId: "u9",
      }),
      row("5", "issue.deleted", {
        key: "ACME-9",
        title: "Doomed",
        project: "ACME Shop",
      }),
      row("6", "issue.bulkDeleted", { keys: "ACME-3, ACME-4", count: 2 }),
      row("7", "issue.attachmentUploaded", {
        key: "ACME-7",
        filename: "trace.log",
        mime: "text/plain",
        sizeBytes: 12,
        attachmentId: "a1",
      }),
      row("8", "issue.attachmentDeleted", {
        key: "ACME-7",
        filename: "shot.png",
        attachmentId: "a2",
      }),
    ]);
    expect(text).toContain(
      "Rina changed ACME-7 (title: Old → New, description, assignee: — → Raka)"
    );
    expect(text).toContain("Rina moved 2 issues to Closed: ACME-1, ACME-2");
    expect(text).toContain("Rina assigned 1 issue to Raka: ACME-1");
    expect(text).toContain("Rina unassigned 1 issue: ACME-1");
    // An assignee id with no readable name is still an assignment.
    expect(text).toContain("Rina assigned 1 issue to Someone: ACME-8");
    expect(text).toContain("Rina deleted ACME-9 (Doomed) from ACME Shop");
    expect(text).toContain("Rina deleted 2 issues: ACME-3, ACME-4");
    expect(text).toContain("Rina attached trace.log to ACME-7");
    expect(text).toContain("Rina removed the attachment shot.png from ACME-7");
    expect(text).not.toContain("did something");
  });
});

describe("activity page knowledge events", () => {
  it("renders open and restricted knowledge changes as sentences", async () => {
    const text = await renderEvents([
      row("1", "knowledge.collectionCreated", { collection: "Guides" }),
      row("2", "knowledge.collectionUpdated", {
        collection: "Handbooks",
        changed: "name,visibleToRoles",
        nameFrom: "Guides",
        nameTo: "Handbooks",
        visibleToRolesFrom: "",
        visibleToRolesTo: "infra",
      }),
      row("3", "knowledge.collectionUpdated", {
        restricted: "true",
        visibilityChanged: "true",
      }),
      row("4", "knowledge.collectionDeleted", {
        collection: "Guides",
        documentCount: 2,
      }),
      row("5", "knowledge.collectionDeleted", {
        restricted: "true",
        documentCount: 0,
      }),
      row("6", "knowledge.collectionMoved", { collection: "Guides" }),
      row("7", "knowledge.documentCreated", {
        title: "Deploy Guide",
        slug: "deploy-guide",
        collection: "Guides",
      }),
      row("8", "knowledge.documentUpdated", {
        title: "Deploy Handbook",
        collection: "Guides",
        version: 2,
        changed: "title,content",
        titleFrom: "Deploy Guide",
        titleTo: "Deploy Handbook",
        contentChanged: "true",
      }),
      row("9", "knowledge.documentMoved", {
        title: "Deploy Handbook",
        from: "Guides",
        to: "Archive",
        collectionChanged: "true",
      }),
      row("10", "knowledge.documentMoved", {
        title: "Deploy Handbook",
        from: "Guides",
        to: "Guides",
      }),
      row("11", "knowledge.documentDeleted", {
        title: "Deploy Handbook",
        collection: "Archive",
      }),
      row("12", "knowledge.revisionRestored", {
        title: "Deploy Guide",
        version: 4,
      }),
      row("13", "knowledge.documentUpdated", {
        restricted: "true",
        version: 3,
      }),
      row("14", "knowledge.documentCreated", { restricted: "true" }),
      row("15", "knowledge.documentDeleted", { restricted: "true" }),
      row("16", "knowledge.documentMoved", { restricted: "true" }),
      row("17", "knowledge.revisionRestored", { restricted: "true" }),
      row("18", "knowledge.collectionCreated", { restricted: "true" }),
      row("19", "knowledge.collectionMoved", { restricted: "true" }),
    ]);
    expect(text).toContain("Rina created the knowledge collection Guides");
    expect(text).toContain(
      "Rina changed the knowledge collection Handbooks (name: Guides → Handbooks, visible to: — → infra)"
    );
    expect(text).toContain(
      "Rina changed a restricted knowledge collection (visibility)"
    );
    expect(text).toContain(
      "Rina deleted the knowledge collection Guides and its 2 documents"
    );
    expect(text).toContain("Rina deleted a restricted knowledge collection");
    expect(text).toContain("Rina reordered the knowledge collection Guides");
    expect(text).toContain("Rina created the document Deploy Guide in Guides");
    expect(text).toContain(
      "Rina edited the document Deploy Handbook (title: Deploy Guide → Deploy Handbook, content)"
    );
    expect(text).toContain(
      "Rina moved the document Deploy Handbook from Guides to Archive"
    );
    expect(text).toContain("Rina moved the document Deploy Handbook");
    expect(text).toContain(
      "Rina deleted the document Deploy Handbook from Archive"
    );
    expect(text).toContain(
      "Rina restored the document Deploy Guide to an earlier version"
    );
    for (const action of [
      "edited",
      "created",
      "deleted",
      "moved",
      "restored",
    ]) {
      expect(text).toContain(`Rina ${action} a restricted document`);
    }
    expect(text).toContain("Rina created a restricted knowledge collection");
    expect(text).toContain("Rina reordered a restricted knowledge collection");
    expect(text).not.toContain("did something");
  });
});

describe("activity page project lifecycle events", () => {
  it("renders project create, edit and delete as sentences", async () => {
    const text = await renderEvents([
      row("1", "project.created", {
        project: "ACME Shop",
        key: "ACME",
        group: "Retail",
      }),
      row("2", "project.created", { project: "Solo", key: "SOLO", group: "" }),
      row("3", "project.edited", {
        project: "ACME Store",
        changed: "name,key,description",
        nameFrom: "ACME Shop",
        nameTo: "ACME Store",
        keyFrom: "ACME",
        keyTo: "STORE",
        descriptionChanged: "true",
      }),
      row("4", "project.deleted", {
        project: "ACME Store",
        key: "STORE",
        environmentCount: 2,
        environments: "dev, prod",
        issueCount: 5,
      }),
      row("5", "project.deleted", {
        project: "Empty",
        key: "EMPTY",
        environmentCount: 0,
        environments: "",
        issueCount: 0,
        confirmEscrowedDeletion: "true",
      }),
    ]);
    expect(text).toContain(
      "Rina created the project ACME Shop (ACME) in the group Retail"
    );
    expect(text).toContain("Rina created the project Solo (SOLO)");
    expect(text).toContain(
      "Rina edited the project ACME Store (name: ACME Shop → ACME Store, key: ACME → STORE, description)"
    );
    expect(text).toContain(
      "Rina deleted the project ACME Store (STORE) with 2 environments (dev, prod) and 5 issues"
    );
    expect(text).toContain(
      "Rina deleted the project Empty (EMPTY) with 0 environments and 0 issues, confirming the loss of escrowed variables"
    );
    expect(text).not.toContain("did something");
  });
});

describe("activity page project delete without counts", () => {
  it("renders a deleted project without counts when they are unknown", async () => {
    const text = await renderEvents([
      row("1", "project.deleted", {
        projectId: "p1",
        project: "Lost Counts",
        key: "LOST",
      }),
    ]);
    expect(text).toContain("Rina deleted the project Lost Counts (LOST)");
    expect(text).not.toContain("0 environments");
    expect(text).not.toContain("0 issues");
  });
});

describe("activity change summaries show values, not raw enums", () => {
  const events = [
    row("1", "issue.updated", {
      key: "ACME-1",
      changed: "priority",
      priorityFrom: "low",
      priorityTo: "urgent",
    }),
    row("2", "server.updated", {
      server: "ACME Host",
      changed: "infraOnly,placement",
      infraOnlyFrom: "false",
      infraOnlyTo: "true",
      placementFrom: "restricted",
      placementTo: "open",
    }),
    row("3", "environment.updated", {
      environment: "ACME Staging",
      changed: "kind",
      kindFrom: "dev",
      kindTo: "prod",
      servicesAdded: "db,backend",
    }),
    row("4", "issue.updated", {
      key: "ACME-2",
      changed: "somethingNew",
      somethingNewFrom: "raw-a",
      somethingNewTo: "raw-b",
    }),
  ];

  it("translates priority, booleans, placement, kind and roles (id)", async () => {
    const text = await renderEvents(events, "id");
    expect(text).toContain("prioritas: Rendah → Mendesak");
    expect(text).toContain("Ya");
    expect(text).toContain("Terbuka");
    expect(text).toContain("Produksi");
    expect(text).toContain("+ Basis data, Backend");
    expect(text).not.toContain("urgent");
    expect(text).not.toContain("restricted");
  });

  it("falls back to the raw value for an unknown one (en)", async () => {
    const text = await renderEvents(events);
    expect(text).toContain("priority: Low → Urgent");
    expect(text).toContain("infra only: No → Yes");
    expect(text).toContain("somethingNew: raw-a → raw-b");
  });
});

describe("activity page shared Assistant chats", () => {
  it("says who shared, updated and stopped sharing a chat", async () => {
    const text = await renderEvents([
      row("1", "assistant.chat_shared", { users: "Dana, Eko" }),
      row("2", "assistant.share_updated", {}),
      row("3", "assistant.share_stopped", { users: "Dana, Eko" }),
    ]);
    expect(text).toContain("Rina shared an Assistant chat with Dana, Eko");
    expect(text).toContain("Rina updated a shared Assistant chat");
    expect(text).toContain("Rina stopped sharing an Assistant chat");
    expect(text).not.toContain("did something");
  });
});

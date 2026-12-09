// @vitest-environment happy-dom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { IntlProvider } from "use-intl";
import { describe, expect, it, vi } from "vitest";
import { applyBranding } from "@/i18n/branding";
import enMessages from "../messages/en.json";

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

async function renderEvents(events: ReturnType<typeof row>[]) {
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
  await act(async () => root.unmount());
  return text;
}

describe("activity page database, service and mock-time events", () => {
  it("renders a sentence for every action, none unknown", async () => {
    const text = await renderEvents([
      row("1", "database.backupRequested", {
        environment: "ACME Staging",
        database: "acme",
      }),
      row("2", "database.restoreRequested", {
        environment: "ACME Staging",
        database: "acme",
        filename: "acme.sql.gz",
        sourceEnvironment: "ACME Source",
      }),
      row("3", "database.restoreRequested", {
        environment: "ACME Staging",
        database: "acme2",
        filename: "b.sql.gz",
      }),
      row("4", "database.created", {
        environment: "ACME Staging",
        database: "acme_copy",
      }),
      row("5", "database.dropped", {
        environment: "ACME Staging",
        database: "acme_copy",
      }),
      row("6", "database.renamed", {
        environment: "ACME Staging",
        from: "acme_a",
        to: "acme_b",
      }),
      row("6a", "database.restoreUndone", {
        environment: "ACME Staging",
        database: "acme",
        mechanism: "swap",
        copy: "acme__previous",
      }),
      row("6b", "database.previousCopyDeleted", {
        environment: "ACME Staging",
        database: "acme",
        mechanism: "dump",
        copy: "acme_previous_20261204100000.sql.gz",
        forgotten: "true",
      }),
      row("7", "service.started", {
        environment: "ACME Staging",
        serviceName: "acme-api",
      }),
      row("8", "service.stopped", {
        environment: "ACME Staging",
        serviceName: "acme-api",
      }),
      row("9", "service.restarted", {
        environment: "ACME Staging",
        serviceName: "acme-api",
      }),
      row("10", "mockTime.traveled", {
        environment: "ACME Staging",
        target: "2026-03-01T00:00:00Z",
      }),
      row("11", "mockTime.frozen", { environment: "ACME Staging", at: "now" }),
      row("12", "mockTime.advanced", {
        environment: "ACME Staging",
        duration: "P1D",
      }),
      row("13", "mockTime.reset", { environment: "ACME Staging" }),
      // Written by earlier releases.
      row("14", "mockTime.travelled", {
        environment: "ACME Legacy",
        target: "2026-03-01T00:00:00Z",
      }),
    ]);
    expect(text).toContain("requested a backup of acme on ACME Staging");
    expect(text).toContain("from acme.sql.gz (taken on ACME Source)");
    expect(text).toContain("from b.sql.gz");
    expect(text).not.toContain("b.sql.gz (");
    expect(text).toContain("requested creating database acme_copy");
    expect(text).toContain("requested dropping database acme_copy");
    expect(text).toContain("renaming database acme_a to acme_b");
    expect(text).toContain(
      "requested undoing the restore of acme on ACME Staging"
    );
    expect(text).toContain(
      "deleted the previous version of acme on ACME Staging (only its record"
    );
    expect(text).toContain("started acme-api on ACME Staging");
    expect(text).toContain("stopped acme-api on ACME Staging");
    expect(text).toContain("restarted acme-api on ACME Staging");
    expect(text).toContain("set the mock time of ACME Staging to");
    expect(text).toContain("set the mock time of ACME Legacy to");
    expect(text).toContain("froze the mock time of ACME Staging at now");
    expect(text).toContain("advanced the mock time of ACME Staging by P1D");
    expect(text).toContain("reset the mock time of ACME Staging to real time");
    expect(text).not.toMatch(/unknown/i);
  });
  it("renders the DB client's runs and transactions", async () => {
    const long = `select ${"a, ".repeat(200)}b from t`;
    const text = await renderEvents([
      row("1", "database.queryRun", {
        environment: "ACME / QA",
        database: "acme_qa",
        access: "full",
        source: "sql",
        count: 2,
        kinds: "write,read",
        statements: "update t set a = ? where id = ?;\nselect 1",
        durationMs: 12,
        rowsAffected: 1,
        outcome: "ok",
      }),
      row("2", "database.queryRun", {
        environment: "ACME / QA",
        database: "acme_qa",
        source: "grid",
        count: 1,
        statements: 'DELETE FROM "app"."items" WHERE "id" = $1',
        outcome: "error",
      }),
      row("3", "database.queryRun", {
        environment: "ACME / QA",
        database: "acme_qa",
        source: "sql",
        count: 1,
        statements: long,
        outcome: "canceled",
      }),
      row("7", "database.queryRun", {
        environment: "ACME / QA",
        database: "acme_old",
        source: "sql",
        count: 1,
        statements: "select 2",
        // Written by earlier releases.
        outcome: "cancelled",
      }),
      row("4", "database.transactionCommitted", {
        environment: "ACME / QA",
        database: "acme_qa",
      }),
      row("5", "database.transactionRolledBack", {
        environment: "ACME / QA",
        database: "acme_qa",
        reason: "idle",
      }),
      row("6", "database.transactionRolledBack", {
        environment: "ACME / QA",
        database: "acme_qa",
        reason: "user",
      }),
    ]);
    expect(text).toContain(
      "Rina ran 2 statements on database acme_qa of ACME / QA: update t set a = ? where id = ?; select 1"
    );
    expect(text).toContain(
      "Rina applied 1 row change on database acme_qa of ACME / QA (failed)"
    );
    expect(text).toContain(
      "ran 1 statement on database acme_qa of ACME / QA (canceled)"
    );
    expect(text).toContain(
      "ran 1 statement on database acme_old of ACME / QA (canceled)"
    );
    // A long run shows its start only.
    expect(text).not.toContain(long);
    expect(text).toContain(
      "Rina committed a transaction on database acme_qa of ACME / QA"
    );
    expect(text).toContain(
      "A transaction of Rina on database acme_qa of ACME / QA was rolled back after 5 minutes without activity"
    );
    expect(text).toContain(
      "Rina rolled back a transaction on database acme_qa of ACME / QA"
    );
    expect(text).not.toMatch(/unknown/i);
  });

  it("names the deleted backups, with the rest as a count", async () => {
    const names = Array.from({ length: 20 }, (_, i) => `acme_${i}.sql.gz`);
    const text = await renderEvents([
      row("1", "database.backupDeleted", {
        environment: "ACME Staging",
        database: "acme",
        files: "acme_a.sql.gz",
        count: 1,
      }),
      row("2", "database.backupDeleted", {
        environment: "ACME Staging",
        files: names.join(", "),
        count: 23,
      }),
    ]);
    expect(text).toContain(
      "deleted backup acme_a.sql.gz (acme on ACME Staging)"
    );
    expect(text).toContain(
      "deleted 23 backups on ACME Staging: acme_0.sql.gz, "
    );
    expect(text).toContain("acme_19.sql.gz and 3 more");
    expect(text).not.toMatch(/unknown/i);
  });

  it("renders deploy lock sentences with and without a reason", async () => {
    const text = await renderEvents([
      row("1", "deployLock.locked", {
        environment: "ACME Staging",
        reason: "Release freeze",
      }),
      row("2", "deployLock.locked", { environment: "ACME Staging" }),
      row("3", "deployLock.updated", { environment: "ACME Staging" }),
    ]);
    expect(text).toContain("locked deploys to ACME Staging (Release freeze)");
    expect(text).toContain("locked deploys to ACME Staging");
    expect(text).toContain("changed the deploy lock on ACME Staging");
    expect(text).not.toMatch(/undefined|unknown/i);
  });
});

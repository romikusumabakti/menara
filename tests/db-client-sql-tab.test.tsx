// @vitest-environment happy-dom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type * as React from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { IntlProvider } from "use-intl";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DbCatalog } from "@/lib/db-client/catalog";
import enMessages from "../messages/en.json";
import { stubTableLayout } from "./support/table-layout";

// The SQL tab of an environment's Databases page (DB client, spec Goal 5):
// the access badge and its reason, the states that send the user to the
// Database settings, a run with the typed database-name confirm, cancel,
// results with "Load more", and the history / saved-query side sheet. The
// API client and the CodeMirror editor are mocked (a textarea with the same
// handle), so only the tab's own logic runs.

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const ENV = "0197f3a0-1b2c-7def-8000-0123456789e1";
const TARGET = { environmentId: ENV, database: "app" };

const api = vi.hoisted(() => ({
  access: vi.fn(),
  objects: vi.fn(),
  run: vi.fn(),
  cancel: vi.fn(),
  more: vi.fn(),
  history: vi.fn(),
  saved: vi.fn(),
  createSaved: vi.fn(),
  updateSaved: vi.fn(),
  deleteSaved: vi.fn(),
  orgRole: "admin" as string,
  toast: { success: vi.fn(), error: vi.fn() },
  // The names the database picker was last given.
  offered: [] as string[],
}));

vi.mock("sonner", () => ({ toast: api.toast }));
// The real picker, its options noted.
vi.mock("@/components/database-picker", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@/components/database-picker")>();
  return {
    DatabasePicker: (
      props: React.ComponentProps<typeof actual.DatabasePicker>
    ) => {
      api.offered = props.databases.map((d) => d.name);
      return <actual.DatabasePicker {...props} />;
    },
  };
});
vi.mock("@/web/api/session", () => ({
  useMe: () => ({ orgRole: api.orgRole }),
  meQuery: () => ({
    queryKey: ["session", "me"],
    queryFn: async () => ({ user: { id: "u1" } }),
  }),
}));
vi.mock("@/i18n/navigation", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), back: vi.fn() }),
  usePathname: () => "/ACME/staging/databases",
  useSearchParams: () => new URLSearchParams(),
  Link: ({
    href,
    children,
    ...rest
  }: {
    href: string;
    children?: React.ReactNode;
  }) => (
    <a href={href} {...rest}>
      {children}
    </a>
  ),
}));
vi.mock("@/web/api/db-client", () => ({
  dbClientAccessQuery: (environmentId: string) => ({
    queryKey: ["db-client", "access", environmentId],
    queryFn: () => api.access(environmentId),
    retry: false,
  }),
  dbObjectsQuery: (target: typeof TARGET) => ({
    queryKey: ["db-client", "objects", target.environmentId, target.database],
    queryFn: () => api.objects(target),
    retry: false,
  }),
  dbHistoryKey: (target: typeof TARGET) => [
    "db-client",
    "history",
    target.environmentId,
    target.database,
  ],
  listDbHistory: (target: typeof TARGET, before?: string) =>
    api.history(target, before),
  savedQueriesQuery: (environmentId: string) => ({
    queryKey: ["db-client", "savedQueries", environmentId],
    queryFn: () => api.saved(environmentId),
  }),
  runDbQuery: api.run,
  cancelDbQuery: api.cancel,
  fetchMoreDbRows: api.more,
  createSavedQuery: api.createSaved,
  updateSavedQuery: api.updateSaved,
  deleteSavedQuery: api.deleteSaved,
}));
// CodeMirror needs layout happy-dom lacks: a textarea stands in, with the
// editor's handle (selection, cursor, insert at the cursor).
vi.mock(
  "@/web/routes/$locale/_app/-components/env/db-client/sql-editor",
  async () => {
    const React = await import("react");
    type Handle = {
      selection: () => string;
      cursor: () => number;
      insert: (text: string) => void;
      focus: () => void;
      element: () => HTMLElement | null;
      dismiss: () => void;
    };
    return {
      SqlEditor: ({
        value,
        onChange,
        ref,
      }: {
        value: string;
        onChange: (value: string) => void;
        ref?: React.Ref<Handle>;
      }) => {
        const area = React.useRef<HTMLTextAreaElement>(null);
        React.useImperativeHandle(ref, () => ({
          selection: () => {
            const a = area.current as HTMLTextAreaElement;
            return a.value.slice(a.selectionStart, a.selectionEnd);
          },
          cursor: () => (area.current as HTMLTextAreaElement).selectionStart,
          insert: (text: string) => {
            const a = area.current as HTMLTextAreaElement;
            onChange(
              a.value.slice(0, a.selectionStart) +
                text +
                a.value.slice(a.selectionEnd)
            );
          },
          focus: () => area.current?.focus(),
          dismiss: () => {},
          element: () => area.current,
        }));
        return (
          <textarea
            data-testid="sql-editor"
            ref={area}
            value={value}
            onChange={(e) => onChange(e.target.value)}
          />
        );
      },
    };
  }
);

import { ApiError } from "@/web/api/client";
import {
  catalogNamespace,
  statementAt,
  statementTexts,
} from "@/web/routes/$locale/_app/-components/env/db-client/sql-script";
import { SqlTab } from "@/web/routes/$locale/_app/-components/env/db-client/sql-tab";

const DATABASES = [
  {
    name: "app",
    isDefault: true,
    hasPreviousCopy: false,
    hasUnrecordedPreviousCopy: false,
  },
];

const FULL = {
  level: "full",
  login: "full",
  elevated: false,
  engine: "postgres",
  database: "app",
  databaseScope: { only: null, others: [] as string[] },
};

let container: HTMLDivElement;
let root: Root;
let restoreLayout: () => void;

async function settle() {
  for (let i = 0; i < 5; i++) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 10));
    });
  }
}

async function render(
  props: Partial<React.ComponentProps<typeof SqlTab>> = {}
) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  await act(async () => {
    root.render(
      <QueryClientProvider client={queryClient}>
        <IntlProvider locale="en" messages={enMessages} timeZone="UTC">
          <SqlTab
            environmentId={ENV}
            environmentKind="dev"
            databases={DATABASES}
            database="app"
            onDatabaseChange={() => {}}
            settingsHref="/ACME/staging/settings?tab=database"
            {...props}
          />
        </IntlProvider>
      </QueryClientProvider>
    );
  });
  await settle();
}

const text = () => document.body.textContent ?? "";
const editor = () =>
  document.querySelector<HTMLTextAreaElement>(
    '[data-testid="sql-editor"]'
  ) as HTMLTextAreaElement;

function button(name: string | RegExp): HTMLButtonElement {
  const found = [...document.querySelectorAll("button")].find((b) => {
    const label = `${b.getAttribute("aria-label") ?? ""} ${b.textContent ?? ""}`;
    return typeof name === "string" ? label.includes(name) : name.test(label);
  });
  if (!found) throw new Error(`no button ${String(name)}`);
  return found;
}

async function click(el: HTMLElement) {
  await act(async () => {
    el.click();
  });
  await settle();
}

async function type(el: HTMLInputElement | HTMLTextAreaElement, value: string) {
  await act(async () => {
    const proto =
      el instanceof HTMLTextAreaElement
        ? HTMLTextAreaElement.prototype
        : HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(proto, "value")?.set?.call(el, value);
    el.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await settle();
}

const result = (overrides: Record<string, unknown> = {}) => ({
  index: 0,
  kind: "read",
  start: 0,
  end: 8,
  batch: 0,
  columns: [
    { name: "id", type: "int4" },
    { name: "note", type: "text" },
  ],
  rows: [
    [1, "first"],
    [2, null],
  ],
  rowCount: 2,
  rowsAffected: null,
  truncated: false,
  truncatedBy: null,
  moreResultSets: false,
  durationMs: 12,
  cursorId: null,
  truncatedCells: [],
  ...overrides,
});

beforeEach(() => {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  restoreLayout = stubTableLayout({ regionHeight: () => 600 });
  api.orgRole = "admin";
  api.access.mockResolvedValue(FULL);
  api.objects.mockResolvedValue({ schemas: [], truncated: false });
  api.history.mockResolvedValue({ entries: [], nextBefore: null });
  api.saved.mockResolvedValue([]);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  restoreLayout();
  vi.clearAllMocks();
});

describe("script helpers", () => {
  const script = "SELECT 1;\nDELETE FROM t;\n\nSELECT 3";

  it("statementAt picks the statement under the cursor", () => {
    expect(statementAt("postgres", script, 3)?.text).toBe("SELECT 1");
    expect(statementAt("postgres", script, 14)?.text).toBe("DELETE FROM t");
    expect(statementAt("postgres", script, script.length)?.text).toBe(
      "SELECT 3"
    );
  });

  it("statementAt takes the statement before the cursor in the gap after it", () => {
    // Just past "DELETE FROM t;" on the empty line.
    expect(statementAt("postgres", script, 25)?.text).toBe("DELETE FROM t");
    expect(statementAt("postgres", "  ", 1)).toBeNull();
  });

  it("statementTexts maps the refusal's indexes to the script's statements", () => {
    expect(statementTexts("postgres", script, [1])).toEqual([
      { index: 1, text: "DELETE FROM t" },
    ]);
  });

  it("catalogNamespace nests schema, table and columns for completion", () => {
    const catalog: DbCatalog = {
      schemas: [
        {
          name: "public",
          objects: [
            {
              name: "users",
              type: "table",
              rowEstimate: 3,
              columns: [
                { name: "id", type: "int4", nullable: false },
                { name: "email", type: "text", nullable: true },
              ],
              primaryKey: ["id"],
            },
          ],
        },
      ],
      truncated: false,
    };
    expect(catalogNamespace(catalog)).toEqual({
      public: { users: ["id", "email"] },
    });
  });
});

describe("access badge", () => {
  it("shows Read-only with the environment kind as the reason", async () => {
    api.access.mockResolvedValue({ ...FULL, level: "read", login: "read" });
    await render({ environmentKind: "prod" });
    expect(
      document.querySelector('[data-slot="db-access-badge"]')?.textContent
    ).toBe("Read-only");
    expect(text()).toContain("production environment");
  });

  it("explains a read-only fallback on a shared host in a disposable environment", async () => {
    api.access.mockResolvedValue({ ...FULL, level: "data", login: "read" });
    await render({ environmentKind: "dev" });
    expect(
      document.querySelector('[data-slot="db-access-badge"]')?.textContent
    ).toBe("Read-only");
    expect(text()).toContain("shared database host");
  });

  it("explains an admin's read-only fallback while DB client access is off", async () => {
    api.access.mockResolvedValue({ ...FULL, level: "full", login: "read" });
    await render({ environmentKind: "prod" });
    expect(
      document.querySelector('[data-slot="db-access-badge"]')?.textContent
    ).toBe("Read-only");
    expect(text()).toContain("DB client access is off");
    expect(text()).toContain("password variable is missing");
  });

  it("shows Data for the data login and says schema changes are refused", async () => {
    api.access.mockResolvedValue({ ...FULL, level: "data", login: "data" });
    await render();
    expect(
      document.querySelector('[data-slot="db-access-badge"]')?.textContent
    ).toBe("Data");
    expect(text()).toContain("not the schema");
  });

  it("shows Full with the typed-confirm note when elevated", async () => {
    api.access.mockResolvedValue({ ...FULL, elevated: true });
    await render({ environmentKind: "prod" });
    expect(
      document.querySelector('[data-slot="db-access-badge"]')?.textContent
    ).toBe("Full");
    expect(text()).toContain("type the database name");
  });
});

describe("database picker", () => {
  const entry = (name: string, isDefault = false) => ({
    name,
    isDefault,
    hasPreviousCopy: false,
    hasUnrecordedPreviousCopy: false,
  });

  it("never offers another environment's database on the same server", async () => {
    api.access.mockResolvedValue({
      ...FULL,
      databaseScope: { only: null, others: ["harrier_qa"] },
    });
    await render({
      databases: [
        entry("app", true),
        entry("app_reports"),
        entry("harrier_qa"),
      ],
    });
    expect(api.offered).toEqual(["app", "app_reports"]);
  });

  it("offers only the binding's own database on a shared host", async () => {
    api.access.mockResolvedValue({
      ...FULL,
      databaseScope: { only: "app", others: [] },
    });
    await render({ databases: [entry("app", true), entry("other_app")] });
    expect(api.offered).toEqual(["app"]);
  });
});

describe("missing login states", () => {
  it("words the refusal and links to the Database settings", async () => {
    api.access.mockRejectedValue(
      new ApiError(409, "off", "dbClientReadOnlyLoginMissing")
    );
    await render();
    expect(text()).toContain("Read-only access needs the Assistant's");
    const link = document.querySelector<HTMLAnchorElement>(
      'a[href="/ACME/staging/settings?tab=database"]'
    );
    expect(link).not.toBeNull();
    expect(editor()).toBeNull();
  });

  it("has no link for a user who can't change the settings", async () => {
    api.access.mockRejectedValue(new ApiError(409, "off", "dbClientDisabled"));
    await render({ settingsHref: null });
    expect(text()).toContain("DB client access is off");
    expect(document.querySelector("a[href*='settings']")).toBeNull();
  });
});

describe("running", () => {
  it("asks for the database name before destructive statements, then runs with it", async () => {
    api.run
      .mockRejectedValueOnce(
        new ApiError(409, "confirm", "dbClientConfirmRequired", {
          database: "app",
          count: 1,
          statements: "1",
        })
      )
      .mockResolvedValueOnce({
        runId: "r1",
        inTransaction: false,
        results: [result()],
      });
    await render();
    await type(editor(), "SELECT 1;\nDROP TABLE t");
    await click(button("Run all"));

    expect(api.run).toHaveBeenCalledWith(
      TARGET,
      "SELECT 1;\nDROP TABLE t",
      undefined
    );
    const dialog = document.querySelector('[role="alertdialog"]');
    expect(dialog?.textContent).toContain("DROP TABLE t");
    expect(dialog?.textContent).not.toContain("SELECT 1");
    const confirm = button("Run confirmed");
    expect(confirm.disabled).toBe(true);
    const input = document.querySelector<HTMLInputElement>(
      "#db-client-confirm"
    ) as HTMLInputElement;
    await type(input, "App");
    expect(button("Run confirmed").disabled).toBe(true);
    await type(input, "app");
    await click(button("Run confirmed"));

    expect(api.run).toHaveBeenLastCalledWith(
      TARGET,
      "SELECT 1;\nDROP TABLE t",
      "app"
    );
    expect(text()).toContain("first");
  });

  it("runs only the selection with Run selection", async () => {
    api.run.mockResolvedValue({
      runId: "r",
      inTransaction: false,
      results: [],
    });
    await render();
    await type(editor(), "SELECT 1;\nSELECT 2");
    editor().setSelectionRange(10, 18);
    await click(button("Run selection"));
    expect(api.run).toHaveBeenCalledWith(TARGET, "SELECT 2", undefined);
  });

  it("runs the statement under the cursor", async () => {
    api.run.mockResolvedValue({
      runId: "r",
      inTransaction: false,
      results: [],
    });
    await render();
    await type(editor(), "SELECT 1;\nSELECT 2");
    editor().setSelectionRange(3, 3);
    await click(button("Run statement"));
    expect(api.run).toHaveBeenCalledWith(TARGET, "SELECT 1", undefined);
  });

  it("cancels a running statement", async () => {
    let finish: (value: unknown) => void = () => {};
    api.run.mockReturnValue(
      new Promise((resolve) => {
        finish = resolve;
      })
    );
    api.cancel.mockResolvedValue({ canceled: true });
    await render();
    await type(editor(), "SELECT pg_sleep(60)");
    await click(button("Run all"));
    expect(button("Run all").disabled).toBe(true);
    await click(button("Cancel"));
    expect(api.cancel).toHaveBeenCalledWith(TARGET);
    await act(async () => {
      finish({
        runId: "r",
        inTransaction: false,
        results: [
          {
            index: 0,
            kind: "read",
            start: 0,
            end: 19,
            batch: 0,
            error: { code: "dbClientCanceled", params: {} },
          },
        ],
      });
    });
    await settle();
    expect(text()).toContain("The statement was canceled.");
    expect(button("Run all").disabled).toBe(false);
  });

  it("says a data session's permission error means data changes only", async () => {
    api.access.mockResolvedValue({ ...FULL, level: "data", login: "data" });
    api.run.mockResolvedValue({
      runId: "r",
      inTransaction: false,
      results: [
        {
          index: 0,
          kind: "write",
          start: 0,
          end: 20,
          batch: 0,
          error: {
            code: "dbClientPermissionDenied",
            params: { engineCode: "42501", message: "permission denied" },
          },
        },
      ],
    });
    await render();
    await type(editor(), "CREATE TABLE x (a int)");
    await click(button("Run all"));
    expect(text()).toContain("permission denied");
    expect(text()).toContain("Your access allows data changes only");
    // The failed statement was the last one: nothing was skipped.
    expect(text()).not.toContain("didn't run");
  });

  it("shows a busy refusal inline, not as a toast", async () => {
    api.run.mockRejectedValue(new ApiError(409, "busy", "dbClientBusy"));
    await render();
    await type(editor(), "SELECT 1");
    await click(button("Run all"));
    expect(text()).toContain("A statement is still running");
    expect(api.toast.error).not.toHaveBeenCalled();
  });
});

describe("results", () => {
  it("shows columns with types, counts, duration, and loads more rows", async () => {
    api.run.mockResolvedValue({
      runId: "r",
      inTransaction: false,
      results: [
        result({
          rowCount: 3,
          cursorId: "c1",
          truncatedCells: [[0, 1]],
        }),
        result({
          index: 1,
          kind: "write",
          columns: [],
          rows: [],
          rowCount: 0,
          rowsAffected: 4,
        }),
      ],
    });
    api.more.mockResolvedValue({
      rows: [[3, { bytes: "00ff" }]],
      offset: 2,
      truncatedCells: [],
      cursorId: null,
    });
    await render();
    await type(editor(), "SELECT * FROM t; UPDATE t SET a = 1 WHERE b");
    await click(button("Run all"));

    expect(text()).toContain("int4");
    expect(text()).toContain("12 ms");
    expect(text()).toContain("2 of 3 rows");
    expect(text()).toContain("NULL");
    // The first page's cut cell is marked honestly.
    expect(
      document
        .querySelector('[data-slot="db-cell-cut"]')
        ?.getAttribute("aria-label")
    ).toContain("64 KiB");

    await click(button("Load more"));
    expect(api.more).toHaveBeenCalledWith(TARGET, "c1");
    expect(text()).toContain("0x00ff");
    expect(text()).toContain("3 rows");
    expect(() => button("Load more")).toThrow();

    await click(button("Result 2"));
    expect(text()).toContain("4 rows affected");
  });

  it("sql result cells use the shared renderer", async () => {
    api.run.mockResolvedValue({
      runId: "r",
      inTransaction: false,
      results: [
        result({
          columns: [
            { name: "id", type: "bigint" },
            { name: "note", type: "text" },
          ],
          rows: [
            [1, null],
            [2, { bytes: "00ff" }],
          ],
        }),
      ],
    });
    await render();
    await type(editor(), "SELECT * FROM t");
    await click(button("Run all"));

    // Data tab look (shared renderer): plain values are monospace with
    // tabular figures, at the table's own text size.
    const plain = [...document.querySelectorAll("td span")].find(
      (el) => el.textContent === "1" && el.children.length === 0
    );
    expect(plain).toBeDefined();
    expect(plain?.className).toContain("font-mono");
    expect(plain?.className).toContain("tabular-nums");
    expect(plain?.className).not.toContain("text-xs");
    const nullCell = [...document.querySelectorAll("td span")].find(
      (el) => el.textContent === "NULL" && el.children.length === 0
    );
    expect(nullCell?.className).toContain("italic");
    expect(nullCell?.className).toContain("text-muted-foreground");
    // The header is the name; the type is its title and read out.
    const header = document.querySelector<HTMLElement>(
      '[data-slot="data-column-header"][title="id: bigint"]'
    );
    expect(header).not.toBeNull();
    expect(header?.firstElementChild?.textContent).toBe("id");
    expect(header?.querySelector(".sr-only")?.textContent).toBe("bigint");
    expect(header?.querySelector("svg")).toBeNull();
  });

  it("saves the editor/results split under a per-user key", async () => {
    await render();
    await new Promise((r) => setTimeout(r, 0));
    const id = document.querySelector("[id^='menara:sql-split']")?.id;
    expect(id).toBe("menara:sql-split:u1");
  });

  it("binary and cut cells keep the full text", async () => {
    const long = "ab".repeat(40);
    api.run.mockResolvedValue({
      runId: "r",
      inTransaction: false,
      results: [
        result({
          columns: [{ name: "blob", type: "bytea" }],
          rows: [[{ bytes: long }], ["x".repeat(200)]],
          truncatedCells: [[1, 0]],
        }),
      ],
    });
    await render();
    await type(editor(), "SELECT blob FROM t");
    await click(button("Run all"));

    const short = `0x${long.slice(0, 32)}…`;
    expect(text()).toContain(short);
    expect(text()).toContain("(40 bytes)");
    expect(text()).not.toContain(long);
    // The full kept text stays in the cell's title.
    const titled = document.querySelector(`td [title="0x${long}"]`);
    expect(titled).not.toBeNull();
    // The cut cell still opens the full kept text.
    await click(
      document.querySelector<HTMLElement>(
        '[data-slot="db-cell-cut"]'
      ) as HTMLElement
    );
    expect(document.querySelector("pre")?.textContent).toBe("x".repeat(200));
  });

  it("says why a result was cut", async () => {
    api.run.mockResolvedValue({
      runId: "r",
      inTransaction: false,
      results: [result({ truncated: true, truncatedBy: "memory" })],
    });
    await render();
    await type(editor(), "SELECT * FROM big");
    await click(button("Run all"));
    expect(text()).toContain("memory limit");
  });
});

describe("history and saved queries", () => {
  it("inserts a history entry at the cursor", async () => {
    api.history.mockResolvedValue({
      entries: [
        {
          id: "0197f3a0-1b2c-7def-8000-0123456789a1",
          text: "SELECT 42",
          textTruncated: false,
          kinds: ["read"],
          durationMs: 5,
          outcome: "ok",
          errorCode: null,
          rowsAffected: null,
          createdAt: "2026-12-07T01:02:03.000Z",
        },
      ],
      nextBefore: null,
    });
    await render();
    await type(editor(), "-- ");
    editor().setSelectionRange(3, 3);
    await click(button("History and saved queries"));
    expect(api.history).toHaveBeenCalledWith(TARGET, undefined);
    await click(button("Insert"));
    expect(editor().value).toBe("-- SELECT 42");
  });

  it("saves the editor's text as a query and loads a saved one", async () => {
    api.saved.mockResolvedValue([
      {
        id: "0197f3a0-1b2c-7def-8000-0123456789b1",
        name: "Active users",
        text: "SELECT * FROM users WHERE active",
        environmentId: ENV,
        database: null,
        shared: true,
        authorName: "Ada",
        mine: false,
        canEdit: false,
        canDelete: false,
        createdAt: "2026-12-01T00:00:00.000Z",
        updatedAt: "2026-12-01T00:00:00.000Z",
      },
    ]);
    api.createSaved.mockResolvedValue({});
    await render();
    await type(editor(), "SELECT count(*) FROM orders");
    await click(button("Save query"));
    const name = document.querySelector<HTMLInputElement>(
      "#db-client-save-name"
    ) as HTMLInputElement;
    await type(name, "Order count");
    await click(button(/^\s*Save\s*$/));
    expect(api.createSaved).toHaveBeenCalledWith({
      environmentId: ENV,
      database: "app",
      name: "Order count",
      text: "SELECT count(*) FROM orders",
      shared: false,
    });

    await click(button("History and saved queries"));
    await click(button(/^\s*Saved\s*$/));
    expect(text()).toContain("Active users");
    expect(text()).toContain("Ada");
    await click(button("Open"));
    expect(editor().value).toBe("SELECT * FROM users WHERE active");
  });
});

const SHARED_QUERY = {
  id: "0197f3a0-1b2c-7def-8000-0123456789b2",
  name: "Mine shared",
  text: "SELECT 1",
  environmentId: ENV,
  database: null,
  shared: true,
  authorName: "E2E",
  mine: true,
  canEdit: true,
  canDelete: true,
  createdAt: "2026-12-01T00:00:00.000Z",
  updatedAt: "2026-12-01T00:00:00.000Z",
};

async function key(target: Element, name: string) {
  await act(async () => {
    target.dispatchEvent(
      new KeyboardEvent("keydown", { key: name, bubbles: true })
    );
  });
  await settle();
}

async function openConfirm() {
  api.run.mockRejectedValueOnce(
    new ApiError(409, "confirm", "dbClientConfirmRequired", {
      database: "app",
      count: 1,
      statements: "0",
    })
  );
  await render();
  await type(editor(), "DROP TABLE t");
  await click(button("Run all"));
  return document.querySelector<HTMLInputElement>(
    "#db-client-confirm"
  ) as HTMLInputElement;
}

async function submit(input: HTMLInputElement) {
  await act(async () => {
    input.form?.requestSubmit();
  });
  await settle();
}

describe("fix round 1", () => {
  it("Enter in the confirm with a wrong name doesn't run", async () => {
    const input = await openConfirm();
    await type(input, "ap");
    await submit(input);
    expect(api.run).toHaveBeenCalledTimes(1);
    expect(document.querySelector('[role="alertdialog"]')).not.toBeNull();
  });

  it("Enter in the confirm with the database name runs", async () => {
    const input = await openConfirm();
    api.run.mockResolvedValueOnce({
      runId: "r2",
      inTransaction: false,
      results: [],
    });
    await type(input, "app");
    await submit(input);
    expect(api.run).toHaveBeenLastCalledWith(TARGET, "DROP TABLE t", "app");
  });

  it("Escape closes the confirm and gives the focus back to the editor", async () => {
    const input = await openConfirm();
    await key(input, "Escape");
    expect(document.querySelector('[role="alertdialog"]')).toBeNull();
    expect(api.run).toHaveBeenCalledTimes(1);
    expect(document.activeElement).toBe(editor());
  });

  it("says later statements didn't run only when there were some", async () => {
    api.run.mockResolvedValue({
      runId: "r",
      inTransaction: false,
      results: [
        {
          index: 0,
          kind: "read",
          start: 0,
          end: 8,
          batch: 0,
          error: {
            code: "dbClientStatementFailed",
            params: { engineCode: "42P01", message: "no such table" },
          },
        },
      ],
    });
    await render();
    await type(editor(), "SELECT x; SELECT 2");
    await click(button("Run all"));
    expect(text()).toContain("didn't run");
  });

  it("refreshes completion after DDL behind a leading comment", async () => {
    api.run.mockResolvedValue({
      runId: "r",
      inTransaction: false,
      results: [
        result({
          kind: "write",
          end: 30,
          columns: [],
          rows: [],
          rowCount: 0,
          rowsAffected: 0,
        }),
      ],
    });
    await render();
    expect(api.objects).toHaveBeenCalledTimes(1);
    await type(editor(), "-- note\nCREATE TABLE x (a int)");
    await click(button("Run all"));
    expect(api.objects).toHaveBeenCalledTimes(2);
  });

  it("asks before Open replaces unsaved editor text", async () => {
    api.saved.mockResolvedValue([SHARED_QUERY]);
    await render();
    await type(editor(), "SELECT unsaved");
    await click(button("History and saved queries"));
    await click(button(/^\s*Saved\s*$/));
    await click(button("Open"));
    expect(editor().value).toBe("SELECT unsaved");
    const dialog = document.querySelector('[role="alertdialog"]');
    expect(dialog?.textContent).toContain("Replace the editor's text?");
    await click(button(/^\s*Replace\s*$/));
    expect(editor().value).toBe("SELECT 1");
  });

  it("asks before replacing a shared query's text", async () => {
    api.saved.mockResolvedValue([SHARED_QUERY]);
    api.updateSaved.mockResolvedValue({});
    await render();
    await type(editor(), "SELECT 2");
    await click(button("History and saved queries"));
    await click(button(/^\s*Saved\s*$/));
    await click(button("Replace with editor text"));
    expect(api.updateSaved).not.toHaveBeenCalled();
    expect(
      document.querySelector('[role="alertdialog"]')?.textContent
    ).toContain("shared");
    await click(button(/^\s*Replace\s*$/));
    expect(api.updateSaved).toHaveBeenCalledWith(SHARED_QUERY.id, {
      text: "SELECT 2",
    });
  });
});

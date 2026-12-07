// @vitest-environment happy-dom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { IntlProvider } from "use-intl";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import enMessages from "../messages/en.json";
import { stubTableLayout } from "./support/table-layout";

// The Data tab of an environment's Databases page (DB client, spec Goals
// 6-7): the object tree, a table's rows read a page at a time (server-side
// sort and filters), the read-only cases (read access, a view, a table
// without a primary key), cells that can't be edited (binary, cut), grid
// edits staged → "Review changes" (the SQL the server builds) → Apply →
// the transaction banner with Commit / Rollback and its countdown, the
// typed confirm for admin/infra, and the refusals shown inline. The API
// client is mocked; the server's cores are tested on their own.

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const ENV = "0197f3a0-1b2c-7def-8000-0123456789e1";
const TARGET = { environmentId: ENV, database: "app" };

const api = vi.hoisted(() => ({
  access: vi.fn(),
  objects: vi.fn(),
  read: vi.fn(),
  apply: vi.fn(),
  commit: vi.fn(),
  rollback: vi.fn(),
  toast: { success: vi.fn(), error: vi.fn() },
  clipboard: vi.fn(async (_text: string) => {}),
}));

vi.mock("sonner", () => ({ toast: api.toast }));
vi.mock("@/web/api/session", () => ({ useMe: () => ({ orgRole: "admin" }) }));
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
  readDbTable: api.read,
  applyDbEdits: api.apply,
  commitDbEdits: api.commit,
  rollbackDbEdits: api.rollback,
}));

import { ApiError } from "@/web/api/client";
import { DataTab } from "@/web/routes/$locale/_app/-components/env/db-client/data-tab";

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
};

const USERS = {
  name: "users",
  type: "table",
  rowEstimate: 1200,
  columns: [
    { name: "id", type: "integer", nullable: false },
    { name: "email", type: "text", nullable: true },
    { name: "avatar", type: "bytea", nullable: true },
    { name: "bio", type: "text", nullable: true },
    {
      name: "created_at",
      type: "timestamp(6) without time zone",
      nullable: true,
    },
  ],
  primaryKey: ["id"],
};
const LOG = {
  name: "log",
  type: "table",
  rowEstimate: null,
  columns: [{ name: "line", type: "text", nullable: true }],
  primaryKey: [],
};
const ACTIVE = {
  name: "active_users",
  type: "view",
  rowEstimate: null,
  columns: [{ name: "id", type: "integer", nullable: true }],
  primaryKey: [],
};

const USERS_PAGE = {
  columns: USERS.columns,
  primaryKey: ["id"],
  paging: "keyset",
  rows: [
    [
      1,
      "ada@example.com",
      { bytes: "00ff" },
      "x".repeat(10),
      "2026-12-07 08:15:00.123456",
    ],
    [2, null, null, "long", "2026-12-07 09:00:00"],
  ],
  truncatedCells: [[1, 3]],
  next: null,
  inTransaction: false,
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
  props: Partial<React.ComponentProps<typeof DataTab>> = {}
) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  await act(async () => {
    root.render(
      <QueryClientProvider client={queryClient}>
        <IntlProvider locale="en" messages={enMessages} timeZone="UTC">
          <DataTab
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

function button(name: string | RegExp, scope: ParentNode = document) {
  const found = [...scope.querySelectorAll("button")].find((b) => {
    const label = `${b.getAttribute("aria-label") ?? ""} ${b.textContent ?? ""}`;
    return typeof name === "string" ? label.includes(name) : name.test(label);
  });
  if (!found) throw new Error(`no button ${String(name)}`);
  return found as HTMLButtonElement;
}

const queryButton = (name: string) => {
  try {
    return button(name);
  } catch {
    return null;
  }
};

async function click(el: HTMLElement) {
  await act(async () => {
    el.click();
  });
  await settle();
}

async function type(el: HTMLInputElement, value: string) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      "value"
    )?.set?.call(el, value);
    el.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await settle();
}

async function key(el: HTMLElement, init: KeyboardEventInit) {
  await act(async () => {
    el.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, ...init }));
  });
  await settle();
}

/** The cells of the grid's row holding `text`. */
function cellsOf(match: string): HTMLElement[] {
  const row = [...document.querySelectorAll("tr")].find((tr) =>
    tr.textContent?.includes(match)
  );
  if (!row) throw new Error(`no row ${match}`);
  return [...row.querySelectorAll<HTMLElement>('[data-slot="data-cell"]')];
}

async function editCell(cell: HTMLElement, value: string) {
  await act(async () => {
    cell.dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
  });
  await settle();
  const input = document.activeElement as HTMLInputElement;
  expect(input.tagName).toBe("INPUT");
  await type(input, value);
  await key(input, { key: "Enter" });
}

async function openTable(name = "users") {
  await click(button(new RegExp(`^\\s*${name}`)));
}

beforeEach(() => {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  restoreLayout = stubTableLayout({ regionHeight: () => 600 });
  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value: { writeText: api.clipboard },
  });
  api.access.mockResolvedValue(FULL);
  api.objects.mockResolvedValue({
    schemas: [{ name: "public", objects: [USERS, LOG, ACTIVE] }],
    truncated: false,
  });
  api.read.mockImplementation(
    async (_target: unknown, request: { table: string }) =>
      request.table === "users"
        ? USERS_PAGE
        : request.table === "log"
          ? {
              columns: LOG.columns,
              primaryKey: [],
              paging: "offset",
              rows: [["started"]],
              truncatedCells: [],
              next: null,
              inTransaction: false,
            }
          : {
              columns: ACTIVE.columns,
              primaryKey: [],
              paging: "offset",
              rows: [[1]],
              truncatedCells: [],
              next: null,
              inTransaction: false,
            }
  );
  api.apply.mockResolvedValue({
    runId: "run-1",
    results: [],
    inTransaction: true,
  });
  api.commit.mockResolvedValue({ inTransaction: false });
  api.rollback.mockResolvedValue({ inTransaction: false });
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  restoreLayout();
  vi.clearAllMocks();
});

describe("object tree and rows", () => {
  it("lists schemas, tables and views with row estimates, and reads the picked table", async () => {
    await render();
    const tree = document.querySelector('nav[aria-label="Tables and views"]');
    expect(tree?.textContent).toContain("public");
    expect(tree?.textContent).toContain("users");
    expect(tree?.textContent).toContain("≈ 1,200");
    expect(tree?.textContent).toContain("active_users");
    expect(text()).toContain("Pick a table or view");

    await openTable();
    expect(api.read).toHaveBeenCalledWith(TARGET, {
      schema: "public",
      table: "users",
      sort: [],
      filters: [],
    });
    // Engine text, NULL, binary as hex with its size, the column types.
    expect(text()).toContain("2026-12-07 08:15:00.123456");
    expect(text()).toContain("0x00ff");
    expect(text()).toContain("2 bytes");
    expect(text()).toContain("NULL");
    expect(text()).toContain("timestamp(6) without time zone");
    expect(button("users").getAttribute("aria-current")).toBe("true");
  });

  it("filters the tree by name", async () => {
    await render();
    const search = document.querySelector<HTMLInputElement>(
      'input[aria-label="Search tables…"]'
    ) as HTMLInputElement;
    await type(search, "act");
    const tree = document.querySelector('nav[aria-label="Tables and views"]');
    expect(tree?.textContent).toContain("active_users");
    expect(tree?.textContent).not.toContain("log");
  });

  it("sorts on the server when a column header is clicked", async () => {
    await render();
    await openTable();
    await click(button(/^\s*email\s*$/));
    expect(api.read).toHaveBeenLastCalledWith(TARGET, {
      schema: "public",
      table: "users",
      sort: [{ column: "email", dir: "asc" }],
      filters: [],
    });
  });

  it("applies a filter with the default column and operator", async () => {
    await render();
    await openTable();
    await click(button("Filters"));
    await click(button("Add filter"));
    const value = document.querySelector<HTMLInputElement>(
      'input[aria-label="Value"]'
    ) as HTMLInputElement;
    await type(value, "2");
    await click(button(/^\s*Apply\s*$/));
    expect(api.read).toHaveBeenLastCalledWith(TARGET, {
      schema: "public",
      table: "users",
      sort: [],
      filters: [{ column: "id", op: "eq", value: "2" }],
    });
    expect(button("Filters (1)")).toBeTruthy();
  });

  it("copies a focused cell with Ctrl+C", async () => {
    await render();
    await openTable();
    await key(cellsOf("ada@example.com")[1] as HTMLElement, {
      key: "c",
      ctrlKey: true,
    });
    expect(api.clipboard).toHaveBeenCalledWith("ada@example.com");
  });

  it("shows a busy session inline with a retry", async () => {
    api.read.mockRejectedValueOnce(
      new ApiError(409, "busy", "dbClientBusy", {})
    );
    await render();
    await openTable();
    expect(document.querySelector('[role="alert"]')?.textContent).toContain(
      enMessages.actionErrors.dbClientBusy
    );
    await click(button("Try again"));
    expect(text()).toContain("ada@example.com");
  });
});

describe("read-only cases", () => {
  it("a read session shows no edit controls and says why", async () => {
    api.access.mockResolvedValue({ ...FULL, level: "read", login: "read" });
    await render({ environmentKind: "prod" });
    await openTable();
    expect(text()).toContain(
      "Read-only: your access to this database doesn't allow changes."
    );
    expect(queryButton("Add row")).toBeNull();
    expect(queryButton("Delete row")).toBeNull();
    await act(async () => {
      cellsOf("ada@example.com")[1]?.dispatchEvent(
        new MouseEvent("dblclick", { bubbles: true })
      );
    });
    expect(document.querySelector('input[aria-label^="New value"]')).toBeNull();
  });

  it("a table without a primary key is read-only and paged by offset, with notes", async () => {
    await render();
    await openTable("log");
    expect(text()).toContain("No primary key: rows are paged by position");
    expect(text()).toContain(
      "Rows of a table without a primary key can't be edited here."
    );
    expect(queryButton("Add row")).toBeNull();
  });

  it("a view is read-only", async () => {
    await render();
    await openTable("active_users");
    expect(text()).toContain("Views are read-only here.");
    expect(queryButton("Add row")).toBeNull();
  });

  it("binary, cut and key cells can't be edited; the cut one is marked", async () => {
    await render();
    await openTable();
    const first = cellsOf("ada@example.com");
    const second = cellsOf("long");
    for (const cell of [first[0], first[2], second[3]]) {
      await act(async () => {
        cell?.dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
      });
      await settle();
      expect(
        document.querySelector('input[aria-label^="New value"]')
      ).toBeNull();
    }
    expect(second[3]?.getAttribute("title")).toBe(
      "Cut at 64 KiB, so it can't be edited here"
    );
  });
});

describe("grid editing", () => {
  it("stages edits, shows the generated SQL in Review, applies, then commits from the banner", async () => {
    await render();
    await openTable();
    await editCell(
      cellsOf("ada@example.com")[1] as HTMLElement,
      "grace@example.com"
    );
    expect(cellsOf("grace@example.com")[1]?.dataset.staged).toBe("true");
    await click(
      button("Delete row", document.querySelectorAll("tr")[2] as HTMLElement)
    );
    await click(button("Add row"));
    await editCell(cellsOf("default")[1] as HTMLElement, "new@example.com");

    await click(button("Review changes (3)"));
    const dialog = document.querySelector('[role="dialog"]') as HTMLElement;
    const sql = [...dialog.querySelectorAll('[data-slot="review-sql"]')].map(
      (el) => el.textContent
    );
    expect(sql).toEqual([
      'DELETE FROM "public"."users" WHERE "id" = $1',
      'UPDATE "public"."users" SET "email" = $1 WHERE "id" = $2',
      'INSERT INTO "public"."users" ("email") VALUES ($1)',
    ]);
    expect(dialog.textContent).toContain("1 = 'grace@example.com', 2 = 1");

    await click(button(/^\s*Apply\s*$/, dialog));
    expect(api.apply).toHaveBeenCalledWith(
      TARGET,
      [
        {
          table: { schema: "public", name: "users" },
          op: "delete",
          key: { id: 2 },
        },
        {
          table: { schema: "public", name: "users" },
          op: "update",
          key: { id: 1 },
          values: { email: "grace@example.com" },
        },
        {
          table: { schema: "public", name: "users" },
          op: "insert",
          values: { email: "new@example.com" },
        },
      ],
      undefined
    );
    const banner = document.querySelector(
      '[data-slot="db-transaction-banner"]'
    ) as HTMLElement;
    expect(banner.textContent).toContain(
      "Changes applied in an open transaction."
    );
    expect(banner.textContent).toMatch(/in (5:00|4:5\d) without activity/);
    // The staged changes are gone; the rows were read again.
    expect(queryButton("Review changes")).toBeNull();
    expect(api.read.mock.calls.length).toBeGreaterThan(1);

    await click(button("Commit", banner));
    expect(api.commit).toHaveBeenCalledWith(TARGET);
    expect(
      document.querySelector('[data-slot="db-transaction-banner"]')
    ).toBeNull();
    expect(api.toast.success).toHaveBeenCalledWith("Changes committed");
  });

  it("rolls back from the banner", async () => {
    await render();
    await openTable();
    await editCell(
      cellsOf("ada@example.com")[1] as HTMLElement,
      "x@example.com"
    );
    await click(button("Review changes (1)"));
    await click(
      button(
        /^\s*Apply\s*$/,
        document.querySelector('[role="dialog"]') as HTMLElement
      )
    );
    await click(button("Roll back"));
    expect(api.rollback).toHaveBeenCalledWith(TARGET);
    expect(api.toast.success).toHaveBeenCalledWith("Changes rolled back");
  });

  it("clears the banner with an explanation when the transaction already ended", async () => {
    api.commit.mockRejectedValueOnce(
      new ApiError(409, "none", "dbClientNoTransaction", {})
    );
    await render();
    await openTable();
    await editCell(
      cellsOf("ada@example.com")[1] as HTMLElement,
      "x@example.com"
    );
    await click(button("Review changes (1)"));
    await click(
      button(
        /^\s*Apply\s*$/,
        document.querySelector('[role="dialog"]') as HTMLElement
      )
    );
    await click(button("Commit"));
    expect(
      document.querySelector('[data-slot="db-transaction-banner"]')
    ).toBeNull();
    expect(text()).toContain("The transaction is no longer open");
  });

  it("keeps the staged changes when a statement fails (the server rolled back)", async () => {
    api.apply.mockResolvedValueOnce({
      runId: "run-2",
      inTransaction: false,
      results: [
        {
          index: 0,
          sql: "UPDATE …",
          error: {
            code: "dbClientStatementFailed",
            params: { engineCode: "23505", message: "duplicate key" },
          },
        },
      ],
    });
    await render();
    await openTable();
    await editCell(
      cellsOf("ada@example.com")[1] as HTMLElement,
      "x@example.com"
    );
    await click(button("Review changes (1)"));
    await click(
      button(
        /^\s*Apply\s*$/,
        document.querySelector('[role="dialog"]') as HTMLElement
      )
    );
    expect(document.querySelector('[role="alert"]')?.textContent).toContain(
      "Change 1 failed, so nothing was applied"
    );
    expect(
      document.querySelector('[data-slot="db-transaction-banner"]')
    ).toBeNull();
    expect(button("Review changes (1)")).toBeTruthy();
  });

  it("asks admin/infra for the typed confirm and applies with the database name", async () => {
    api.access.mockResolvedValue({ ...FULL, elevated: true });
    api.apply.mockRejectedValueOnce(
      new ApiError(409, "confirm", "dbClientConfirmRequired", {
        database: "app",
        count: 1,
        statements: "0",
      })
    );
    await render({ environmentKind: "prod" });
    await openTable();
    await editCell(
      cellsOf("ada@example.com")[1] as HTMLElement,
      "x@example.com"
    );
    await click(button("Review changes (1)"));
    await click(
      button(
        /^\s*Apply\s*$/,
        document.querySelector('[role="dialog"]') as HTMLElement
      )
    );
    const dialog = document.querySelector(
      '[role="alertdialog"]'
    ) as HTMLElement;
    expect(dialog.textContent).toContain(
      'UPDATE "public"."users" SET "email" = $1 WHERE "id" = $2'
    );
    const confirm = button("Apply confirmed", dialog);
    expect(confirm.disabled).toBe(true);
    await type(dialog.querySelector("input") as HTMLInputElement, "app");
    await click(button("Apply confirmed", dialog));
    expect(api.apply).toHaveBeenLastCalledWith(
      TARGET,
      [
        {
          table: { schema: "public", name: "users" },
          op: "update",
          key: { id: 1 },
          values: { email: "x@example.com" },
        },
      ],
      "app"
    );
    expect(
      document.querySelector('[data-slot="db-transaction-banner"]')
    ).not.toBeNull();
  });

  it("sets a nullable cell to NULL and refuses an empty new row in Review", async () => {
    await render();
    await openTable();
    await act(async () => {
      cellsOf("ada@example.com")[1]?.dispatchEvent(
        new MouseEvent("dblclick", { bubbles: true })
      );
    });
    await settle();
    await click(button("Set to NULL"));
    await click(button("Add row"));
    await click(button("Review changes (2)"));
    const dialog = document.querySelector('[role="dialog"]') as HTMLElement;
    expect(dialog.textContent).toContain("1 = NULL, 2 = 1");
    expect(dialog.textContent).toContain("there is nothing to change");
    expect(button(/^\s*Apply\s*$/, dialog).disabled).toBe(true);
  });

  it("asks before switching tables with staged changes", async () => {
    await render();
    await openTable();
    await editCell(
      cellsOf("ada@example.com")[1] as HTMLElement,
      "x@example.com"
    );
    await openTable("log");
    const dialog = document.querySelector(
      '[role="alertdialog"]'
    ) as HTMLElement;
    expect(dialog.textContent).toContain("1 staged change isn't applied yet");
    await click(button("Discard changes", dialog));
    expect(text()).toContain("started");
  });
});

describe("unavailable", () => {
  it("sends the user to the Database settings when the login is off", async () => {
    api.access.mockRejectedValue(
      new ApiError(409, "off", "dbClientDisabled", {})
    );
    await render();
    expect(text()).toContain("Table data isn't available");
    expect(
      document.querySelector('a[href="/ACME/staging/settings?tab=database"]')
    ).not.toBeNull();
  });
});

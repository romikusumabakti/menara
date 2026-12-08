// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { IntlProvider } from "use-intl";
import { afterEach, describe, expect, it } from "vitest";
import { applyBranding } from "@/i18n/branding";
import { GrantScopes } from "@/web/routes/$locale/_app/-components/account/connected-apps";
import enMessages from "../messages/en.json";

// Account › Connected apps: each granted scope as its localized label, with
// the raw scope id kept beside it.

let container: HTMLDivElement | undefined;
let root: ReturnType<typeof createRoot> | undefined;

afterEach(() => {
  if (root) act(() => root?.unmount());
  container?.remove();
  root = container = undefined;
});

async function render(scopes: string[]) {
  const messages = applyBranding(enMessages, {
    appName: "Acme Ops",
    companyName: null,
    allowedEmailDomain: "example.com",
  });
  const el = document.createElement("div");
  document.body.append(el);
  container = el;
  const r = createRoot(el);
  root = r;
  await act(async () =>
    r.render(
      <IntlProvider locale="en" messages={messages} timeZone="UTC">
        <GrantScopes scopes={scopes} />
      </IntlProvider>
    )
  );
}

const rowOf = (scope: string) =>
  container?.querySelector(`[data-scope="${scope}"]`)?.textContent ?? "";

describe("GrantScopes", () => {
  it("shows each scope's localized label as text, with its id", async () => {
    await render([
      "offline_access",
      "read",
      "knowledge:write",
      "databases:write",
      "services:write",
      "clock:write",
    ]);
    expect(rowOf("knowledge:write")).toContain(
      "Create, edit, publish, move, restore and delete knowledge documents and collections as you; deleting a document or a collection waits for your approval"
    );
    expect(rowOf("knowledge:write")).toContain("knowledge:write");
    expect(rowOf("databases:write")).toContain(
      "Back up, create, rename, restore and drop databases and delete backups as you: on dev, QA and sandbox environments directly (a drop, a restore over a database and every delete or undo wait for your approval), on demo after your approval, and on release and production only for admins and infra, after your approval. Also run SQL and edit table rows through the DB client (execute_sql, apply_table_edits, commit_transaction) at your DB client access level; destructive statements, and any change made with an admin's elevated access, wait for your approval"
    );
    expect(rowOf("services:write")).toContain(
      "Restart, start and stop services as you: on dev, QA and sandbox environments directly (a stop always waits for your approval), on demo after your approval, and on release and production only for admins and infra, after your approval"
    );
    expect(rowOf("clock:write")).toContain(
      "Move the mock clock as you: on dev, QA and sandbox environments directly, on demo after your approval, and on release and production only for admins and infra, after your approval"
    );
    // A scope outside MCP_SCOPES is shown by its id alone.
    expect(rowOf("offline_access")).toBe("offline_access");
  });
});

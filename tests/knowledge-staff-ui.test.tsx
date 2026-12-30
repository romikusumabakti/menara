// @vitest-environment happy-dom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { IntlProvider } from "use-intl";
import { afterEach, describe, expect, it, vi } from "vitest";
import messages from "../messages/en.json";

const state = vi.hoisted(() => ({ role: "staff" }));

vi.mock("@tanstack/react-router", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  Outlet: () => null,
}));
vi.mock("@/i18n/navigation", () => ({
  usePathname: () => "/knowledge",
  useRouter: () => ({ back: vi.fn(), push: vi.fn(), replace: vi.fn() }),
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
vi.mock("@/web/api/session", () => ({
  useMe: () => ({ orgRole: state.role }),
}));
vi.mock("@/web/api/knowledge", () => ({
  listCollectionsQuery: () => ({
    queryKey: ["collections"],
    queryFn: async () => [],
  }),
  listTreeNodesQuery: () => ({ queryKey: ["nodes"], queryFn: async () => [] }),
  moveCollection: vi.fn(),
  moveDocument: vi.fn(),
  createDocument: vi.fn(),
  updateDocument: vi.fn(),
  deleteDocument: vi.fn(),
  updateCollection: vi.fn(),
  deleteCollection: vi.fn(),
}));
vi.mock("@/components/knowledge-search", () => ({
  KnowledgeSearchProvider: ({ children }: { children: React.ReactNode }) =>
    children,
  KnowledgeSearchTrigger: () => <div data-testid="search-trigger">SEARCH</div>,
}));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

import { DocumentActions } from "@/components/document-actions";
import { Route as LayoutRoute } from "../web/routes/$locale/_app/knowledge.route";

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const COLLECTION = {
  id: "11111111-1111-4111-8111-111111111111",
  name: "Handbook",
  description: null,
  rank: "a0",
};

let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;

async function render(
  ui: React.ReactElement,
  collections: (typeof COLLECTION)[] = [COLLECTION]
) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  queryClient.setQueryData(["collections"], collections);
  queryClient.setQueryData(["nodes"], []);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => {
    root.render(
      <QueryClientProvider client={queryClient}>
        <IntlProvider locale="en" messages={messages}>
          {ui}
        </IntlProvider>
      </QueryClientProvider>
    );
  });
}

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

const hrefs = () =>
  [...container.querySelectorAll("a")].map((a) => a.getAttribute("href"));

const SUBJECT = {
  subject: { kind: "document" as const, documentId: "d1" },
  label: "Intro",
  projectId: null,
  environmentId: null,
};

describe("knowledge for a staff user", () => {
  it("orders the sidebar New document, then Collections, with no title link", async () => {
    state.role = "admin";
    const Layout = LayoutRoute.options.component as React.ComponentType;
    await render(<Layout />);
    const text = container.textContent ?? "";
    expect(text.indexOf(messages.knowledge.newDocument)).toBeGreaterThan(-1);
    expect(text.indexOf(messages.knowledge.newDocument)).toBeLessThan(
      text.indexOf("SEARCH")
    );
    expect(text.indexOf("SEARCH")).toBeLessThan(
      text.indexOf(messages.knowledge.collectionsHeading)
    );
    expect(text.indexOf(messages.knowledge.collectionsHeading)).toBeLessThan(
      text.indexOf("Handbook")
    );
    expect(hrefs()).not.toContain("/knowledge");
    expect(
      container.querySelector(
        `button[aria-label="${messages.knowledge.newCollection}"]`
      )
    ).not.toBeNull();
  });

  it("shows no search trigger and no New document without collections", async () => {
    state.role = "admin";
    const Layout = LayoutRoute.options.component as React.ComponentType;
    await render(<Layout />, []);
    expect(container.textContent).not.toContain("SEARCH");
    expect(container.textContent).not.toContain(messages.knowledge.newDocument);
  });

  it("shows no New document action in the layout", async () => {
    state.role = "staff";
    const Layout = LayoutRoute.options.component as React.ComponentType;
    await render(<Layout />);
    expect(container.textContent).toContain("Handbook");
    expect(hrefs()).not.toContain("/knowledge/new");
    expect(container.textContent).not.toContain(messages.knowledge.newDocument);
  });

  it("keeps New document for a QA", async () => {
    state.role = "qa";
    const Layout = LayoutRoute.options.component as React.ComponentType;
    await render(<Layout />);
    expect(hrefs()).toContain("/knowledge/new");
  });

  it("shows no Edit or History on a document without write rights", async () => {
    await render(
      <DocumentActions
        documentId="d1"
        slug="intro"
        canWrite={false}
        canDelete={false}
        subject={SUBJECT}
      />
    );
    expect(hrefs()).toEqual([]);
  });

  it("shows Edit and History to a writer", async () => {
    await render(
      <DocumentActions
        documentId="d1"
        slug="intro"
        canWrite
        canDelete={false}
        subject={SUBJECT}
      />
    );
    expect(hrefs()).toEqual([
      "/knowledge/intro/history",
      "/knowledge/intro/edit",
    ]);
  });

  it("offers a read-only viewer only Copy link in the More menu", async () => {
    await render(
      <DocumentActions
        documentId="d1"
        slug="intro"
        canWrite={false}
        canDelete={false}
        subject={SUBJECT}
      />
    );
    await act(async () => {
      container
        .querySelector<HTMLElement>(
          `button[aria-label="${messages.common.more}"]`
        )
        ?.click();
    });
    const items = [...document.querySelectorAll('[role="menuitem"]')].map(
      (el) => el.textContent
    );
    expect(items).toEqual([messages.knowledge.copyLink]);
  });
});

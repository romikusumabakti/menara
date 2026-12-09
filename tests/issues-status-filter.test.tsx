import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderToString } from "react-dom/server";
import { IntlProvider } from "use-intl";
import { describe, expect, it, vi } from "vitest";
import { resolveStatusFilter } from "@/lib/issue-query";
import messages from "@/messages/en.json";

vi.mock("@/i18n/navigation", () => ({
  Link: ({ children }: { children: React.ReactNode }) => (
    <span>{children}</span>
  ),
  usePathname: () => "/CMEM/issues",
  useRouter: () => ({ replace: vi.fn(), push: vi.fn(), refresh: vi.fn() }),
  useSearchParams: () => new URLSearchParams(),
}));
vi.mock("@/components/dialog-provider", () => ({
  useDialog: () => ({ confirm: vi.fn() }),
}));
vi.mock("@/hooks/use-project-name", () => ({
  useProjectName: () => "Core",
}));

import {
  listAllIssuesInfiniteQuery,
  projectIssueQuery,
} from "@/web/api/issues";
import {
  IssuesClient,
  statusFilterHref,
} from "@/web/routes/$locale/_app/-components/issues-client";

function render(status: string | undefined, canCreate = true) {
  const search = status ? { status } : {};
  // The loader's first page, already in the cache: an empty project.
  const queryClient = new QueryClient();
  queryClient.setQueryData(
    listAllIssuesInfiniteQuery(projectIssueQuery("p", search)).queryKey,
    {
      pages: [{ rows: [], total: 0, nextCursor: null }],
      pageParams: [null],
    }
  );
  return renderToString(
    <QueryClientProvider client={queryClient}>
      <IntlProvider locale="en" messages={messages} timeZone="UTC">
        <IssuesClient
          title="Issues"
          subtitle="All issues"
          projectId="p"
          projectKey="CMEM"
          currentEnvironmentId=""
          canCreate={canCreate}
          users={[]}
          search={search}
        />
      </IntlProvider>
    </QueryClientProvider>
  );
}

describe("issues status filter", () => {
  it("defaults to open + in progress", () => {
    expect(resolveStatusFilter(undefined, "table")).toEqual([
      "open",
      "in_progress",
    ]);
    expect(render(undefined)).toContain("Active");
  });

  it("choosing All lifts the default, a single status narrows to it", () => {
    expect(resolveStatusFilter("all", "table")).toBeNull();
    expect(render("all")).toContain("All statuses");
    expect(resolveStatusFilter("closed", "table")).toEqual(["closed"]);
    expect(render("closed")).toContain("Closed");
  });
});

describe("issues New issue button", () => {
  // Viewers read issues; only `issue: write` roles create (as the server).
  it("is offered only to callers who may create issues", () => {
    expect(render(undefined, true)).toContain("New issue");
    expect(render(undefined, false)).not.toContain("New issue");
  });
});

describe("statusFilterHref", () => {
  it("keeps the other params when the status changes", () => {
    const search = new URLSearchParams("tab=issues");
    expect(statusFilterHref("/CMEM", search, "closed")).toBe(
      "/CMEM?tab=issues&status=closed"
    );
    expect(
      statusFilterHref(
        "/CMEM",
        new URLSearchParams("tab=issues&status=closed"),
        "active"
      )
    ).toBe("/CMEM?tab=issues");
    expect(
      statusFilterHref("/CMEM/issues", new URLSearchParams(), "active")
    ).toBe("/CMEM/issues");
  });
});

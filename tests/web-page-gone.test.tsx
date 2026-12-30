// @vitest-environment happy-dom
import { QueryClientProvider } from "@tanstack/react-query";
import { type AnyRouter, RouterProvider } from "@tanstack/react-router";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getProjectByKeyWithEnvironmentsQuery } from "@/web/api/project-catalog";
import { bootstrapQuery, meQuery } from "@/web/api/session";
import { createQueryClient } from "@/web/query-client";
import { createAppRouter } from "@/web/router";
import messages from "../messages/en.json";

// A page whose object is deleted while it is open: the page says so, and the
// app around it, with whatever is being typed there, stays as it is. The
// whole app is mounted, with the real route tree.

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const PROJECT = {
  id: "p1",
  key: "ACME",
  name: "Acme",
  groupId: null,
  environments: [],
};

let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
let queryClient: ReturnType<typeof createQueryClient>;
let router: AnyRouter;
/** Whether the server still has the project. */
let exists: boolean;

function answer(url: string): unknown {
  if (url.includes("get-project-by-key")) return exists ? PROJECT : null;
  if (url.includes("list-projects")) return exists ? [PROJECT] : [];
  if (url.includes("my-access")) {
    return { all: true, roles: { p1: "engineer" } };
  }
  if (url.includes("assigned-issue-counts")) return { total: 0, byProject: {} };
  if (url.includes("count")) return 0;
  if (url.includes("allowance")) return { enabled: false };
  if (url.includes("list-all-issues")) {
    return { rows: [], total: 0, nextCursor: null };
  }
  if (url.includes("/setup/options")) {
    return { servers: [], zones: [], tunnels: [] };
  }
  return [];
}

async function settle() {
  for (let i = 0; i < 6; i++) {
    await act(async () => {
      await vi.dynamicImportSettled();
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
  }
}

async function visit(path: string) {
  window.history.replaceState(null, "", path);
  router = createAppRouter(queryClient);
  await act(async () =>
    root.render(
      <QueryClientProvider client={queryClient}>
        <RouterProvider router={router} />
      </QueryClientProvider>
    )
  );
  await settle();
}

const shell = () => document.querySelector("[data-app-shell]");
const main = () => document.getElementById("main-content");
const heading = () => main()?.querySelector("h1")?.textContent;

beforeEach(() => {
  exists = true;
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL) =>
      Response.json(
        answer(String(input instanceof Request ? input.url : input))
      )
    )
  );
  vi.stubGlobal(
    "EventSource",
    class {
      addEventListener() {}
      removeEventListener() {}
      close() {}
    }
  );
  // The caught error is reported by React and by the router's error screen.
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  queryClient = createQueryClient();
  queryClient.setQueryData(meQuery().queryKey, {
    user: {
      id: "u1",
      name: "Ada Example",
      email: "ada@example.com",
      image: null,
      locale: "en",
      timezone: "UTC",
    },
    orgRole: "engineer",
    timeZone: "UTC",
    session: { impersonated: false },
  } as never);
  queryClient.setQueryData(bootstrapQuery().queryKey, {
    appName: "Menara",
    companyName: "Acme",
    allowedEmailDomain: "example.com",
    accent: "neutral",
    logo: null,
    icon: { src: "/brand/icon.svg", type: "image/svg+xml", custom: false },
    microsoftSignIn: false,
    appTimeZone: "UTC",
  } as never);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  document.body.innerHTML = "";
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

/** What the refetch after any change does once someone deleted the project. */
async function deleteProject() {
  exists = false;
  await act(() =>
    queryClient.invalidateQueries({
      queryKey: getProjectByKeyWithEnvironmentsQuery("ACME").queryKey,
    })
  );
  await settle();
}

describe("a page whose object is gone", () => {
  it.each([
    ["/en/ACME", "Acme"],
    ["/en/ACME/issues", messages.issues.title],
    ["/en/ACME/settings", messages.projectSettings.title],
    ["/en/ACME/environments/new", messages.newEnvironment.title],
  ])(
    "says so in place when %s was open, and the app stays",
    async (path, title) => {
      await visit(path);
      expect(heading()).toBe(title);
      const before = shell();
      expect(before).not.toBeNull();

      await deleteProject();
      expect(heading()).toBe(messages.common.notFoundTitle);
      // The same element: a new shell would have dropped what was typed in it.
      expect(shell()).toBe(before);

      // The next page is drawn again.
      await act(async () => router.navigate({ href: "/en/projects" }));
      await settle();
      expect(shell()).toBe(before);
      expect(router.state.location.pathname).toBe("/en/projects");
      expect(main()?.textContent).not.toContain(messages.common.notFoundTitle);
    }
  );

  it("is the not-found page inside the app on a direct visit", async () => {
    exists = false;
    await visit("/en/ACME");
    expect(shell()).not.toBeNull();
    expect(heading()).toBe(messages.common.notFoundTitle);
    expect(
      router.state.matches.find((m) => m.routeId === "/$locale/_app")?.status
    ).toBe("notFound");
  });
});

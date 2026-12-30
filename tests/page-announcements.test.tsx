// @vitest-environment happy-dom
import { act, type ComponentType, type ReactElement } from "react";
import { createRoot } from "react-dom/client";
import { IntlProvider } from "use-intl";
import { expect, it, vi } from "vitest";
import messages from "../messages/en.json";

// Which pages tell the assistant beside them what they show, and what they
// say. Only the page component's own hooks run here, not what it renders.

const { DATA, read } = vi.hoisted(() => {
  /** What each read returns, by its name (the second part of its key). */
  const DATA: Record<string, unknown> = {};
  return {
    DATA,
    // A read not listed is an empty list.
    read: ({ queryKey }: { queryKey: readonly unknown[] }) => ({
      data: DATA[String(queryKey[1])] ?? [],
    }),
  };
});
vi.mock("@tanstack/react-query", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  useSuspenseQuery: read,
  useQuery: read,
  useQueryClient: () => ({}),
}));
vi.mock("@tanstack/react-router", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  createFileRoute: () => (options: object) => ({
    options,
    useParams: () => ({
      projectKey: "ACME",
      envSlug: "dev",
      number: "12",
      role: "backend",
      slug: "release-guide",
    }),
    useSearch: () => ({}),
    useNavigate: () => () => {},
    useRouteContext: () => ({
      projectId: "p1",
      environmentId: "e1",
      role: "viewer",
    }),
  }),
}));
vi.mock("@/web/api/environments", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  recordEnvironmentAccess: async () => {},
}));

import { ProjectRoleProvider } from "@/components/project-role";
import { PageAnnounceContext } from "@/web/components/assistant/page-subject";
import { Route as environment } from "../web/routes/$locale/_app/$projectKey.$envSlug.route";
import { Route as logs } from "../web/routes/$locale/_app/$projectKey.$envSlug.services.$role.logs";
import { Route as newEnvironment } from "../web/routes/$locale/_app/$projectKey.environments.new";
import { Route as project } from "../web/routes/$locale/_app/$projectKey.index";
import { Route as issue } from "../web/routes/$locale/_app/$projectKey.issues.$number";
import { Route as issues } from "../web/routes/$locale/_app/$projectKey.issues.index";
import { Route as releases } from "../web/routes/$locale/_app/$projectKey.releases";
import { Route as settings } from "../web/routes/$locale/_app/$projectKey.settings";
import { Route as document_ } from "../web/routes/$locale/_app/knowledge.$slug.index";

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

Object.assign(DATA, {
  getMe: { user: { id: "u1" }, orgRole: "member" },
  getProjectByKeyWithEnvironments: {
    id: "p1",
    key: "ACME",
    name: "Acme",
    groupId: null,
    environments: [],
  },
  getProjectWithEnvironments: { id: "p1", environments: [] },
  getMyProjectAccess: { roles: { p1: "viewer" } },
  listEnvironments: [{ id: "e1", projectId: "p1" }],
  getEnvironmentById: {
    id: "e1",
    projectId: "p1",
    services: [{ role: "backend", dbKind: null, server: { name: "s" } }],
  },
  getIssueDetail: {
    id: "i1",
    number: 12,
    jiraKey: null,
    environmentId: "e1",
    project: { id: "p1", key: "ACME" },
  },
  getDocument: {
    id: "d1",
    slug: "release-guide",
    title: "Release guide",
    content: "",
    docType: "doc",
    publishedAt: null,
    updatedAt: "2026-11-16T01:00:00Z",
    updatedBy: null,
    collection: { name: "Runbooks" },
  },
  getJiraAttachmentCopy: { running: false },
});

type Page = { options: { component?: unknown } };

// The page's hooks without its children, but for a component of its own
// file it is made of (the issue page).
function Hooks({ of }: { of: ReactElement<object> }) {
  const Component = of.type as (props: object) => ReactElement<object>;
  const shown = Component(of.props);
  const inner = shown?.type;
  return typeof inner === "function" && inner.name === "IssueDetailContent" ? (
    <Hooks of={shown} />
  ) : null;
}

/** What the page announces to a user of `role` (null: none on the project). */
async function announced(page: Page, role: "viewer" | null) {
  const said: { subject?: unknown; place?: unknown } = {};
  const Component = page.options.component as ComponentType;
  const root = createRoot(document.createElement("div"));
  await act(async () =>
    root.render(
      <IntlProvider locale="en" messages={messages} timeZone="UTC">
        <PageAnnounceContext
          value={{
            announceSubject: (value) => {
              said.subject = value;
              return () => {};
            },
            announcePlace: (value) => {
              said.place = value;
              return () => {};
            },
          }}
        >
          {role ? (
            <ProjectRoleProvider role={role}>
              <Hooks of={<Component />} />
            </ProjectRoleProvider>
          ) : (
            <Hooks of={<Component />} />
          )}
        </PageAnnounceContext>
      </IntlProvider>
    )
  );
  await act(async () => root.unmount());
  return said;
}

const inProject = { projectId: "p1", environmentId: null };
const inEnvironment = { projectId: "p1", environmentId: "e1" };
const logsLabel = {
  subject: { kind: "serviceLogs", environmentId: "e1", role: "backend" },
  label: "backend",
  ...inEnvironment,
};

it.each<[string, Page, "viewer" | null, object]>([
  ["project", project, "viewer", { place: inProject }],
  ["project's issues", issues, "viewer", { place: inProject }],
  ["project's releases", releases, "viewer", { place: inProject }],
  ["project's settings", settings, "viewer", { place: inProject }],
  ["new environment", newEnvironment, "viewer", { place: inProject }],
  ["environment", environment, "viewer", { place: inEnvironment }],
  [
    "issue",
    issue,
    "viewer",
    {
      place: inProject,
      subject: {
        subject: { kind: "issue", issueId: "i1" },
        label: "ACME-12",
        ...inEnvironment,
      },
    },
  ],
  [
    "document",
    document_,
    null,
    {
      subject: {
        subject: { kind: "document", documentId: "d1" },
        label: "Release guide",
        projectId: null,
        environmentId: null,
      },
    },
  ],
  [
    "service's logs, to a role that reads them",
    logs,
    "viewer",
    { subject: logsLabel },
  ],
  ["service's logs, to a user without one", logs, null, {}],
])("the page of a %s", async (_name, page, role, says) => {
  expect(await announced(page, role)).toEqual(says);
});

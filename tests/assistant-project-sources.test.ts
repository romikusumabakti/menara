import { beforeEach, describe, expect, it, vi } from "vitest";

// "Project branches": every component of every app in the project's Sources,
// at the project's branch for it, else the build spec's fallback branch. The
// CI connection comes with the source row (app_components.ci_connection_id).

const sources = vi.hoisted(() => ({
  loadProjectSources: vi.fn(),
}));

vi.mock("@/lib/project-sources", () => ({
  loadProjectSources: sources.loadProjectSources,
}));

const { resolveProjectSources } = await import(
  "@/lib/assistant/project-sources"
);

// One project service (Stage 8: sources are services, not apps).
const component = (
  componentKey: string,
  defaultBranch: string | null,
  fallbackBranch: string,
  inUse = true
) => ({
  componentKey,
  ciConnectionId: "ci-1",
  repoFullName: `acme/${componentKey}`,
  defaultBranch,
  fallbackBranch,
  inUse,
  environments: [],
});

beforeEach(() => {
  vi.clearAllMocks();
});

describe("resolveProjectSources", () => {
  it("reads each component at its project branch, else its fallback, never as deployed", async () => {
    sources.loadProjectSources.mockResolvedValue([
      component("api", "acme/development", "main"),
      component("web", null, "develop"),
      // Linked in Sources but not used by any environment: still listed.
      component("portal", null, "main", false),
    ]);
    expect(await resolveProjectSources("project-1")).toEqual([
      {
        componentKey: "api",
        repoFullName: "acme/api",
        ciConnectionId: "ci-1",
        commitSha: null,
        ref: "acme/development",
        deployed: false,
        deployedAt: null,
      },
      {
        componentKey: "web",
        repoFullName: "acme/web",
        ciConnectionId: "ci-1",
        commitSha: null,
        ref: "develop",
        deployed: false,
        deployedAt: null,
      },
      {
        componentKey: "portal",
        repoFullName: "acme/portal",
        ciConnectionId: "ci-1",
        commitSha: null,
        ref: "main",
        deployed: false,
        deployedAt: null,
      },
    ]);
    expect(sources.loadProjectSources).toHaveBeenCalledWith("project-1");
  });

  it("is empty for a project without sources", async () => {
    sources.loadProjectSources.mockResolvedValue([]);
    expect(await resolveProjectSources("project-1")).toEqual([]);
  });
});

import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  ACTIVITY_AREAS,
  actionPrefixes,
  activityArea,
} from "@/lib/activity-areas";

describe("activity areas", () => {
  it("maps actions to the area their prefix names", () => {
    expect(activityArea("issue.created")).toBe("issues");
    expect(activityArea("test.recorded")).toBe("issues");
    expect(activityArea("deployLock.locked")).toBe("deploys");
    expect(activityArea("app.build.trigger")).toBe("deploys");
    expect(activityArea("app.build.cancel")).toBe("deploys");
    expect(activityArea("app.build.restart")).toBe("deploys");
    expect(activityArea("variables.revealed")).toBe("environments");
    expect(activityArea("terminal.open")).toBe("servers");
    expect(activityArea("auth.signed_in")).toBe("people");
    expect(activityArea("projectGroup.merged")).toBe("projects");
    expect(activityArea("instance.brandingChanged")).toBe("instance");
    expect(activityArea("mcp.grantApproved")).toBe("instance");
  });

  it("gives every area at least one prefix, and no prefix to two areas", () => {
    const seen = new Map<string, string>();
    for (const area of ACTIVITY_AREAS) {
      const prefixes = actionPrefixes(area);
      expect(prefixes.length).toBeGreaterThan(0);
      for (const prefix of prefixes) {
        expect(prefix.endsWith(".")).toBe(true);
        expect(seen.get(prefix), prefix).toBeUndefined();
        seen.set(prefix, area);
      }
    }
  });

  it("keeps project. and projectGroup. apart", () => {
    // "project." must not match "projectGroup.x" (prefix + dot).
    expect(activityArea("projectGroup.created")).toBe("projects");
    expect(activityArea("project.sourceAdded")).toBe("projects");
  });

  it("answers null for an action outside every area", () => {
    expect(activityArea("something.else")).toBeNull();
  });

  it("maps the knowledge, integrations and extra environment prefixes", () => {
    expect(activityArea("knowledge.pageCreated")).toBe("knowledge");
    expect(activityArea("chat.messageDeleted")).toBe("chat");
    expect(activityArea("ciConnection.created")).toBe("integrations");
    expect(activityArea("jiraConnection.updated")).toBe("integrations");
    expect(activityArea("jiraLink.created")).toBe("integrations");
    expect(activityArea("cloudflareZone.added")).toBe("integrations");
    expect(activityArea("database.created")).toBe("environments");
    expect(activityArea("service.restarted")).toBe("environments");
    expect(activityArea("mockTime.set")).toBe("environments");
  });

  it("puts every action the feed renders in an area", () => {
    const source = readFileSync(
      "web/routes/$locale/_app/-components/admin/activity-feed.tsx",
      "utf8"
    );
    const actions = [...source.matchAll(/case "([A-Za-z_]+\.[^"]+)":/g)].map(
      (m) => m[1] ?? ""
    );
    expect(actions.length).toBeGreaterThan(50);
    for (const action of actions) {
      expect(activityArea(action), action).not.toBeNull();
    }
  });
});
